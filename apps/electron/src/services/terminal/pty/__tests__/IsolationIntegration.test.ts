import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Channels } from '@ag/protocol';
import { DockerBackend } from '../DockerBackend';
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
import { TaskService } from '../../../tasks/TaskService';
import { NodeDebugService } from '../../../NodeDebugService';
import { GitService } from '../../../GitService';
import { AgentRuntime } from '@ag/worker-ai';

describe('Priority 3B Final Integration Acceptance — Isolation Consistency & Boundaries', () => {
  let baseDir: string;
  let workspaceDir: string;
  let dockerBackend: DockerBackend;
  let policyService: ExecutionPolicyService;
  let executionService: WorkspaceExecutionService;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p3b-int-store-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p3b-int-ws-'));
    fs.writeFileSync(path.join(workspaceDir, 'index.js'), 'console.log("ok");\n', 'utf8');

    policyService = new ExecutionPolicyService(baseDir);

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
  });

  afterEach(async () => {
    await executionService.stop();
    dockerBackend.dispose();
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('1. Docker-isolated TaskService / TaskRunner executes inside a real Docker container (non-root UID 1000)', async () => {
    policyService.setWorkspaceTrust(workspaceDir, 'trusted');
    policyService.setWorkspaceIsolationMode(workspaceDir, 'docker_isolated');

    const events: any[] = [];
    const mockWindow: any = {
      broadcast: (_channel: string, evt: any) => {
        events.push(evt);
      },
    };

    const taskService = new TaskService(
      () => mockWindow,
      () => executionService,
      policyService
    );

    const { executionId } = await taskService.runWorkspaceTask({
      workspacePath: workspaceDir,
      label: 'Docker Task Probe',
      command: '/bin/sh',
      args: ['-c', 'echo UID=$(id -u) && echo TASK_RAN_IN_DOCKER > /workspace/task-proof.txt'],
    });

    // Wait up to 20s for container task completion
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const completed = events.find(
        (e) =>
          e.executionId === executionId &&
          e.category === 'lifecycle' &&
          e.kind === 'completed'
      );
      if (completed) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    const outputText = events
      .filter((e) => e.executionId === executionId && e.category === 'output')
      .map((e) => String(e.data || ''))
      .join('');

    expect(outputText).toContain('UID=1000');
    expect(fs.readFileSync(path.join(workspaceDir, 'task-proof.txt'), 'utf8').trim()).toBe(
      'TASK_RAN_IN_DOCKER'
    );
    taskService.dispose();
  }, 45_000);

  it('2. Docker-isolated NodeDebugService explicitly blocks unsandboxed host launch instead of silently falling back', async () => {
    policyService.setWorkspaceTrust(workspaceDir, 'trusted');
    policyService.setWorkspaceIsolationMode(workspaceDir, 'docker_isolated');

    const debugService = new NodeDebugService(
      () => ({ broadcast: () => {} }) as any,
      policyService
    );

    await expect(
      debugService.launch({
        workspacePath: workspaceDir,
        entryFile: 'index.js',
      })
    ).rejects.toThrow(/ISOLATION_POLICY_VIOLATION: Local Node debugging is unsupported in Docker-isolated workspaces/i);
  });

  it('3. GitService disables repo-controlled hooks & core.fsmonitor in untrusted/restricted workspaces and preserves them when trusted', () => {
    const gitService = new GitService(policyService);

    // Untrusted by default -> hooks and fsmonitor disabled
    const untrustedArgs = gitService.buildEffectiveGitArgs(workspaceDir, ['commit', '-m', 'test']);
    expect(untrustedArgs.slice(0, 4)).toEqual([
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
    ]);

    // Restricted -> hooks and fsmonitor disabled
    policyService.setWorkspaceTrust(workspaceDir, 'restricted');
    const restrictedArgs = gitService.buildEffectiveGitArgs(workspaceDir, ['status']);
    expect(restrictedArgs.slice(0, 4)).toEqual([
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
    ]);

    // Trusted -> normal user Git hooks preserved
    policyService.setWorkspaceTrust(workspaceDir, 'trusted');
    const trustedArgs = gitService.buildEffectiveGitArgs(workspaceDir, ['commit', '-m', 'test']);
    expect(trustedArgs).toEqual(['commit', '-m', 'test']);
  });

  it('4 & 5. Agent ToolRegistry has no alternate terminal/task/debug/git bypasses, and Restricted blocks TaskService', async () => {
    const runtime = new AgentRuntime({ capabilityBridge: {} as any });
    const toolNames = runtime.getToolRegistry().getDefinitions().map((d) => d.name);

    // Only execute_command is a process-launch tool; no direct terminal/task/debug/git IPC tools exist
    expect(toolNames).toContain('execute_command');
    expect(toolNames.some((n) => /terminal|debug|task_run|git_/i.test(n))).toBe(false);

    // Restricted workspace blocks TaskService / TaskRunner execution
    policyService.setWorkspaceTrust(workspaceDir, 'restricted');
    const { TaskRunner } = await import('../../../tasks/TaskRunner');
    const { ProblemMatcherRegistry } = await import('../../../tasks/diagnostics/ProblemMatcherRegistry');
    const runner = new TaskRunner(
      'exec-restricted-1',
      {
        definition: {
          id: 't-res',
          name: 'Blocked Restricted Task',
          type: 'shell',
          command: 'echo',
          args: ['should-not-run'],
          cwd: workspaceDir,
          group: 'build',
        },
        target: { kind: 'local' },
        traceContext: {
          taskId: 't-res',
          executionId: 'exec-restricted-1',
          workspaceId: workspaceDir,
          traceId: 'tr-1',
          correlationId: 'co-1',
          reason: 'User',
        },
        executable: 'echo',
        args: ['should-not-run'],
        cwd: workspaceDir,
        environment: {},
      },
      executionService,
      new ProblemMatcherRegistry(),
      () => {}
    );

    await expect(runner.run()).rejects.toThrow(/Restricted mode; local host execution is blocked/i);
  });

  it('6. Audit records accurately distinguish docker vs local execution backends', () => {
    policyService.setWorkspaceTrust(workspaceDir, 'trusted');
    policyService.setWorkspaceIsolationMode(workspaceDir, 'docker_isolated');

    const dockerEval = policyService.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-iso',
      toolName: 'execute_command',
      arguments: { command: 'node -v' },
    });
    expect(dockerEval.executionEnvironment).toBe('docker_isolated');
    policyService.recordAuditEvent({
      workspaceId: workspaceDir,
      agentId: 'sess-iso',
      toolName: 'execute_command',
      category: dockerEval.category,
      riskLevel: dockerEval.riskLevel,
      resourceSummary: dockerEval.resourceSummary,
      workspaceTrust: dockerEval.workspaceTrust,
      decision: 'allow',
      approvalSource: 'user_approved',
      outcome: 'executed',
      executionEnvironment: dockerEval.executionEnvironment,
    });

    policyService.setWorkspaceIsolationMode(workspaceDir, 'local_host_unsandboxed');
    const localEval = policyService.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-loc',
      toolName: 'execute_command',
      arguments: { command: 'node -v' },
    });
    expect(localEval.executionEnvironment).toBe('local_host_unsandboxed');
    policyService.recordAuditEvent({
      workspaceId: workspaceDir,
      agentId: 'sess-loc',
      toolName: 'execute_command',
      category: localEval.category,
      riskLevel: localEval.riskLevel,
      resourceSummary: localEval.resourceSummary,
      workspaceTrust: localEval.workspaceTrust,
      decision: 'allow',
      approvalSource: 'user_approved',
      outcome: 'executed',
      executionEnvironment: localEval.executionEnvironment,
    });

    const dockerAudit = policyService.listAuditEvents({ workspaceId: workspaceDir, agentId: 'sess-iso' });
    const localAudit = policyService.listAuditEvents({ workspaceId: workspaceDir, agentId: 'sess-loc' });
    expect(dockerAudit[0].executionBackend).toBe('docker');
    expect(localAudit[0].executionBackend).toBe('local');
  });
});
