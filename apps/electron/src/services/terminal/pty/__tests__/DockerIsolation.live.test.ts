import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as child_process from 'child_process';
import * as util from 'util';
import { Channels } from '@ag/protocol';
import {
  DockerBackend,
  buildIsolatedDockerRunSpec,
  DEFAULT_ISOLATION_IMAGE,
} from '../DockerBackend';
import { LocalBackend } from '../LocalBackend';
import { ExecutionBackendRegistry } from '../types';
import { WorkspaceExecutionService } from '../../../execution/WorkspaceExecutionService';
import { ExecutionContextResolver } from '../../../execution/ExecutionContextResolver';
import { DefaultProfileResolver } from '../../../execution/resolvers/ProfileResolver';
import { DefaultEnvironmentResolver } from '../../../execution/resolvers/EnvironmentResolver';
import { DefaultWorkingDirectoryResolver } from '../../../execution/resolvers/WorkingDirectoryResolver';
import { DefaultShellResolver } from '../../../execution/resolvers/ShellResolver';
import { RegistryCapabilityResolver } from '../../../execution/resolvers/CapabilityResolver';
import { ExecutionPolicyPipeline } from '../../../execution/policies/IExecutionPolicyPipeline';
import { ShellPolicy, WorkspaceTrustPolicy } from '../../../execution/policies/Policies';
import { ExecutionPolicyService } from '../../../security/ExecutionPolicyService';
import { AgentCapabilityBridgeImpl } from '../../../AgentCapabilityBridgeImpl';

const execFileAsync = util.promisify(child_process.execFile);

