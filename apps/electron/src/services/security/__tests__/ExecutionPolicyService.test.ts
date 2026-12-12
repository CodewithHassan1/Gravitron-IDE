import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ExecutionPolicyService,
  redactSensitiveSummary,
  resolveCanonicalWorkspace,
} from '../ExecutionPolicyService';
import { WorkspaceTrustPolicy } from '../../execution/policies/Policies';

describe('ExecutionPolicyService & WorkspaceTrustPolicy', () => {
  let baseDir: string;
  let workspaceDir: string;
  let outsideDir: string;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-exec-policy-store-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-exec-policy-ws-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-exec-policy-out-'));
    fs.writeFileSync(path.join(workspaceDir, 'app.ts'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET\n', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('defaults new workspaces to untrusted, restricts writes/commands to once-only ask, and blocks destructive ops', () => {
    const svc = new ExecutionPolicyService(baseDir);
    const policy = svc.getWorkspacePolicy(workspaceDir);
    expect(policy.trustState).toBe('untrusted');
    expect(policy.pathValid).toBe(true);
    expect(policy.canonicalWorkspaceId).toMatch(/^ws_[a-f0-9]{24}$/);

    // Reads are allowed
    const readEval = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-1',
      toolName: 'read_file',
      arguments: { path: 'app.ts' },
    });
    expect(readEval.decision).toBe('allow');

    // Writes require once-only confirmation even if autoApproveRequested is true
    const writeEval = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-1',
      toolName: 'write_file',
      arguments: { path: 'app.ts', content: 'export const x = 2;' },
      autoApproveRequested: true,
    });
    expect(writeEval.decision).toBe('ask');
    expect(writeEval.allowedScopes).toEqual(['once', 'deny_once', 'deny_workspace']);
    expect(writeEval.allowedScopes).not.toContain('workspace');
    expect(writeEval.allowedScopes).not.toContain('session');

    // Local host commands require once-only confirmation and are labeled unsandboxed
    const cmdEval = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-1',
      toolName: 'execute_command',
      arguments: { command: 'node -v' },
      autoApproveRequested: true,
    });
    expect(cmdEval.decision).toBe('ask');
    expect(cmdEval.executionEnvironment).toBe('local_host_unsandboxed');

    // Destructive commands are denied outright in untrusted workspaces
    const rmEval = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-1',
      toolName: 'execute_command',
      arguments: { command: 'rm -rf ./dist' },
    });
    expect(rmEval.decision).toBe('deny');
    expect(rmEval.category).toBe('file_delete');
    expect(rmEval.destructive).toBe(true);
  });

  it('persists trust decisions across restarts, handles revocation, and fails closed on missing/moved workspaces', () => {
    const svc1 = new ExecutionPolicyService(baseDir);
    svc1.setWorkspaceTrust(workspaceDir, 'trusted');
    svc1.setToolPermission(workspaceDir, 'file_write', 'allow_workspace');

    // Reload from disk in a fresh service instance
    const svc2 = new ExecutionPolicyService(baseDir);
    const reloaded = svc2.getWorkspacePolicy(workspaceDir);
    expect(reloaded.trustState).toBe('trusted');
    expect(reloaded.permissions.file_write).toBe('allow_workspace');

    const writeEval = svc2.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-2',
      toolName: 'write_file',
      arguments: { path: 'app.ts', content: 'updated' },
    });
    expect(writeEval.decision).toBe('allow');
    expect(writeEval.approvalSource).toBe('workspace_grant');

    // Revoke trust & grants
    const revoked = svc2.revokeWorkspacePermissions(workspaceDir, { revokeTrust: true });
    expect(revoked.trustState).toBe('untrusted');
    expect(revoked.permissions).toEqual({});

    // Missing/moved workspace fails closed
    const missingDir = path.join(os.tmpdir(), 'ag-nonexistent-ws-' + Date.now());
    const missingEval = svc2.evaluateToolPermission({
      workspacePath: missingDir,
      toolName: 'read_file',
      arguments: { path: 'app.ts' },
    });
    expect(missingEval.decision).toBe('deny');
    expect(missingEval.approvalSource).toBe('fail_closed');
  });

  it('expires session grants when endSession is called', () => {
    const svc = new ExecutionPolicyService(baseDir);
    svc.setWorkspaceTrust(workspaceDir, 'trusted');
    svc.setToolPermission(workspaceDir, 'terminal_execute', 'allow_session', 'sess-a');

    const during = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-a',
      toolName: 'execute_command',
      arguments: { command: 'npm test' },
    });
    expect(during.decision).toBe('allow');
    expect(during.approvalSource).toBe('session_grant');

    // Different session does NOT inherit sess-a grant
    const otherSession = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-b',
      toolName: 'execute_command',
      arguments: { command: 'npm test' },
    });
    expect(otherSession.decision).toBe('ask');

    // Ending sess-a revokes the grant immediately
    svc.endSession('sess-a');
    const afterEnd = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-a',
      toolName: 'execute_command',
      arguments: { command: 'npm test' },
    });
    expect(afterEnd.decision).toBe('ask');
  });

  it('keeps network enabled shell commands on per-operation approval even in trusted workspaces', () => {
    const svc = new ExecutionPolicyService(baseDir);
    svc.setWorkspaceTrust(workspaceDir, 'trusted');
    expect(() => svc.setToolPermission(workspaceDir, 'network_access', 'allow_workspace')).toThrow(/egress policy/i);
    expect(() => svc.setToolPermission(workspaceDir, 'network_access', 'allow_session', 'sess-net')).toThrow(/egress policy/i);

    const evaluation = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-net',
      toolName: 'execute_command',
      arguments: { command: 'curl https://example.com' },
    });
    expect(evaluation.category).toBe('network_access');
    expect(evaluation.decision).toBe('ask');
    expect(evaluation.allowedScopes).toEqual(['once', 'deny_once', 'deny_workspace']);

    const approval = svc.applyApprovalDecision({
      workspacePath: workspaceDir,
      sessionId: 'sess-net',
      category: 'network_access',
      destructive: false,
      approved: true,
      scope: 'session',
    });
    expect(approval).toEqual({ effectiveApproved: true, appliedScope: 'once' });
  });

  it('enforces explicit deny over policy_auto and prevents destructive ops from inheriting harmless grants', () => {
    const svc = new ExecutionPolicyService(baseDir);
    svc.setWorkspaceTrust(workspaceDir, 'trusted');
    svc.setToolPermission(workspaceDir, 'file_read', 'allow_workspace');
    svc.setToolPermission(workspaceDir, 'file_write', 'allow_workspace');
    svc.setToolPermission(workspaceDir, 'terminal_execute', 'allow_workspace');
    svc.setToolPermission(workspaceDir, 'network_access', 'deny');

    // Explicit deny overrides autoApproveRequested (policy_auto)
    const netEval = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-1',
      toolName: 'execute_command',
      arguments: { command: 'curl https://example.com' },
      autoApproveRequested: true,
    });
    expect(netEval.category).toBe('network_access');
    expect(netEval.decision).toBe('deny');
    expect(netEval.approvalSource).toBe('explicit_deny');

    // Destructive command does NOT inherit terminal_execute or file_write workspace grants
    const destructiveEval = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-1',
      toolName: 'execute_command',
      arguments: { command: 'git reset --hard HEAD~1' },
      autoApproveRequested: true,
    });
    expect(destructiveEval.category).toBe('file_delete');
    expect(destructiveEval.destructive).toBe(true);
    expect(destructiveEval.decision).toBe('ask');
    expect(destructiveEval.allowedScopes).not.toContain('workspace');
    expect(destructiveEval.allowedScopes).not.toContain('session');

    // Cannot persist allow_workspace on file_delete
    expect(() => svc.setToolPermission(workspaceDir, 'file_delete', 'allow_workspace')).toThrow();
  });

  it('fails closed on malformed or tampered persisted policy files', () => {
    fs.writeFileSync(path.join(baseDir, 'execution-trust-policy.json'), '{not-valid-json', 'utf8');
    const corruptSvc = new ExecutionPolicyService(baseDir);
    expect(corruptSvc.isPolicyStoreCorrupt()).toBe(true);

    const evalRes = corruptSvc.evaluateToolPermission({
      workspacePath: workspaceDir,
      toolName: 'read_file',
      arguments: { path: 'app.ts' },
      autoApproveRequested: true,
    });
    expect(evalRes.decision).toBe('deny');
    expect(evalRes.approvalSource).toBe('fail_closed');

    // Tampered allow_workspace on file_delete also fails closed
    const canonical = resolveCanonicalWorkspace(workspaceDir).canonicalWorkspaceId;
    fs.writeFileSync(
      path.join(baseDir, 'execution-trust-policy.json'),
      JSON.stringify({
        version: 1,
        workspaces: {
          [canonical]: {
            canonicalWorkspaceId: canonical,
            workspacePath: workspaceDir,
            trustState: 'trusted',
            updatedAt: Date.now(),
            permissions: { file_delete: 'allow_workspace' },
          },
        },
      }),
      'utf8'
    );
    const tamperedSvc = new ExecutionPolicyService(baseDir);
    expect(tamperedSvc.isPolicyStoreCorrupt()).toBe(true);
  });

  it('rejects forged approvals on restricted/denied workspaces and blocks path traversal & symlink escapes', () => {
    const svc = new ExecutionPolicyService(baseDir);
    svc.setWorkspaceTrust(workspaceDir, 'restricted');

    // Restricted blocks WorkspaceTrustPolicy.validate() for host execution
    const trustPolicy = new WorkspaceTrustPolicy(svc);
    expect(() =>
      trustPolicy.validate({
        workspaceId: workspaceDir,
        target: { kind: 'local' },
      } as any)
    ).toThrow(/Restricted mode/i);

    // Forged approval in restricted workspace is rejected
    const forged = svc.applyApprovalDecision({
      workspacePath: workspaceDir,
      sessionId: 'sess-1',
      category: 'file_write',
      destructive: false,
      approved: true,
      scope: 'workspace',
    });
    expect(forged.effectiveApproved).toBe(false);

    // Switch to trusted and test traversal & cwd escape
    svc.setWorkspaceTrust(workspaceDir, 'trusted');
    const traversal = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      toolName: 'write_file',
      arguments: { path: '../escape.txt', content: 'evil' },
    });
    expect(traversal.decision).toBe('deny');
    expect(traversal.approvalSource).toBe('fail_closed');

    const cwdEscape = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      toolName: 'execute_command',
      arguments: { command: 'dir', cwd: outsideDir },
    });
    expect(cwdEscape.decision).toBe('deny');
    expect(cwdEscape.approvalSource).toBe('fail_closed');

    // Test symlink escape when OS permits creating symlinks
    const linkPath = path.join(workspaceDir, 'linked-outside.txt');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), linkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow unprivileged file symlinks
    }
    if (symlinkCreated) {
      const symEval = svc.evaluateToolPermission({
        workspacePath: workspaceDir,
        toolName: 'read_file',
        arguments: { path: 'linked-outside.txt' },
      });
      expect(symEval.decision).toBe('deny');
      expect(symEval.approvalSource).toBe('fail_closed');
    }
  });

  it('persists execution audit records with secret redaction and supports filtering', () => {
    const svc = new ExecutionPolicyService(baseDir);
    svc.recordAuditEvent({
      workspaceId: workspaceDir,
      agentId: 'agent-1',
      sessionId: 'agent-1',
      toolName: 'execute_command',
      category: 'network_access',
      riskLevel: 'high',
      resourceSummary:
        'curl -H "Authorization: Bearer secret_abc123" https://api.test?api_key=AIzaSyA123456789012345678901234567890&password=mySecretPass',
      workspaceTrust: 'trusted',
      decision: 'deny',
      approvalSource: 'explicit_deny',
      outcome: 'blocked_policy',
      reason: 'Denied network call with token sk-1234567890abcdefghijklmnop',
      executionEnvironment: 'local_host_unsandboxed',
    });

    svc.recordAuditEvent({
      workspaceId: workspaceDir,
      agentId: 'agent-2',
      sessionId: 'agent-2',
      toolName: 'write_file',
      category: 'file_write',
      riskLevel: 'medium',
      resourceSummary: 'write_file(app.ts)',
      workspaceTrust: 'trusted',
      decision: 'allow',
      approvalSource: 'workspace_grant',
      outcome: 'executed',
      executionEnvironment: 'workspace_fs',
    });

    const svcReloaded = new ExecutionPolicyService(baseDir);
    const all = svcReloaded.listAuditEvents({ workspaceId: workspaceDir });
    expect(all).toHaveLength(2);

    const deniedOnly = svcReloaded.listAuditEvents({
      workspaceId: workspaceDir,
      decision: 'deny',
      outcome: 'blocked_policy',
    });
    expect(deniedOnly).toHaveLength(1);
    expect(deniedOnly[0].toolName).toBe('execute_command');
    expect(deniedOnly[0].resourceSummary).not.toContain('secret_abc123');
    expect(deniedOnly[0].resourceSummary).not.toContain('AIzaSyA123456789012345678901234567890');
    expect(deniedOnly[0].resourceSummary).not.toContain('mySecretPass');
    expect(deniedOnly[0].reason).not.toContain('sk-1234567890abcdefghijklmnop');

    expect(redactSensitiveSummary('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig1234567890')).toContain(
      '[REDACTED]'
    );
  });

  it('blocks spoofed workspaceId/cwd terminal launches and NodeDebugService launches in restricted workspaces', async () => {
    const svc = new ExecutionPolicyService(baseDir);
    svc.setWorkspaceTrust(workspaceDir, 'restricted');
    const subDir = path.join(workspaceDir, 'nested');
    fs.mkdirSync(subDir, { recursive: true });

    const trustPolicy = new WorkspaceTrustPolicy(svc);
    // Spoofed workspaceId ('local-workspace') with cwd inside restricted workspace MUST fail
    expect(() =>
      trustPolicy.validate({
        workspaceId: 'local-workspace',
        cwd: subDir,
        target: { kind: 'local' },
      } as any)
    ).toThrow(/inside a Restricted workspace/i);

    // NodeDebugService MUST reject launching a process in a restricted workspace
    const { NodeDebugService } = await import('../../NodeDebugService');
    const debugSvc = new NodeDebugService(() => ({ broadcast: () => {} }) as any, svc);
    await expect(
      debugSvc.launch({
        workspacePath: workspaceDir,
        entryFile: 'app.ts',
      })
    ).rejects.toThrow(/Restricted mode; debug process launch is blocked/i);
  });

  it('enforces deny immediately at execution time even after prior session/workspace grants and with policy_auto', () => {
    const svc = new ExecutionPolicyService(baseDir);
    svc.setWorkspaceTrust(workspaceDir, 'trusted');
    svc.setToolPermission(workspaceDir, 'file_write', 'allow_workspace');
    svc.setToolPermission(workspaceDir, 'file_write', 'allow_session', 'sess-live');

    // Allowed before deny
    expect(
      svc.evaluateToolPermission({
        workspacePath: workspaceDir,
        sessionId: 'sess-live',
        toolName: 'write_file',
        arguments: { path: 'app.ts', content: 'ok' },
        autoApproveRequested: true,
      }).decision
    ).toBe('allow');

    // Setting deny clears conflicting session grant and overrides policy_auto
    svc.setToolPermission(workspaceDir, 'file_write', 'deny', 'sess-live');
    const afterDeny = svc.evaluateToolPermission({
      workspacePath: workspaceDir,
      sessionId: 'sess-live',
      toolName: 'write_file',
      arguments: { path: 'app.ts', content: 'blocked' },
      autoApproveRequested: true,
    });
    expect(afterDeny.decision).toBe('deny');
    expect(afterDeny.approvalSource).toBe('explicit_deny');
  });
});
