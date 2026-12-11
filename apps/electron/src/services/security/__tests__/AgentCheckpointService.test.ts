import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels, AgentProtocol } from '@ag/protocol';
import {
  AgentCheckpointService,
  computeUnifiedDiff,
  resolveSafeWorkspacePath,
} from '../AgentCheckpointService';
import { AgentCapabilityBridgeImpl } from '../../AgentCapabilityBridgeImpl';
import { IWorkspaceService } from '../../IWorkspaceService';
import { IWorkspaceExecutionService } from '../../execution/IWorkspaceExecutionService';
import { IntelligenceManager } from '../../IntelligenceManager';

describe('AgentCheckpointService & Workspace Containment', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let siblingEvilDir: string;
  let checkpointDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-checkpoint-test-'));
    workspaceDir = path.join(tmpRoot, 'workspace');
    siblingEvilDir = path.join(tmpRoot, 'workspace-evil');
    checkpointDir = path.join(tmpRoot, 'checkpoints');
    fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
    fs.mkdirSync(siblingEvilDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('computes accurate unified diffs and line counts', () => {
    const diff = computeUnifiedDiff(
      'src/app.ts',
      'line1\nline2\nline3\n',
      'line1\nline2-updated\nline3\nline4\n',
      true,
      true
    );
    expect(diff.addedLines).toBe(2);
    expect(diff.removedLines).toBe(1);
    expect(diff.unifiedDiff).toContain('--- a/src/app.ts');
    expect(diff.unifiedDiff).toContain('-line2');
    expect(diff.unifiedDiff).toContain('+line2-updated');
    expect(diff.unifiedDiff).toContain('+line4');
  });

  it('preserves pre-run baselines across multiple edits, persists across restarts, and safely reverts files', async () => {
    const service = new AgentCheckpointService(checkpointDir);
    service.beginRun({
      checkpointId: 'run-1',
      workspaceId: workspaceDir,
      agentId: 'agent-1',
      objective: 'Update app constant and add helper',
    });

    const targetApp = path.join(workspaceDir, 'src', 'app.ts');
    const targetHelper = path.join(workspaceDir, 'src', 'helper.ts');

    // First edit to existing file
    await service.captureBeforeWrite({
      agentId: 'agent-1',
      workspaceId: workspaceDir,
      filePath: 'src/app.ts',
      readExisting: async () => ({ exists: true, content: fs.readFileSync(targetApp, 'utf8') }),
    });
    fs.writeFileSync(targetApp, 'export const v = 2;\n', 'utf8');
    service.recordAfterWrite({
      agentId: 'agent-1',
      workspaceId: workspaceDir,
      filePath: 'src/app.ts',
      afterContent: 'export const v = 2;\n',
    });

    // Second edit to same file must STILL preserve original v=1 baseline
    await service.captureBeforeWrite({
      agentId: 'agent-1',
      workspaceId: workspaceDir,
      filePath: 'src/app.ts',
      readExisting: async () => ({ exists: true, content: fs.readFileSync(targetApp, 'utf8') }),
    });
    fs.writeFileSync(targetApp, 'export const v = 3;\nexport const extra = true;\n', 'utf8');
    service.recordAfterWrite({
      agentId: 'agent-1',
      workspaceId: workspaceDir,
      filePath: 'src/app.ts',
      afterContent: 'export const v = 3;\nexport const extra = true;\n',
    });

    // Created new file
    await service.captureBeforeWrite({
      agentId: 'agent-1',
      workspaceId: workspaceDir,
      filePath: 'src/helper.ts',
      readExisting: async () => ({ exists: false }),
    });
    fs.writeFileSync(targetHelper, 'export const help = () => 42;\n', 'utf8');
    service.recordAfterWrite({
      agentId: 'agent-1',
      workspaceId: workspaceDir,
      filePath: 'src/helper.ts',
      afterContent: 'export const help = () => 42;\n',
    });

    service.recordCommandOutcome('agent-1', workspaceDir, true);
    service.finalizeRun('agent-1', workspaceDir, 'completed', 'Updated app and added helper');

    // Simulate app restart with fresh service instance
    const restarted = new AgentCheckpointService(checkpointDir);
    const list = restarted.listCheckpoints(workspaceDir);
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe('completed');
    expect(list[0].commandCount).toBe(1);
    expect(list[0].commandsSucceeded).toBe(1);
    expect(list[0].changes).toHaveLength(2);

    const appChange = list[0].changes.find((c) => c.path === 'src/app.ts')!;
    expect(appChange.status).toBe('modified');
    expect(appChange.unifiedDiff).toContain('-export const v = 1;');
    expect(appChange.unifiedDiff).toContain('+export const v = 3;');

    // Revert created file only -> deletes file safely and marks partial_reverted
    const partial = await restarted.revertCheckpoint({
      checkpointId: 'run-1',
      workspaceId: workspaceDir,
      workspaceRoot: workspaceDir,
      filePath: 'src/helper.ts',
    });
    expect(fs.existsSync(targetHelper)).toBe(false);
    expect(fs.existsSync(targetApp)).toBe(true);
    expect(partial.status).toBe('partial_reverted');

    // Revert remaining modified file -> restores original v=1 content
    const full = await restarted.revertCheckpoint({
      checkpointId: 'run-1',
      workspaceId: workspaceDir,
      workspaceRoot: workspaceDir,
    });
    expect(fs.readFileSync(targetApp, 'utf8')).toBe('export const v = 1;\n');
    expect(full.status).toBe('reverted');
  });

  it('rejects path traversal, sibling prefix escape, and cross-workspace reverts', async () => {
    expect(() => resolveSafeWorkspacePath(workspaceDir, '../workspace-evil/pwn.txt')).toThrow(
      /escapes workspace|traversal/i
    );
    expect(() => resolveSafeWorkspacePath(workspaceDir, '')).toThrow(/Invalid/i);

    const service = new AgentCheckpointService(checkpointDir);
    service.beginRun({
      checkpointId: 'run-iso',
      workspaceId: workspaceDir,
      agentId: 'agent-iso',
      objective: 'Test isolation',
    });
    await service.captureBeforeWrite({
      agentId: 'agent-iso',
      workspaceId: workspaceDir,
      filePath: 'src/app.ts',
      readExisting: async () => ({ exists: true, content: 'a\n' }),
    });
    service.recordAfterWrite({
      agentId: 'agent-iso',
      workspaceId: workspaceDir,
      filePath: 'src/app.ts',
      afterContent: 'b\n',
    });

    await expect(
      service.revertCheckpoint({
        checkpointId: 'run-iso',
        workspaceId: siblingEvilDir,
        workspaceRoot: siblingEvilDir,
      })
    ).rejects.toThrow(/does not belong/i);
  });

  it('captures real bridge writeFile diffs and blocks escaping executeCommand cwd', async () => {
    const service = new AgentCheckpointService(checkpointDir);
    service.beginRun({
      checkpointId: 'agent-bridge',
      workspaceId: workspaceDir,
      agentId: 'agent-bridge',
      objective: 'Bridge checkpoint test',
    });

    const emitted: AgentProtocol.AgentRunCheckpoint[] = [];
    const mockWorkspaceService = {
      workspaceInfo: vi.fn().mockResolvedValue({ path: workspaceDir, isFile: false }),
      registerHandlers: vi.fn().mockReturnValue([
        {
          channel: Channels.Workspace.ReadFile,
          handler: async ({ path: rel }: { path: string }) =>
            fs.readFileSync(resolveSafeWorkspacePath(workspaceDir, rel), 'utf8'),
        },
        {
          channel: Channels.Workspace.WriteFile,
          handler: async ({ path: rel, content }: { path: string; content: string }) => {
            fs.writeFileSync(resolveSafeWorkspacePath(workspaceDir, rel), content, 'utf8');
          },
        },
      ]),
    } as unknown as IWorkspaceService;

    const mockExecutionService = {
      execute: vi.fn(),
      terminateSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as IWorkspaceExecutionService;

    const bridge = new AgentCapabilityBridgeImpl(
      mockWorkspaceService,
      mockExecutionService,
      { sendRequest: vi.fn() } as unknown as IntelligenceManager,
      undefined,
      service,
      (cp) => emitted.push(cp)
    );

    const ctx: AgentProtocol.AgentCapabilityContext = {
      agentId: 'agent-bridge',
      workspaceId: workspaceDir,
      signal: new AbortController().signal,
    };

    await bridge.writeFile(ctx, 'src/app.ts', 'export const v = 99;\n');
    expect(emitted.length).toBeGreaterThanOrEqual(1);
    expect(emitted[emitted.length - 1].changes[0].addedLines).toBe(1);
    expect(emitted[emitted.length - 1].changes[0].removedLines).toBe(1);

    // Escaping cwd must be rejected cleanly by policy/containment
    const escapedRes = await bridge.executeCommand(ctx, 'echo bad', siblingEvilDir);
    expect(escapedRes.outcome).toBe('terminated_by_policy');
    expect(escapedRes.policyViolation).toMatch(/OUTSIDE WORKSPACE/i);
    expect(mockExecutionService.execute).not.toHaveBeenCalled();
  });

  it('enforces accepted-change rollback guards, partial-eligible rollback, concurrent multi-agent writes, and 512KB cap', async () => {
    const service = new AgentCheckpointService(checkpointDir);
    service.beginRun({
      checkpointId: 'orch-run-1',
      workspaceId: workspaceDir,
      agentId: 'orch-agent-main',
      runId: 'orch-run-1',
      objective: 'Concurrent multi-agent test',
    });
    service.registerAgentAlias('subtask-1', 'orch-run-1');
    service.registerAgentAlias('subtask-2', 'orch-run-1');

    const mockWorkspaceService = {
      workspaceInfo: vi.fn().mockResolvedValue({ path: workspaceDir, isFile: false }),
      registerHandlers: vi.fn().mockReturnValue([
        {
          channel: Channels.Workspace.ReadFile,
          handler: async ({ path: rel }: { path: string }) =>
            fs.readFileSync(resolveSafeWorkspacePath(workspaceDir, rel), 'utf8'),
        },
        {
          channel: Channels.Workspace.WriteFile,
          handler: async ({ path: rel, content }: { path: string; content: string }) => {
            fs.writeFileSync(resolveSafeWorkspacePath(workspaceDir, rel), content, 'utf8');
          },
        },
      ]),
    } as unknown as IWorkspaceService;

    const bridge = new AgentCapabilityBridgeImpl(
      mockWorkspaceService,
      { execute: vi.fn(), terminateSession: vi.fn().mockResolvedValue(undefined) } as unknown as IWorkspaceExecutionService,
      { sendRequest: vi.fn() } as unknown as IntelligenceManager,
      undefined,
      service
    );

    const signal = new AbortController().signal;
    // Concurrent writes from two subtask agents to the SAME file + another file must preserve original v=1 baseline
    await Promise.all([
      bridge.writeFile({ agentId: 'subtask-1', workspaceId: workspaceDir, signal }, 'src/app.ts', 'export const v = 10;\n'),
      bridge.writeFile({ agentId: 'subtask-2', workspaceId: workspaceDir, signal }, 'src/app.ts', 'export const v = 20;\n'),
      bridge.writeFile({ agentId: 'subtask-2', workspaceId: workspaceDir, signal }, 'src/second.ts', 'export const s = 1;\n'),
    ]);

    const cpAfterConcurrent = service.getCheckpoint('orch-run-1')!;
    expect(cpAfterConcurrent.changes).toHaveLength(2);
    const appChg = cpAfterConcurrent.changes.find((c) => c.path === 'src/app.ts')!;
    expect(appChg.unifiedDiff).toContain('-export const v = 1;');

    // Accept src/app.ts ONLY, leaving src/second.ts eligible for rollback
    service.acceptCheckpoint({
      checkpointId: 'orch-run-1',
      workspaceId: workspaceDir,
      filePath: 'src/app.ts',
    });

    await expect(
      service.revertCheckpoint({
        checkpointId: 'orch-run-1',
        workspaceId: workspaceDir,
        workspaceRoot: workspaceDir,
        filePath: 'src/app.ts',
      })
    ).rejects.toThrow(/already been accepted/i);

    // Full-run rollback reverts ONLY eligible src/second.ts, leaving accepted src/app.ts untouched
    const partialRollback = await service.revertCheckpoint({
      checkpointId: 'orch-run-1',
      workspaceId: workspaceDir,
      workspaceRoot: workspaceDir,
    });
    expect(partialRollback.status).toBe('partial_reverted');
    expect(fs.existsSync(path.join(workspaceDir, 'src', 'second.ts'))).toBe(false);
    expect(fs.existsSync(path.join(workspaceDir, 'src', 'app.ts'))).toBe(true);

    // Accept remaining full run checkpoint
    const fullRun = service.beginRun({
      checkpointId: 'run-accept-all',
      workspaceId: workspaceDir,
      agentId: 'run-accept-all',
      objective: 'Accept all',
    });
    expect(fullRun.status).toBe('active');
    await bridge.writeFile({ agentId: 'run-accept-all', workspaceId: workspaceDir, signal }, 'src/accept.ts', 'ok\n');
    const acceptedRun = service.acceptCheckpoint({ checkpointId: 'run-accept-all', workspaceId: workspaceDir });
    expect(acceptedRun.status).toBe('accepted');
    await expect(
      service.revertCheckpoint({
        checkpointId: 'run-accept-all',
        workspaceId: workspaceDir,
        workspaceRoot: workspaceDir,
      })
    ).rejects.toThrow(/already been accepted/i);

    // Oversized (>512KB) existing file is flagged and rejected on automatic rollback
    const bigRel = 'src/large.txt';
    const bigAbs = path.join(workspaceDir, bigRel);
    fs.writeFileSync(bigAbs, 'A'.repeat(520 * 1024), 'utf8');
    await bridge.writeFile(
      { agentId: 'run-oversized', workspaceId: workspaceDir, signal },
      bigRel,
      'small replacement\n'
    );
    const bigCp = service.getCheckpoint('run-oversized')!;
    expect(bigCp.changes[0].oversized).toBe(true);
    await expect(
      service.revertCheckpoint({
        checkpointId: 'run-oversized',
        workspaceId: workspaceDir,
        workspaceRoot: workspaceDir,
      })
    ).rejects.toThrow(/512KB/i);
  });
});