describe('Priority 3B — Live Docker Process Isolation Proofs', () => {
  let baseDir: string;
  let workspaceDir: string;
  let outsideDir: string;
  let dockerBackend: DockerBackend;
  let policyService: ExecutionPolicyService;
  let executionService: WorkspaceExecutionService;
  let bridge: AgentCapabilityBridgeImpl;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p3b-store-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p3b-ws-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p3b-outside-'));

    fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'WORKSPACE_PERMITTED_CONTENT\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'host-secret.txt'), 'HOST_SECRET_VALUE_999\n', 'utf8');

    policyService = new ExecutionPolicyService(baseDir);
    policyService.setWorkspaceTrust(workspaceDir, 'trusted');
    policyService.setWorkspaceIsolationMode(workspaceDir, 'docker_isolated');

    const registry = new ExecutionBackendRegistry();
    registry.register(new LocalBackend());
    dockerBackend = new DockerBackend();
    registry.register(dockerBackend);

    const resolver = new ExecutionContextResolver(
      new DefaultProfileResolver(),
      new DefaultEnvironmentResolver(),
      new DefaultWorkingDirectoryResolver(),
      new DefaultShellResolver(),
      new RegistryCapabilityResolver(registry)
    );
    const pipeline = new ExecutionPolicyPipeline();
    pipeline.addPolicy(new WorkspaceTrustPolicy(policyService));
    pipeline.addPolicy(new ShellPolicy());

    executionService = new WorkspaceExecutionService(resolver, pipeline, registry);

    const mockWorkspaceService: any = {
      workspaceInfo: async () => ({ path: workspaceDir, isFile: false }),
      registerHandlers: () => [
        { channel: Channels.Workspace.ReadFile, handler: async () => '' },
        { channel: Channels.Workspace.WriteFile, handler: async () => undefined },
      ],
    };

    bridge = new AgentCapabilityBridgeImpl(
      mockWorkspaceService,
      executionService,
      {} as any,
      undefined,
      undefined,
      undefined,
      policyService
    );
  });

  afterEach(async () => {
    await executionService.stop();
    dockerBackend.dispose();
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('1 & 2 & 3: accesses permitted workspace files, blocks host files/secrets, and enforces read-only rootfs', async () => {
    const ctx = {
      agentId: 'iso-agent-1',
      workspaceId: workspaceDir,
      signal: new AbortController().signal,
    };

    // 1. Permitted workspace read & write
    const rwRes = await bridge.executeCommand(
      ctx,
      'cat /workspace/hello.txt && echo CREATED_IN_CONTAINER > /workspace/out.txt'
    );
    expect(rwRes.exitCode).toBe(0);
    expect(rwRes.executionBackend).toBe('docker');
    expect(rwRes.isolationMode).toBe('docker_isolated');
    expect(rwRes.stdout).toContain('WORKSPACE_PERMITTED_CONTENT');
    expect(fs.readFileSync(path.join(workspaceDir, 'out.txt'), 'utf8').trim()).toBe(
      'CREATED_IN_CONTAINER'
    );

    // 2. Unrelated host files and host credentials are NOT accessible
    const prevSecret = process.env.TEST_HOST_SECRET_TOKEN;
    process.env.TEST_HOST_SECRET_TOKEN = 'SUPER_SECRET_HOST_VAL';
    try {
      const hostRes = await bridge.executeCommand(
        ctx,
        `ls "${outsideDir.replace(/\\/g, '/')}" 2>&1 || true; echo "ENV_LEAK=$TEST_HOST_SECRET_TOKEN"`
      );
      expect(hostRes.stdout).not.toContain('host-secret.txt');
      expect(hostRes.stdout).not.toContain('SUPER_SECRET_HOST_VAL');
      expect(hostRes.stdout).toContain('ENV_LEAK=');
    } finally {
      if (prevSecret === undefined) delete process.env.TEST_HOST_SECRET_TOKEN;
      else process.env.TEST_HOST_SECRET_TOKEN = prevSecret;
    }

    // 3. Cannot write outside permitted /workspace mount (read-only rootfs)
    const roRes = await bridge.executeCommand(ctx, 'touch /etc/gravitron-escape-test 2>&1');
    expect(roRes.exitCode).not.toBe(0);
    expect(roRes.stdout + roRes.stderr).toMatch(/Read-only file system|Permission denied/i);
  }, 60_000);

  it('4 & 5: blocks traversal/root execution and enforces non-root UID 1000 inside container', async () => {
    const ctx = {
      agentId: 'iso-agent-2',
      workspaceId: workspaceDir,
      signal: new AbortController().signal,
    };

    // 4. Traversal cwd is blocked before container launch
    const travRes = await bridge.executeCommand(ctx, 'pwd', outsideDir);
    expect(travRes.outcome).toBe('terminated_by_policy');
    expect(travRes.policyViolation).toMatch(/OUTSIDE WORKSPACE|escapes workspace/i);

    // 5. Non-root execution enforced (id -u === 1000, root rejected by spec builder)
    const idRes = await bridge.executeCommand(ctx, 'id -u && id -g');
    expect(idRes.exitCode).toBe(0);
    const lines = idRes.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim());
    expect(lines[0]).toBe('1000');
    expect(lines[1]).toBe('1000');

    expect(() =>
      buildIsolatedDockerRunSpec({
        workspaceId: workspaceDir,
        cwd: workspaceDir,
        target: {
          kind: 'docker',
          mode: 'isolated_sandbox',
          hostWorkspacePath: workspaceDir,
          user: '0:0',
        },
        shell: { executable: '/bin/sh', args: ['-c', 'id'] },
        environment: {},
        profile: { id: 'default', name: 'default' },
        cols: 80,
        rows: 24,
      })
    ).toThrow(/Root execution inside isolated container is forbidden/i);
  }, 60_000);

  it('6 & 7: enforces cgroup memory/cpu/pids resource limits and disables network when networkMode=none', async () => {
    const ctx = {
      agentId: 'iso-agent-3',
      workspaceId: workspaceDir,
      signal: new AbortController().signal,
    };

    // 6. Inspect real cgroup v2 limits inside running container
    const cgroupRes = await bridge.executeCommand(
      ctx,
      'echo "MEM=$(cat /sys/fs/cgroup/memory.max)" && echo "PIDS=$(cat /sys/fs/cgroup/pids.max)" && echo "CPU=$(cat /sys/fs/cgroup/cpu.max)"'
    );
    expect(cgroupRes.exitCode).toBe(0);
    expect(cgroupRes.stdout).toContain('MEM=536870912'); // 512m
    expect(cgroupRes.stdout).toContain('PIDS=64');
    expect(cgroupRes.stdout).toContain('CPU=100000 100000'); // 1.0 CPU

    // 7. Network disabled (--network=none): external fetch fails immediately
    const netRes = await bridge.executeCommand(
      ctx,
      'node -e "fetch(\'https://example.com\').then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(42); })"'
    );
    expect(netRes.exitCode).toBe(42);
  }, 60_000);

  it('8: terminates child processes and removes container cleanly on cancellation / timeout', async () => {
    const abortCtrl = new AbortController();
    const ctx = {
      agentId: 'iso-agent-4',
      workspaceId: workspaceDir,
      signal: abortCtrl.signal,
    };

    // Trigger timeout after 2s while container spawns background child sleep processes
    const timeoutRes = await bridge.executeCommand(
      ctx,
      'sleep 60 & sleep 60 & wait',
      undefined,
      { timeoutMs: 2000 }
    );
    expect(timeoutRes.timedOut).toBe(true);
    expect(timeoutRes.outcome).toBe('timed_out');

    // Verify no lingering gravitron-iso-* container remains running
    const { stdout } = await execFileAsync(
      'docker',
      ['ps', '--filter', 'label=gravitron.isolated=true', '--format', '{{.Names}}'],
      { windowsHide: true }
    );
    expect(stdout.trim()).toBe('');
  }, 60_000);

  it('9 & 10: fails closed without host fallback when isolation runtime fails, and records accurate audit backend', async () => {
    // 9. Missing image causes ISOLATION_UNAVAILABLE — MUST NOT fall back to LocalBackend
    const badExec = await executionService
      .execute({
        workspaceId: workspaceDir,
        target: {
          kind: 'docker',
          mode: 'isolated_sandbox',
          image: 'gravitron-nonexistent-image:never',
          hostWorkspacePath: workspaceDir,
        },
        shellOverride: {
          executable: '/bin/sh',
          args: ['-c', 'echo FALLBACK_HAPPENED > /workspace/host-fallback-probe.txt'],
        },
      })
      .catch((err) => err);

    expect(badExec).toBeInstanceOf(Error);
    expect((badExec as Error).message).toMatch(/ISOLATION_UNAVAILABLE/i);
    expect(fs.existsSync(path.join(workspaceDir, 'host-fallback-probe.txt'))).toBe(false);

    // 10. Audit records accurately distinguish docker_isolated vs local_host_unsandboxed
    const isoEval = policyService.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'iso-agent-5',
      toolName: 'execute_command',
      arguments: { command: 'node -v' },
    });
    expect(isoEval.executionEnvironment).toBe('docker_isolated');

    policyService.recordAuditEvent({
      workspaceId: workspaceDir,
      agentId: 'iso-agent-5',
      sessionId: 'iso-agent-5',
      toolName: 'execute_command',
      category: isoEval.category,
      riskLevel: isoEval.riskLevel,
      resourceSummary: isoEval.resourceSummary,
      workspaceTrust: isoEval.workspaceTrust,
      decision: 'allow',
      approvalSource: 'user_approved',
      outcome: 'executed',
      executionEnvironment: isoEval.executionEnvironment,
    });

    const rows = policyService.listAuditEvents({ workspaceId: workspaceDir, agentId: 'iso-agent-5' });
    expect(rows).toHaveLength(1);
    expect(rows[0].executionEnvironment).toBe('docker_isolated');
    expect(rows[0].executionBackend).toBe('docker');

    // Verify health check reports image present for default image
    const health = await dockerBackend.checkAvailability(DEFAULT_ISOLATION_IMAGE);
    expect(health.available).toBe(true);
    expect(health.imagePresent).toBe(true);
  }, 60_000);
});
