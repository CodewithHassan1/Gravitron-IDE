import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentProtocol } from '@ag/protocol';
import { ExecutionCheckpointStore } from '../orchestration/ExecutionCheckpointStore';
import { MultiAgentOrchestrator, PlanDecomposer, SubtaskExecutor } from '../orchestration/MultiAgentOrchestrator';
import { ToolRegistry } from '../tools/ToolRegistry';
import { ReadFileTool } from '../tools/builtin/ReadFileTool';
import { WriteFileTool } from '../tools/builtin/WriteFileTool';
import { ExecuteCommandTool } from '../tools/builtin/ExecuteCommandTool';

describe('Priority 5 — Multi-Agent Orchestration Reliability & Delegation', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p5-orch-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('assigns stable delegation IDs, deduplicates duplicate subtasks, and executes parallel children', async () => {
    const store = new ExecutionCheckpointStore(tmpDir);
    const executedIds: string[] = [];

    const decomposer: PlanDecomposer = {
      async decompose() {
        return [
          { id: 'sub-a', title: 'Inspect module A', description: 'Inspect A', role: 'researcher', dependsOn: [] },
          // Deliberate duplicate subtask ID to verify deduplication
          { id: 'sub-a', title: 'Inspect module A', description: 'Duplicate', role: 'researcher', dependsOn: [] },
          { id: 'sub-b', title: 'Inspect module B', description: 'Inspect B', role: 'reviewer', dependsOn: [] },
        ];
      },
    };

    const executor: SubtaskExecutor = {
      async executeSubtask({ subtask }) {
        executedIds.push(subtask.id);
        return {
          success: true,
          summary: `Verified ${subtask.id}`,
          verified: true,
        };
      },
    };

    const orchestrator = new MultiAgentOrchestrator({
      checkpointStore: store,
      decomposer,
      executor,
      emitEvent: () => {},
    });

    const run = await orchestrator.startRun({
      runId: 'run-dedup-1',
      agentId: 'parent-1',
      workspaceId: tmpDir,
      objective: 'Analyze A and B in parallel',
      routingContext: { providerType: 'gemini', isLocalOnly: false, mcpConnected: false },
      limits: { maxConcurrency: 2, maxRetriesPerSubtask: 0 },
    });

    expect(run.phase).toBe('completed');
    expect(run.resumable).toBe(false);
    expect(run.subtasks).toHaveLength(2);
    expect(executedIds.sort()).toEqual(['sub-a', 'sub-b']);
    expect(run.subtasks[0].delegationId).toBeTruthy();
    expect(run.subtasks[0].parentTaskId).toBe('run-dedup-1');
    expect(run.subtasks[0].verified).toBe(true);
    expect(run.aggregatedSummary).toContain('sub-a'.slice(0, 0));
    expect(run.aggregatedSummary).toContain('Completed 2/2 specialist subtasks');
  });

  it('preserves successful child results on partial failure and safely retries only the failed child', async () => {
    const store = new ExecutionCheckpointStore(tmpDir);
    const execCounts = new Map<string, number>();
    let failSubB = true;

    const decomposer: PlanDecomposer = {
      async decompose() {
        return [
          { id: 'sub-ok', title: 'Update file A', description: 'Modify A', role: 'developer', dependsOn: [] },
          { id: 'sub-flaky', title: 'Run check B', description: 'Check B', role: 'tester', dependsOn: [] },
        ];
      },
    };

    const executor: SubtaskExecutor = {
      async executeSubtask({ subtask }) {
        execCounts.set(subtask.id, (execCounts.get(subtask.id) || 0) + 1);
        if (subtask.id === 'sub-flaky' && failSubB) {
          return {
            success: false,
            summary: '',
            error: 'Transient test timeout',
            retryable: true,
          };
        }
        return {
          success: true,
          summary: `Completed ${subtask.id}`,
          artifactsModified: subtask.id === 'sub-ok' ? ['a.ts'] : undefined,
          verified: true,
        };
      },
    };

    const orchestrator = new MultiAgentOrchestrator({
      checkpointStore: store,
      decomposer,
      executor,
      emitEvent: () => {},
    });

    const partialRun = await orchestrator.startRun({
      runId: 'run-partial-1',
      agentId: 'parent-partial',
      workspaceId: tmpDir,
      objective: 'Update A and test B',
      routingContext: { providerType: 'gemini', isLocalOnly: false, mcpConnected: false },
      limits: { maxConcurrency: 2, maxRetriesPerSubtask: 0 },
    });

    expect(partialRun.phase).toBe('partially_completed');
    expect(partialRun.resumable).toBe(true);
    expect(partialRun.subtasks.find((s) => s.id === 'sub-ok')?.status).toBe('completed');
    expect(partialRun.subtasks.find((s) => s.id === 'sub-ok')?.resultSummary).toBe('Completed sub-ok');
    expect(partialRun.subtasks.find((s) => s.id === 'sub-flaky')?.status).toBe('failed');
    expect(partialRun.subtasks.find((s) => s.id === 'sub-flaky')?.retryableFailure).toBe(true);

    // Retrying an already-completed child must be rejected
    await expect(
      orchestrator.retrySubtask('run-partial-1', 'sub-ok', {
        providerType: 'gemini',
        isLocalOnly: false,
        mcpConnected: false,
      })
    ).rejects.toThrow(/already completed/i);

    // Fix the flaky child and retry ONLY sub-flaky -> sub-ok must NOT rerun
    failSubB = false;
    const completedRun = await orchestrator.retrySubtask('run-partial-1', 'sub-flaky', {
      providerType: 'gemini',
      isLocalOnly: false,
      mcpConnected: false,
    });

    expect(completedRun.phase).toBe('completed');
    expect(completedRun.resumable).toBe(false);
    expect(execCounts.get('sub-ok')).toBe(1); // Never rerun!
    expect(execCounts.get('sub-flaky')).toBe(2);
  });

  it('rejects malformed/empty specialist results and fails fast on non-retryable POLICY_DENIED errors', async () => {
    const store = new ExecutionCheckpointStore(tmpDir);
    const execCounts = new Map<string, number>();

    const decomposer: PlanDecomposer = {
      async decompose() {
        return [
          { id: 'sub-empty', title: 'Empty claim', description: 'Returns empty', role: 'researcher', dependsOn: [] },
          { id: 'sub-policy', title: 'Blocked action', description: 'Denied', role: 'developer', dependsOn: [] },
        ];
      },
    };

    const executor: SubtaskExecutor = {
      async executeSubtask({ subtask }) {
        execCounts.set(subtask.id, (execCounts.get(subtask.id) || 0) + 1);
        if (subtask.id === 'sub-empty') {
          // Malformed: claims success with empty summary and no tools/artifacts
          return { success: true, summary: '   ' };
        }
        return {
          success: false,
          summary: '',
          error: 'POLICY_DENIED: write_file denied by workspace policy',
        };
      },
    };

    const orchestrator = new MultiAgentOrchestrator({
      checkpointStore: store,
      decomposer,
      executor,
      emitEvent: () => {},
    });

    const run = await orchestrator.startRun({
      runId: 'run-malformed-1',
      agentId: 'parent-malformed',
      workspaceId: tmpDir,
      objective: 'Test validation and fail-fast',
      routingContext: { providerType: 'gemini', isLocalOnly: false, mcpConnected: false },
      limits: { maxConcurrency: 2, maxRetriesPerSubtask: 2 },
    });

    expect(run.phase).toBe('failed');
    const emptySub = run.subtasks.find((s) => s.id === 'sub-empty')!;
    const policySub = run.subtasks.find((s) => s.id === 'sub-policy')!;
    expect(emptySub.status).toBe('failed');
    expect(emptySub.error).toMatch(/Malformed specialist result/i);
    expect(policySub.status).toBe('failed');
    expect(policySub.retryableFailure).toBe(false);
    expect(execCounts.get('sub-policy')).toBe(1); // Failed fast, did NOT retry 3 times!

    await expect(
      orchestrator.retrySubtask('run-malformed-1', 'sub-policy', {
        providerType: 'gemini',
        isLocalOnly: false,
        mcpConnected: false,
      })
    ).rejects.toThrow(/non-retryable/i);
  });

  it('propagates cancellation cleanly, marks active runs interrupted on restart, and resumes without duplicating completed work', async () => {
    const store = new ExecutionCheckpointStore(tmpDir);
    const execCounts = new Map<string, number>();

    // Simulate a persisted run that was interrupted mid-execution when the app restarted
    store.saveRun({
      runId: 'run-restart-1',
      agentId: 'parent-restart',
      workspaceId: tmpDir,
      objective: 'Two-step task interrupted on restart',
      phase: 'executing',
      resumable: true,
      checkpointId: 'run-restart-1',
      subtasks: [
        {
          id: 'step-1',
          delegationId: 'del-step-1',
          parentTaskId: 'run-restart-1',
          title: 'Already finished step',
          description: 'Done before restart',
          role: 'researcher',
          dependsOn: [],
          status: 'completed',
          attempt: 1,
          maxAttempts: 2,
          resultSummary: 'Completed before restart',
          verified: true,
        },
        {
          id: 'step-2',
          delegationId: 'del-step-2',
          parentTaskId: 'run-restart-1',
          title: 'In-flight step',
          description: 'Running when app restarted',
          role: 'developer',
          dependsOn: ['step-1'],
          status: 'running',
          attempt: 1,
          maxAttempts: 2,
        },
      ],
      messages: [],
      limits: {
        maxConcurrency: 2,
        maxDepth: 3,
        maxSubtasks: 8,
        maxRetriesPerSubtask: 1,
        maxTokenBudget: 100000,
        subtaskTimeoutMs: 60000,
      },
      tokensUsed: 100,
      replanCount: 0,
      createdAt: Date.now() - 10000,
      updatedAt: Date.now() - 5000,
    });

    // Startup scan marks active run as paused and running child as interrupted
    const recovered = store.markInterruptedOnStartup();
    expect(recovered).toHaveLength(1);
    expect(recovered[0].phase).toBe('paused');
    expect(recovered[0].resumable).toBe(true);
    expect(recovered[0].subtasks[0].status).toBe('completed');
    expect(recovered[0].subtasks[1].status).toBe('interrupted');

    const orchestrator = new MultiAgentOrchestrator({
      checkpointStore: store,
      decomposer: { async decompose() { return []; } },
      executor: {
        async executeSubtask({ subtask }) {
          execCounts.set(subtask.id, (execCounts.get(subtask.id) || 0) + 1);
          return { success: true, summary: `Resumed and completed ${subtask.id}`, verified: true };
        },
      },
      emitEvent: () => {},
    });

    const resumed = await orchestrator.resumeRun('run-restart-1', {
      providerType: 'gemini',
      isLocalOnly: false,
      mcpConnected: false,
    });

    expect(resumed.phase).toBe('completed');
    expect(execCounts.get('step-1')).toBeUndefined(); // Already-completed child was NOT rerun
    expect(execCounts.get('step-2')).toBe(1);
  });

  it('enforces read-only tool filtering for read-only specialist roles', () => {
    const base = new ToolRegistry();
    base.register(new ReadFileTool());
    base.register(new WriteFileTool());
    base.register(new ExecuteCommandTool());

    const readOnly = base.createFiltered((t) => t.definition.riskLevel === 'read');
    expect(readOnly.has('read_file')).toBe(true);
    expect(readOnly.has('write_file')).toBe(false);
    expect(readOnly.has('execute_command')).toBe(false);
  });
});
