import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentProtocol } from '@ag/protocol';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentTaskRecoveryStore } from '../AgentTaskRecoveryStore';

describe('AgentTaskRecoveryStore', () => {
  let storeDir: string;
  let wsDir: string;

  beforeEach(() => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-task-rec-store-'));
    wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-task-rec-ws-'));
  });

  afterEach(() => {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  it('persists task recovery records and marks active tasks as interrupted/resumable across restart', () => {
    const store1 = new AgentTaskRecoveryStore(storeDir);
    store1.saveTask({
      taskId: 'task-1',
      agentId: 'task-1',
      workspaceId: wsDir,
      conversationId: 'conv-1',
      objective: 'Implement feature X',
      state: AgentProtocol.AgentState.ExecutingTool,
      resumable: false,
      plan: {
        steps: [
          { id: 's1', description: 'Read files', status: 'completed' },
          { id: 's2', description: 'Write fix', status: 'in_progress' },
        ],
      },
      completedToolCalls: [
        {
          toolCallId: 'tc-1',
          toolName: 'read_file',
          resourceSummary: 'read_file(app.ts)',
          outcome: 'executed',
          timestamp: Date.now(),
        },
      ],
      conversationHistory: [{ role: 'user', content: 'Implement feature X' }],
      checkpointId: 'task-1',
      iterationCount: 2,
      maxIterations: 25,
      continuationCount: 0,
      maxContinuations: 3,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // Simulate Electron restart with a fresh store instance
    const store2 = new AgentTaskRecoveryStore(storeDir);
    const recovered = store2.getTask('task-1');
    expect(recovered).not.toBeNull();
    expect(recovered!.state).toBe(AgentProtocol.AgentState.Cancelled);
    expect(recovered!.stopReason).toBe('cancelled');
    expect(recovered!.resumable).toBe(true);
    expect(recovered!.recoveryReason).toMatch(/interrupted by an application restart/i);
    expect(recovered!.plan?.steps[0].status).toBe('completed');
    expect(recovered!.completedToolCalls).toHaveLength(1);

    const listed = store2.listTasks(wsDir);
    expect(listed).toHaveLength(1);
    expect(listed[0].taskId).toBe('task-1');

    expect(store2.dismissTask('task-1')).toBe(true);
    expect(store2.listTasks(wsDir)).toHaveLength(0);
  });
});
