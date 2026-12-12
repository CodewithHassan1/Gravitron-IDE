import { describe, it, expect, beforeEach } from 'vitest';
import { useAgentStore } from '../useAgentStore';
import { AgentProtocol } from '@ag/protocol';

describe('useAgentStore', () => {
  beforeEach(() => {
    useAgentStore.getState().clear();
  });

  it('Test D - Stale event rejection', () => {
    const store = useAgentStore.getState();

    // Apply initial snapshot with sequence = 100
    store.applySnapshot({
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      state: AgentProtocol.AgentState.Planning,
      displayMessages: [],
      sequence: 100,
    });

    let currentState = useAgentStore.getState();
    expect(currentState.lastSequence).toBe(100);

    // Inject event sequence = 99 (Expected: IGNORED)
    store.processEvent({
      eventId: 'e1',
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      sequence: 99,
      timestamp: Date.now(),
      type: AgentProtocol.AgentEventType.StateChanged,
      payload: {
        type: AgentProtocol.AgentEventType.StateChanged,
        agentId: 'agent-1',
        state: AgentProtocol.AgentState.CallingProvider,
      },
    });

    currentState = useAgentStore.getState();
    expect(currentState.lastSequence).toBe(100);
    expect(currentState.state).toBe(AgentProtocol.AgentState.Planning);

    // Inject event sequence = 101 (Expected: APPLIED)
    store.processEvent({
      eventId: 'e2',
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      sequence: 101,
      timestamp: Date.now(),
      type: AgentProtocol.AgentEventType.StateChanged,
      payload: {
        type: AgentProtocol.AgentEventType.StateChanged,
        agentId: 'agent-1',
        state: AgentProtocol.AgentState.CallingProvider,
      },
    });

    currentState = useAgentStore.getState();
    expect(currentState.lastSequence).toBe(101);
    expect(currentState.state).toBe(AgentProtocol.AgentState.CallingProvider);

    // Inject event sequence = 101 again (Expected: IGNORED)
    store.processEvent({
      eventId: 'e3',
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      sequence: 101,
      timestamp: Date.now(),
      type: AgentProtocol.AgentEventType.StateChanged,
      payload: {
        type: AgentProtocol.AgentEventType.StateChanged,
        agentId: 'agent-1',
        state: AgentProtocol.AgentState.Streaming,
      },
    });

    currentState = useAgentStore.getState();
    expect(currentState.lastSequence).toBe(101); // remains 101
    expect(currentState.state).toBe(AgentProtocol.AgentState.CallingProvider); // remains CallingProvider
  });

  it('Test E - Multiple agents isolation', () => {
    const store = useAgentStore.getState();

    // Initial agent A
    store.applySnapshot({
      agentId: 'agent-A',
      workspaceId: 'ws-A',
      state: AgentProtocol.AgentState.Planning,
      displayMessages: [],
      sequence: 10,
    });

    // Event from agent B (should be ignored since we are tracking agent-A)
    store.processEvent({
      eventId: 'e1',
      agentId: 'agent-B',
      workspaceId: 'ws-B',
      sequence: 11,
      timestamp: Date.now(),
      type: AgentProtocol.AgentEventType.StateChanged,
      payload: {
        type: AgentProtocol.AgentEventType.StateChanged,
        agentId: 'agent-B',
        state: AgentProtocol.AgentState.Completed,
      },
    });

    const currentState = useAgentStore.getState();
    expect(currentState.agentId).toBe('agent-A');
    expect(currentState.workspaceId).toBe('ws-A');
    expect(currentState.state).toBe(AgentProtocol.AgentState.Planning);
  });

  it('keeps streamed response segments around command activity and appends file provenance to the final report', () => {
    const store = useAgentStore.getState();
    store.beginRun('C:/workspace');
    const agentId = useAgentStore.getState().agentId!;
    let sequence = 0;
    const send = (type: AgentProtocol.AgentEventType, payload: any, timestamp = Date.now() + sequence) => {
      sequence += 1;
      useAgentStore.getState().processEvent({
        eventId: `event-${sequence}`,
        agentId,
        workspaceId: 'C:/workspace',
        sequence,
        timestamp,
        type,
        payload,
      });
    };

    send(AgentProtocol.AgentEventType.StreamEvent, { type: AgentProtocol.AgentEventType.StreamEvent, event: { type: 'text-delta', content: 'Inspecting.' } });
    send(AgentProtocol.AgentEventType.StreamEvent, { type: AgentProtocol.AgentEventType.StreamEvent, event: { type: 'tool-call-complete', toolCall: { id: 'call-1', name: 'execute_command', arguments: { command: 'git status' } } } });
    const now = Date.now();
    send(AgentProtocol.AgentEventType.CommandExecutionUpdated, {
      type: AgentProtocol.AgentEventType.CommandExecutionUpdated,
      execution: {
        commandId: 'command-1', agentId, workspaceId: 'C:/workspace', command: 'git status', description: 'Check status',
        status: 'completed', startedAt: now, deadlineAt: now + 1000, configuredTimeoutMs: 1000, maxTimeoutMs: 1000,
        canExtend: false, elapsedMs: 12, extensions: [], stdout: 'clean', exitCode: 0,
      },
    }, now + 2);
    send(AgentProtocol.AgentEventType.FileAnalyzed, {
      type: AgentProtocol.AgentEventType.FileAnalyzed, agentId, relativePath: 'src/app.ts', lineStart: 1, lineEnd: 4,
    }, now + 3);
    send(AgentProtocol.AgentEventType.StreamEvent, { type: AgentProtocol.AgentEventType.StreamEvent, event: { type: 'text-delta', content: 'Done.' } }, now + 4);
    send(AgentProtocol.AgentEventType.StateChanged, {
      type: AgentProtocol.AgentEventType.StateChanged, agentId, state: AgentProtocol.AgentState.Completed,
    }, now + 5);

    const messages = useAgentStore.getState().displayMessages;
    expect(messages.filter((message) => message.role === 'assistant').map((message) => message.content)).toEqual([
      'Inspecting.', 'Done.\n\nFiles analyzed:\n- src/app.ts — L1–L4',
    ]);
    expect(messages.find((message) => message.role === 'tool')?.content).toBe('Analyzed src/app.ts — L1–L4');
    expect(useAgentStore.getState().commandExecutionOrder).toEqual(['command-1']);
  });

  it('Test F - Multi-conversation history preserves, switches, pins, renames, and archives conversations', () => {
    const store = useAgentStore.getState();

    store.addUserMessage('First conversation prompt');
    const firstId = useAgentStore.getState().activeConversationId;
    store.renameConversation('Auth Investigation', firstId);
    store.togglePinConversation(firstId);

    // Create a second conversation without losing the first
    store.createNewConversation('ws-2');
    const secondId = useAgentStore.getState().activeConversationId;
    expect(secondId).not.toBe(firstId);
    expect(useAgentStore.getState().displayMessages).toHaveLength(0);

    store.addUserMessage('Second conversation prompt');

    // Switch back to the first conversation
    store.selectConversation(firstId);
    const restored = useAgentStore.getState();
    expect(restored.activeConversationId).toBe(firstId);
    expect(restored.customTitle).toBe('Auth Investigation');
    expect(restored.isPinned).toBe(true);
    expect(restored.displayMessages.map((m) => m.content)).toEqual(['First conversation prompt']);

    // Archive first conversation cleanly
    store.archiveConversation(firstId);
    const afterArchive = useAgentStore.getState();
    expect(afterArchive.activeConversationId).not.toBe(firstId);
    const archivedRecord = afterArchive.conversations.find((c) => c.id === firstId);
    expect(archivedRecord?.archived).toBe(true);
  });

  it('Test G - Tracks CheckpointUpdated events and upserts reverted status cleanly', () => {
    const store = useAgentStore.getState();
    store.setRunCheckpoints([]);
    store.beginRun('ws-cp-1');

    const cp: AgentProtocol.AgentRunCheckpoint = {
      checkpointId: 'agent-cp-1',
      workspaceId: 'ws-cp-1',
      agentId: 'agent-cp-1',
      objective: 'Update file',
      createdAt: 1000,
      updatedAt: 2000,
      status: 'completed',
      summary: 'Updated src/app.ts cleanly',
      changes: [
        {
          path: 'src/app.ts',
          status: 'modified',
          beforeExists: true,
          afterExists: true,
          addedLines: 2,
          removedLines: 1,
          unifiedDiff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,2 @@\n-old\n+new\n+line2',
          updatedAt: 2000,
        },
      ],
      commandCount: 1,
      commandsSucceeded: 1,
      commandsFailed: 0,
    };

    store.processEvent({
      eventId: 'ev-cp-1',
      agentId: 'agent-cp-1',
      workspaceId: 'ws-cp-1',
      sequence: 1,
      timestamp: 2000,
      type: AgentProtocol.AgentEventType.CheckpointUpdated,
      payload: {
        type: AgentProtocol.AgentEventType.CheckpointUpdated,
        agentId: 'agent-cp-1',
        checkpoint: cp,
      },
    });

    expect(useAgentStore.getState().activeCheckpoint?.checkpointId).toBe('agent-cp-1');
    expect(useAgentStore.getState().runCheckpoints).toHaveLength(1);
    expect(useAgentStore.getState().runCheckpoints[0].changes[0].addedLines).toBe(2);

    store.upsertCheckpoint({
      ...cp,
      status: 'reverted',
      updatedAt: 3000,
      changes: [{ ...cp.changes[0], status: 'reverted', revertedAt: 3000 }],
    });

    expect(useAgentStore.getState().activeCheckpoint?.status).toBe('reverted');
    expect(useAgentStore.getState().runCheckpoints[0].status).toBe('reverted');
  });

  it('Test H - Sideband CheckpointUpdated events never block subsequent sequential AgentSession stream/state events', () => {
    const store = useAgentStore.getState();
    store.beginRun('ws-seq-1');

    store.processEvent({
      eventId: 'ev-1',
      agentId: 'agent-seq-1',
      workspaceId: 'ws-seq-1',
      sequence: 1,
      timestamp: 1000,
      type: AgentProtocol.AgentEventType.StateChanged,
      payload: {
        type: AgentProtocol.AgentEventType.StateChanged,
        agentId: 'agent-seq-1',
        state: AgentProtocol.AgentState.ExecutingTool,
      },
    });

    // Sideband CheckpointUpdated uses wall-clock/independent sequence; must NOT raise lastSequence
    store.processEvent({
      eventId: 'ev-cp-sideband',
      agentId: 'agent-seq-1',
      workspaceId: 'ws-seq-1',
      sequence: 1796720000000,
      timestamp: 1796720000000,
      type: AgentProtocol.AgentEventType.CheckpointUpdated,
      payload: {
        type: AgentProtocol.AgentEventType.CheckpointUpdated,
        agentId: 'agent-seq-1',
        checkpoint: {
          checkpointId: 'agent-seq-1',
          workspaceId: 'ws-seq-1',
          agentId: 'agent-seq-1',
          objective: 'Test ordering',
          createdAt: 1000,
          updatedAt: 2000,
          status: 'active',
          changes: [],
          commandCount: 0,
          commandsSucceeded: 0,
          commandsFailed: 0,
        },
      },
    });

    expect(useAgentStore.getState().lastSequence).toBe(1);

    // Subsequent AgentSession sequence=2 must NOT be dropped as stale
    store.processEvent({
      eventId: 'ev-2',
      agentId: 'agent-seq-1',
      workspaceId: 'ws-seq-1',
      sequence: 2,
      timestamp: 2001,
      type: AgentProtocol.AgentEventType.StateChanged,
      payload: {
        type: AgentProtocol.AgentEventType.StateChanged,
        agentId: 'agent-seq-1',
        state: AgentProtocol.AgentState.Completed,
      },
    });

    expect(useAgentStore.getState().lastSequence).toBe(2);
    expect(useAgentStore.getState().state).toBe(AgentProtocol.AgentState.Completed);
  });

  it('Test I - ToolApprovalRequested preserves risk/trust/scope metadata and ignores policy_auto for AwaitingApproval', () => {
    const store = useAgentStore.getState();
    store.beginRun('ws-trust-1');

    // policy_auto must NOT block UI in AwaitingApproval
    store.processEvent({
      eventId: 'ev-auto-1',
      agentId: 'agent-trust-1',
      workspaceId: 'ws-trust-1',
      sequence: 1,
      timestamp: 1000,
      type: AgentProtocol.AgentEventType.ToolApprovalRequested,
      payload: {
        type: AgentProtocol.AgentEventType.ToolApprovalRequested,
        agentId: 'agent-trust-1',
        approvalId: 'ap-auto',
        toolCallId: 'tc-auto',
        toolName: 'write_file',
        arguments: { path: 'a.ts' },
        approvalMode: 'policy_auto',
      },
    });
    expect(useAgentStore.getState().pendingApproval).toBeNull();

    // manual approval populates full metadata
    store.processEvent({
      eventId: 'ev-manual-2',
      agentId: 'agent-trust-1',
      workspaceId: 'ws-trust-1',
      sequence: 2,
      timestamp: 2000,
      type: AgentProtocol.AgentEventType.ToolApprovalRequested,
      payload: {
        type: AgentProtocol.AgentEventType.ToolApprovalRequested,
        agentId: 'agent-trust-1',
        approvalId: 'ap-2',
        toolCallId: 'tc-2',
        toolName: 'execute_command',
        arguments: { command: 'rm -rf dist' },
        approvalMode: 'manual',
        riskCategory: 'file_delete',
        riskLevel: 'critical',
        workspaceTrust: 'trusted',
        executionEnvironment: 'local_host_unsandboxed',
        allowedScopes: ['once', 'deny_once', 'deny_workspace'],
        reason: 'Destructive operation requires explicit confirmation.',
      },
    });

    const st = useAgentStore.getState();
    expect(st.state).toBe(AgentProtocol.AgentState.AwaitingApproval);
    expect(st.pendingApproval?.riskCategory).toBe('file_delete');
    expect(st.pendingApproval?.riskLevel).toBe('critical');
    expect(st.pendingApproval?.executionEnvironment).toBe('local_host_unsandboxed');
    expect(st.pendingApproval?.allowedScopes).toEqual(['once', 'deny_once', 'deny_workspace']);
  });

  it('Test J - Concurrent delegated specialist approvals queue cleanly without overwriting or dropping sibling requests', () => {
    const store = useAgentStore.getState();
    store.beginRun('ws-multi-1');

    // Establish parent agentId
    store.processEvent({
      eventId: 'ev-p-1',
      agentId: 'parent-orch-1',
      workspaceId: 'ws-multi-1',
      sequence: 1,
      timestamp: 1000,
      type: AgentProtocol.AgentEventType.StateChanged,
      payload: {
        type: AgentProtocol.AgentEventType.StateChanged,
        agentId: 'parent-orch-1',
        state: AgentProtocol.AgentState.ExecutingTool,
      },
    });

    // Two parallel children emit ToolApprovalRequested simultaneously
    store.processEvent({
      eventId: 'ev-c-1',
      agentId: 'parent-orch-1::task-1::aaa111',
      workspaceId: 'ws-multi-1',
      sequence: 1,
      timestamp: 1100,
      type: AgentProtocol.AgentEventType.ToolApprovalRequested,
      payload: {
        type: AgentProtocol.AgentEventType.ToolApprovalRequested,
        agentId: 'parent-orch-1::task-1::aaa111',
        approvalId: 'ap-child-1',
        toolCallId: 'tc-c1',
        toolName: 'execute_command',
        arguments: { command: 'npm test' },
        approvalMode: 'manual',
      },
    });
    store.processEvent({
      eventId: 'ev-c-2',
      agentId: 'parent-orch-1::task-2::bbb222',
      workspaceId: 'ws-multi-1',
      sequence: 1,
      timestamp: 1105,
      type: AgentProtocol.AgentEventType.ToolApprovalRequested,
      payload: {
        type: AgentProtocol.AgentEventType.ToolApprovalRequested,
        agentId: 'parent-orch-1::task-2::bbb222',
        approvalId: 'ap-child-2',
        toolCallId: 'tc-c2',
        toolName: 'write_file',
        arguments: { path: 'src/b.ts' },
        approvalMode: 'manual',
      },
    });

    const queued = useAgentStore.getState();
    expect(queued.pendingApprovals).toHaveLength(2);
    expect(queued.pendingApproval?.approvalId).toBe('ap-child-1');
    expect(queued.pendingApproval?.agentId).toBe('parent-orch-1::task-1::aaa111');
    expect(queued.pendingApproval?.subtaskId).toBe('task-1');

    // Resolving child 1 immediately surfaces child 2
    store.resolvePendingApproval('ap-child-1');
    const afterFirst = useAgentStore.getState();
    expect(afterFirst.pendingApprovals).toHaveLength(1);
    expect(afterFirst.pendingApproval?.approvalId).toBe('ap-child-2');
    expect(afterFirst.pendingApproval?.agentId).toBe('parent-orch-1::task-2::bbb222');
    expect(afterFirst.pendingApproval?.subtaskId).toBe('task-2');

    // Child 2 leaving AwaitingApproval clears its entry cleanly
    store.processEvent({
      eventId: 'ev-c-2-done',
      agentId: 'parent-orch-1::task-2::bbb222',
      workspaceId: 'ws-multi-1',
      sequence: 2,
      timestamp: 1200,
      type: AgentProtocol.AgentEventType.StateChanged,
      payload: {
        type: AgentProtocol.AgentEventType.StateChanged,
        agentId: 'parent-orch-1::task-2::bbb222',
        state: AgentProtocol.AgentState.ExecutingTool,
      },
    });
    expect(useAgentStore.getState().pendingApprovals).toHaveLength(0);
    expect(useAgentStore.getState().pendingApproval).toBeNull();
  });

  it('Test K - forkConversation clones messages independently, preserves parent lineage, supports worktree metadata and unarchive', () => {
    const store = useAgentStore.getState();
    store.createNewConversation('D:\\ws-orig');
    store.renameConversation('Original Analysis');
    store.addUserMessage('Explain the architecture');
    const parentId = useAgentStore.getState().activeConversationId;

    const forkedId = store.forkConversation(parentId, {
      worktreePath: 'D:\\ws-orig-fork-1',
      worktreeBranch: 'fork/exp-1',
    });
    expect(forkedId).toBeTruthy();
    expect(forkedId).not.toBe(parentId);

    const forkedState = useAgentStore.getState();
    expect(forkedState.activeConversationId).toBe(forkedId);
    expect(forkedState.forkedFromConversationId).toBe(parentId);
    expect(forkedState.forkedFromTitle).toBe('Original Analysis');
    expect(forkedState.worktreePath).toBe('D:\\ws-orig-fork-1');
    expect(forkedState.worktreeBranch).toBe('fork/exp-1');
    expect(forkedState.displayMessages).toHaveLength(1);
    expect(forkedState.displayMessages[0].content).toBe('Explain the architecture');

    // Adding a message in the fork must NOT mutate the parent conversation
    forkedState.addUserMessage('Fork-only follow-up');
    expect(useAgentStore.getState().displayMessages).toHaveLength(2);

    // Navigating back to parent restores original unmodified history
    useAgentStore.getState().selectConversation(parentId);
    const parentRestored = useAgentStore.getState();
    expect(parentRestored.activeConversationId).toBe(parentId);
    expect(parentRestored.displayMessages).toHaveLength(1);
    expect(parentRestored.forkedFromConversationId).toBeNull();

    // Archive and unarchive roundtrip
    useAgentStore.getState().archiveConversation(parentId);
    expect(useAgentStore.getState().conversations.find((c) => c.id === parentId)?.archived).toBe(true);
    useAgentStore.getState().unarchiveConversation(parentId);
    expect(useAgentStore.getState().conversations.find((c) => c.id === parentId)?.archived).toBe(false);
  });
});
