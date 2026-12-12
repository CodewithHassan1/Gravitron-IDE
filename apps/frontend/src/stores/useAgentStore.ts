import { create } from 'zustand';
import { AgentProtocol } from '@ag/protocol';

const STORAGE_KEY = 'ag_agent_conversations_v1';
const MAX_STORED_CONVERSATIONS = 30;

function generateId(): string {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface CompactedConversationSummary {
  createdAt: number;
  originalMessageCount: number;
  objective: string;
  decisions: string[];
  filesChanged: string[];
  outstandingTasks: string[];
  checkpointId?: string | null;
  forkedFromConversationId?: string | null;
  summaryText: string;
}

export interface SideQuestionEntry {
  id: string;
  question: string;
  answer: string;
  createdAt: number;
}

export interface QueuedMessageRecord {
  id: string;
  conversationId: string;
  content: string;
  status: 'queued' | 'sending' | 'sent' | 'failed';
  createdAt: number;
  error?: string;
}

export interface AgentConversationRecord {
  id: string;
  title: string;
  customTitle: string | null;
  pinned: boolean;
  archived: boolean;
  workspaceId: string | null;
  agentId: string | null;
  state: AgentProtocol.AgentState;
  statusReason: string | null;
  activeToolName: string | null;
  lastError: string | null;
  plan: AgentProtocol.AgentPlan | null;
  displayMessages: AgentProtocol.DisplayMessage[];
  specialistActivities: AgentProtocol.SpecialistDelegationPayload[];
  commandExecutions: Record<string, AgentProtocol.ActiveCommandExecutionSnapshot>;
  commandExecutionOrder: string[];
  lastSequence: number;
  forkedFromConversationId?: string | null;
  forkedFromTitle?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  compactedSummary?: CompactedConversationSummary | null;
  queuedMessages?: QueuedMessageRecord[];
  unread?: boolean;
  createdAt: number;
  updatedAt: number;
}

function computeConversationTitle(
  customTitle: string | null,
  messages: AgentProtocol.DisplayMessage[]
): string {
  if (customTitle && customTitle.trim()) return customTitle.trim();
  const firstUserMsg = messages.find((m) => m.role === 'user');
  if (!firstUserMsg || !firstUserMsg.content) return 'New Chat';
  const firstLine = firstUserMsg.content.trim().replace(/^#+\s*/, '').split('\n')[0].trim();
  return firstLine || 'New Chat';
}

function createEmptyConversation(
  workspaceId: string | null = null,
  id: string = generateId()
): AgentConversationRecord {
  const now = Date.now();
  return {
    id,
    title: 'New Chat',
    customTitle: null,
    pinned: false,
    archived: false,
    workspaceId,
    agentId: null,
    state: AgentProtocol.AgentState.Idle,
    statusReason: null,
    activeToolName: null,
    lastError: null,
    plan: null,
    displayMessages: [],
    specialistActivities: [],
    commandExecutions: {},
    commandExecutionOrder: [],
    lastSequence: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function persistConversations(conversations: AgentConversationRecord[]): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    // Only persist non-empty or named/pinned conversations (capped at MAX_STORED_CONVERSATIONS)
    const meaningful = conversations
      .filter(
        (c) =>
          c.displayMessages.length > 0 ||
          Boolean(c.customTitle) ||
          c.pinned ||
          c.archived ||
          Boolean(c.agentId)
      )
      .slice(0, MAX_STORED_CONVERSATIONS)
      .map((c) => ({
        ...c,
        // Never persist active spinning transient tool states across full app restarts
        commandExecutions: Object.fromEntries(
          Object.entries(c.commandExecutions || {}).map(([k, v]) => [
            k,
            v.status === 'running' ||
              v.status === 'warning' ||
              v.status === 'critical' ||
              v.status === 'terminating'
              ? { ...v, status: 'cancelled_by_user' as const }
              : v,
          ])
        ),
      }));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(meaningful));
  } catch {
    // Ignore localStorage quota or restricted environment errors
  }
}

function loadPersistedConversations(): AgentConversationRecord[] {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((c) => c && typeof c.id === 'string' && Array.isArray(c.displayMessages));
  } catch {
    return [];
  }
}

export type PendingApprovalEntry = NonNullable<
  AgentProtocol.AgentSnapshot['pendingApproval']
> & {
  agentId?: string;
  subtaskId?: string;
};

interface AgentStateStore {
  activeConversationId: string;
  conversations: AgentConversationRecord[];
  customTitle: string | null;
  isPinned: boolean;
  forkedFromConversationId: string | null;
  forkedFromTitle: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  compactedSummary: CompactedConversationSummary | null;
  sideQuestionEntries: SideQuestionEntry[];
  queuedMessages: QueuedMessageRecord[];
  agentId: string | null;
  workspaceId: string | null;
  state: AgentProtocol.AgentState;
  statusReason: string | null;
  activeToolName: string | null;
  lastError: string | null;
  plan: AgentProtocol.AgentPlan | null;
  displayMessages: AgentProtocol.DisplayMessage[];
  pendingApproval: PendingApprovalEntry | null;
  pendingApprovals: PendingApprovalEntry[];
  specialistActivities: AgentProtocol.SpecialistDelegationPayload[];
  orchestrationRun: AgentProtocol.OrchestrationRunState | null;
  routingDecisions: AgentProtocol.RoutingDecision[];
  interAgentMessages: AgentProtocol.InterAgentMessage[];
  activeCheckpoint: AgentProtocol.AgentRunCheckpoint | null;
  runCheckpoints: AgentProtocol.AgentRunCheckpoint[];
  workspacePolicy: AgentProtocol.WorkspaceTrustPolicyRecord | null;
  stopReason: AgentProtocol.AgentStopReason | null;
  resumable: boolean;
  iterationCount: number;
  maxIterations: number;
  continuationCount: number;
  maxContinuations: number;
  retryingInfo: { attempt: number; maxAttempts: number; delayMs: number; category: string } | null;
  commandExecutions: Record<string, AgentProtocol.ActiveCommandExecutionSnapshot>;
  commandExecutionOrder: string[];
  lastSequence: number;

  beginRun: (workspaceId: string) => void;
  setError: (error: string | null) => void;
  setRunCheckpoints: (checkpoints: AgentProtocol.AgentRunCheckpoint[]) => void;
  upsertCheckpoint: (checkpoint: AgentProtocol.AgentRunCheckpoint) => void;
  setWorkspacePolicy: (policy: AgentProtocol.WorkspaceTrustPolicyRecord | null) => void;
  resolvePendingApproval: (approvalId: string) => void;
  applySnapshot: (snapshot: AgentProtocol.AgentSnapshot) => void;
  processEvent: (event: AgentProtocol.AgentEventEnvelope) => void;
  addUserMessage: (content: string) => void;
  addToolResultMessage: (toolCallId: string, content: string) => void;
  createNewConversation: (workspaceId?: string | null) => void;
  selectConversation: (conversationId: string) => void;
  renameConversation: (title: string, conversationId?: string) => void;
  togglePinConversation: (conversationId?: string) => void;
  archiveConversation: (conversationId?: string) => void;
  unarchiveConversation: (conversationId: string) => void;
  forkConversation: (
    sourceId?: string,
    options?: {
      workspaceId?: string | null;
      worktreePath?: string | null;
      worktreeBranch?: string | null;
    }
  ) => string | null;
  compactConversation: (conversationId?: string) => CompactedConversationSummary | null;
  recordSideQuestion: (question: string, answer: string) => void;
  clearSideQuestions: () => void;
  enqueueMessage: (content: string, conversationId?: string) => QueuedMessageRecord | null;
  editQueuedMessage: (messageId: string, nextContent: string) => void;
  removeQueuedMessage: (messageId: string) => void;
  moveQueuedMessage: (messageId: string, direction: 'up' | 'down') => void;
  clearMessageQueue: (conversationId?: string) => void;
  claimNextQueuedMessage: (conversationId?: string, combineAll?: boolean) => QueuedMessageRecord | null;
  markQueuedMessageStatus: (
    messageId: string,
    status: 'queued' | 'sending' | 'sent' | 'failed',
    error?: string
  ) => void;
  deleteConversation: (conversationId: string) => void;
  hydrateConversations: () => void;
  clear: () => void;
}

function syncActiveRecord(
  current: AgentStateStore,
  nextFields: Partial<AgentStateStore>
): AgentConversationRecord[] {
  const merged = { ...current, ...nextFields };
  const activeId = merged.activeConversationId;
  const now = Date.now();
  const title = computeConversationTitle(merged.customTitle, merged.displayMessages);

  const updatedRecord: AgentConversationRecord = {
    id: activeId,
    title,
    customTitle: merged.customTitle,
    pinned: merged.isPinned,
    archived: false,
    workspaceId: merged.workspaceId,
    agentId: merged.agentId,
    state: merged.state,
    statusReason: merged.statusReason,
    activeToolName: merged.activeToolName,
    lastError: merged.lastError,
    plan: merged.plan,
    displayMessages: merged.displayMessages,
    specialistActivities: merged.specialistActivities,
    commandExecutions: merged.commandExecutions,
    commandExecutionOrder: merged.commandExecutionOrder,
    lastSequence: merged.lastSequence,
    forkedFromConversationId: merged.forkedFromConversationId ?? null,
    forkedFromTitle: merged.forkedFromTitle ?? null,
    worktreePath: merged.worktreePath ?? null,
    worktreeBranch: merged.worktreeBranch ?? null,
    compactedSummary: merged.compactedSummary ?? null,
    queuedMessages: merged.queuedMessages ?? [],
    unread: false,
    createdAt: current.conversations.find((c) => c.id === activeId)?.createdAt ?? now,
    updatedAt: now,
  };

  const existingIdx = current.conversations.findIndex((c) => c.id === activeId);
  let nextConversations: AgentConversationRecord[];
  if (existingIdx >= 0) {
    nextConversations = [...current.conversations];
    nextConversations[existingIdx] = {
      ...nextConversations[existingIdx],
      ...updatedRecord,
      archived: nextConversations[existingIdx].archived,
    };
  } else {
    nextConversations = [updatedRecord, ...current.conversations];
  }

  persistConversations(nextConversations);
  return nextConversations;
}

function applyEventToSnapshotState(
  target: {
    agentId: string | null;
    workspaceId: string | null;
    state: AgentProtocol.AgentState;
    statusReason: string | null;
    activeToolName: string | null;
    lastError: string | null;
    plan: AgentProtocol.AgentPlan | null;
    displayMessages: AgentProtocol.DisplayMessage[];
    pendingApproval?: AgentProtocol.AgentSnapshot['pendingApproval'] | null;
    specialistActivities: AgentProtocol.SpecialistDelegationPayload[];
    orchestrationRun?: AgentProtocol.OrchestrationRunState | null;
    routingDecisions?: AgentProtocol.RoutingDecision[];
    interAgentMessages?: AgentProtocol.InterAgentMessage[];
    activeCheckpoint?: AgentProtocol.AgentRunCheckpoint | null;
    runCheckpoints?: AgentProtocol.AgentRunCheckpoint[];
    commandExecutions: Record<string, AgentProtocol.ActiveCommandExecutionSnapshot>;
    commandExecutionOrder: string[];
    lastSequence: number;
  },
  event: AgentProtocol.AgentEventEnvelope
): Partial<typeof target> | null {
  if (event.sequence <= target.lastSequence) {
    return null;
  }

  const updates: Partial<typeof target> = {
    lastSequence: event.sequence,
    agentId: event.agentId,
    workspaceId: event.workspaceId,
  };

  switch (event.type) {
    case AgentProtocol.AgentEventType.StateChanged: {
      const payload = event.payload as AgentProtocol.StateChangedEvent;
      if (payload.state) {
        updates.state = payload.state;
      }
      updates.statusReason = payload.reason || null;
      if (payload.stopReason !== undefined) {
        (updates as any).stopReason = payload.stopReason;
      }
      if (payload.resumable !== undefined) {
        (updates as any).resumable = payload.resumable;
      }
      if (payload.iterationCount !== undefined) {
        (updates as any).iterationCount = payload.iterationCount;
      }
      if (payload.maxIterations !== undefined) {
        (updates as any).maxIterations = payload.maxIterations;
      }
      if (payload.continuationCount !== undefined) {
        (updates as any).continuationCount = payload.continuationCount;
      }
      if (payload.maxContinuations !== undefined) {
        (updates as any).maxContinuations = payload.maxContinuations;
      }
      (updates as any).retryingInfo = payload.retrying || null;

      if (payload.state === AgentProtocol.AgentState.Failed) {
        updates.lastError = payload.reason || 'Agent execution failed.';
      } else if (
        payload.state === AgentProtocol.AgentState.Planning ||
        payload.state === AgentProtocol.AgentState.CallingProvider
      ) {
        updates.lastError = null;
      }

      if (payload.state !== AgentProtocol.AgentState.AwaitingApproval) {
        updates.pendingApproval = null;
      }
      if (payload.state === AgentProtocol.AgentState.Completed) {
        const analyzed = target.displayMessages.filter(
          (message) => message.role === 'tool' && message.content.startsWith('Analyzed ')
        );
        if (analyzed.length > 0) {
          const section = `\n\nFiles analyzed:\n${analyzed.map((message) => `- ${message.content.slice('Analyzed '.length)}`).join('\n')}`;
          const messages = [...target.displayMessages];
          const lastAssistantIndex = messages.map((message) => message.role).lastIndexOf('assistant');
          if (lastAssistantIndex >= 0 && !messages[lastAssistantIndex].content.includes('Files analyzed:')) {
            messages[lastAssistantIndex] = { ...messages[lastAssistantIndex], content: messages[lastAssistantIndex].content + section };
          } else if (lastAssistantIndex < 0) {
            messages.push({ id: generateId(), role: 'assistant', content: section.trim(), timestamp: event.timestamp, toolCalls: [] });
          }
          updates.displayMessages = messages;
        }
      }
      if (
        payload.state !== AgentProtocol.AgentState.ExecutingTool &&
        payload.state !== AgentProtocol.AgentState.ToolCallPending
      ) {
        updates.activeToolName = null;
      }
      break;
    }

    case AgentProtocol.AgentEventType.PlanUpdated: {
      const payload = event.payload as AgentProtocol.PlanUpdatedEvent;
      if (payload?.plan) {
        updates.plan = payload.plan;
      }
      break;
    }

    case AgentProtocol.AgentEventType.CommandExecutionUpdated: {
      const payload = event.payload as AgentProtocol.CommandExecutionUpdatedEvent;
      const exec = payload?.execution;
      if (exec?.commandId) {
        const isNew = !target.commandExecutions[exec.commandId];
        updates.commandExecutions = {
          ...target.commandExecutions,
          [exec.commandId]: exec,
        };
        if (isNew) {
          updates.commandExecutionOrder = [...target.commandExecutionOrder, exec.commandId];
        }
      }
      break;
    }

    case AgentProtocol.AgentEventType.FileAnalyzed: {
      const payload = event.payload as AgentProtocol.FileAnalyzedEvent;
      if (payload.relativePath && payload.lineStart > 0 && payload.lineEnd >= payload.lineStart) {
        const content = `Analyzed ${payload.relativePath} — L${payload.lineStart}–L${payload.lineEnd}`;
        const messages = [...target.displayMessages];
        if (!messages.some((message) => message.role === 'tool' && message.content === content)) {
          messages.push({ id: generateId(), role: 'tool', content, timestamp: event.timestamp, toolCallId: event.eventId });
        }
        updates.displayMessages = messages;
      }
      break;
    }

    case AgentProtocol.AgentEventType.ToolApprovalRequested: {
      const payload = event.payload as AgentProtocol.ToolApprovalRequestedEvent;
      if (payload.approvalMode === 'policy_auto') {
        updates.activeToolName = payload.toolName;
        break;
      }
      updates.pendingApproval = {
        approvalId: payload.approvalId,
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        arguments: payload.arguments,
        riskCategory: payload.riskCategory,
        riskLevel: payload.riskLevel,
        workspaceTrust: payload.workspaceTrust,
        executionEnvironment: payload.executionEnvironment,
        reason: payload.reason,
        allowedScopes: payload.allowedScopes,
        resourceSummary: payload.resourceSummary,
        agentId: event.agentId,
        subtaskId: event.agentId.includes('::') ? event.agentId.split('::')[1] : undefined,
      } as PendingApprovalEntry;
      updates.activeToolName = payload.toolName;
      updates.state = AgentProtocol.AgentState.AwaitingApproval;
      updates.statusReason = `Waiting for approval to run ${payload.toolName}`;
      break;
    }

    case AgentProtocol.AgentEventType.StreamEvent: {
      const payload = event.payload as AgentProtocol.StreamEventPayload;
      const messages = [...target.displayMessages];
      const streamEvent = payload.event;

      if (streamEvent.type === 'text-delta') {
        const prevLast = messages[messages.length - 1];
        if (!prevLast || prevLast.role !== 'assistant' || (prevLast.toolCalls?.length || 0) > 0) {
          messages.push({
            id: generateId(),
            role: 'assistant',
            content: streamEvent.content || '',
            timestamp: Date.now(),
            toolCalls: [],
          });
        } else {
          messages[messages.length - 1] = {
            ...prevLast,
            content: prevLast.content + (streamEvent.content || ''),
          };
        }
      } else if (streamEvent.type === 'tool-call-complete') {
        const prevLast = messages[messages.length - 1];
        const toolCall =
          streamEvent.toolCall && streamEvent.toolCall.id && streamEvent.toolCall.name
            ? {
              id: streamEvent.toolCall.id,
              name: streamEvent.toolCall.name,
              arguments: streamEvent.toolCall.arguments || {},
            }
            : null;

        if (toolCall && toolCall.name !== 'update_plan') {
          updates.activeToolName = toolCall.name;
        }

        if (!prevLast || prevLast.role !== 'assistant' || (prevLast.content && prevLast.toolCalls?.length)) {
          messages.push({
            id: generateId(),
            role: 'assistant',
            content: '',
            timestamp: Date.now(),
            toolCalls: toolCall ? [toolCall] : [],
          });
        } else {
          messages[messages.length - 1] = {
            ...prevLast,
            toolCalls: toolCall
              ? [...(prevLast.toolCalls || []), toolCall]
              : prevLast.toolCalls || [],
          };
        }
      }

      updates.displayMessages = messages;
      break;
    }

    case AgentProtocol.AgentEventType.SpecialistDelegation: {
      const payload = event.payload as AgentProtocol.SpecialistDelegationPayload;
      const currentActivities = [...(target.specialistActivities || [])];
      const existingIdx = currentActivities.findIndex(
        (a) => a.specialistName === payload.specialistName && a.status === 'running'
      );
      if (existingIdx >= 0 && (payload.status === 'completed' || payload.status === 'failed')) {
        currentActivities[existingIdx] = { ...payload, timestamp: currentActivities[existingIdx].timestamp || Date.now() };
      } else {
        currentActivities.push({ ...payload, timestamp: Date.now() });
      }
      updates.specialistActivities = currentActivities;
      break;
    }

    case AgentProtocol.AgentEventType.OrchestrationUpdated: {
      const payload = event.payload as AgentProtocol.OrchestrationUpdatedEvent;
      if (payload?.run) {
        updates.orchestrationRun = payload.run;
        if (payload.run.phase === 'completed') {
          updates.state = AgentProtocol.AgentState.Completed;
          updates.statusReason = 'Multi-agent orchestration completed';
        } else if (payload.run.phase === 'partially_completed') {
          updates.state = AgentProtocol.AgentState.Failed;
          updates.statusReason = payload.run.error || 'Multi-agent orchestration partially completed';
          updates.lastError = payload.run.error || 'Some specialist subtasks failed';
        } else if (payload.run.phase === 'failed') {
          updates.state = AgentProtocol.AgentState.Failed;
          updates.lastError = payload.run.error || 'Orchestration failed';
        } else if (payload.run.phase === 'cancelled') {
          updates.state = AgentProtocol.AgentState.Cancelled;
        } else if (payload.run.phase === 'paused') {
          updates.state = AgentProtocol.AgentState.Idle;
          updates.statusReason = 'Orchestration paused (resumable)';
        } else {
          updates.state = AgentProtocol.AgentState.ExecutingTool;
          updates.statusReason = `Orchestrator: ${payload.run.phase}`;
        }
      }
      break;
    }

    case AgentProtocol.AgentEventType.RoutingDecisionMade: {
      const payload = event.payload as AgentProtocol.RoutingDecisionMadeEvent;
      if (payload?.decision) {
        updates.routingDecisions = [...(target.routingDecisions || []), payload.decision];
      }
      break;
    }

    case AgentProtocol.AgentEventType.InterAgentMessageSent: {
      const payload = event.payload as AgentProtocol.InterAgentMessageSentEvent;
      if (payload?.message) {
        updates.interAgentMessages = [...(target.interAgentMessages || []), payload.message];
      }
      break;
    }

    case AgentProtocol.AgentEventType.CheckpointUpdated: {
      const payload = event.payload as AgentProtocol.CheckpointUpdatedEvent;
      if (payload?.checkpoint) {
        updates.activeCheckpoint = payload.checkpoint;
        const existingList = target.runCheckpoints || [];
        const idx = existingList.findIndex((c) => c.checkpointId === payload.checkpoint.checkpointId);
        if (idx >= 0) {
          const nextList = [...existingList];
          nextList[idx] = payload.checkpoint;
          updates.runCheckpoints = nextList;
        } else {
          updates.runCheckpoints = [payload.checkpoint, ...existingList];
        }
      }
      // Do not advance AgentSession sequence watermark from sideband checkpoint events
      delete updates.lastSequence;
      break;
    }
  }

  return updates;
}

const initialConvId = generateId();

export const useAgentStore = create<AgentStateStore>((set, get) => ({
  activeConversationId: initialConvId,
  conversations: [],
  customTitle: null,
  isPinned: false,
  forkedFromConversationId: null,
  forkedFromTitle: null,
  worktreePath: null,
  worktreeBranch: null,
  compactedSummary: null,
  sideQuestionEntries: [],
  queuedMessages: [],
  agentId: null,
  workspaceId: null,
  state: AgentProtocol.AgentState.Idle,
  statusReason: null,
  activeToolName: null,
  lastError: null,
  plan: null,
  displayMessages: [],
  pendingApproval: null,
  pendingApprovals: [],
  specialistActivities: [],
  orchestrationRun: null,
  routingDecisions: [],
  interAgentMessages: [],
  activeCheckpoint: null,
  runCheckpoints: [],
  workspacePolicy: null,
  stopReason: null,
  resumable: false,
  iterationCount: 0,
  maxIterations: 25,
  continuationCount: 0,
  maxContinuations: 3,
  retryingInfo: null,
  commandExecutions: {},
  commandExecutionOrder: [],
  lastSequence: 0,

  hydrateConversations: () => {
    const persisted = loadPersistedConversations().map((c) => ({
      ...c,
      // Reset any in-flight 'sending' items from an interrupted session back to 'queued'
      queuedMessages: Array.isArray(c.queuedMessages)
        ? c.queuedMessages.map((q) =>
            q.status === 'sending' ? { ...q, status: 'queued' as const } : q
          )
        : [],
    }));
    if (persisted.length === 0) return;
    set((current) => {
      const existingIds = new Set(current.conversations.map((c) => c.id));
      const merged = [
        ...current.conversations,
        ...persisted.filter((c) => !existingIds.has(c.id)),
      ];
      const isFreshBlank =
        current.displayMessages.length === 0 &&
        current.queuedMessages.length === 0 &&
        current.state === AgentProtocol.AgentState.Idle;
      const pendingConv = isFreshBlank
        ? persisted.find((c) =>
            (c.queuedMessages || []).some((q) => q.status === 'queued' || q.status === 'failed')
          )
        : undefined;
      if (pendingConv) {
        return {
          conversations: merged,
          activeConversationId: pendingConv.id,
          workspaceId: pendingConv.workspaceId || current.workspaceId,
          customTitle: pendingConv.customTitle || null,
          displayMessages: pendingConv.displayMessages || [],
          queuedMessages: pendingConv.queuedMessages || [],
        };
      }
      return { conversations: merged };
    });
  },

  beginRun: (workspaceId: string) => {
    const current = get();
    const nextFields: Partial<AgentStateStore> = {
      agentId: null,
      workspaceId,
      state: AgentProtocol.AgentState.Planning,
      statusReason: 'Starting agent session...',
      activeToolName: null,
      lastError: null,
      pendingApproval: null,
      pendingApprovals: [],
      specialistActivities: [],
      activeCheckpoint: null,
      stopReason: null,
      resumable: false,
      iterationCount: 0,
      retryingInfo: null,
      commandExecutions: {},
      commandExecutionOrder: [],
      lastSequence: 0,
    };
    const conversations = syncActiveRecord(current, nextFields);
    set({ ...nextFields, conversations });
  },

  setError: (error: string | null) => {
    set((current) => {
      const nextFields: Partial<AgentStateStore> = {
        lastError: error,
        state: error ? AgentProtocol.AgentState.Failed : current.state,
        statusReason: error || current.statusReason,
      };
      const conversations = syncActiveRecord(current, nextFields);
      return { ...nextFields, conversations };
    });
  },

  setRunCheckpoints: (checkpoints: AgentProtocol.AgentRunCheckpoint[]) => {
    set({ runCheckpoints: checkpoints });
  },

  setWorkspacePolicy: (policy: AgentProtocol.WorkspaceTrustPolicyRecord | null) => {
    set({ workspacePolicy: policy });
  },

  resolvePendingApproval: (approvalId: string) => {
    set((current) => {
      const nextQueue = current.pendingApprovals.filter((a) => a.approvalId !== approvalId);
      const nextHead = nextQueue[0] ?? null;
      return {
        pendingApprovals: nextQueue,
        pendingApproval: nextHead,
      };
    });
  },

  upsertCheckpoint: (checkpoint: AgentProtocol.AgentRunCheckpoint) => {
    set((current) => {
      const idx = current.runCheckpoints.findIndex(
        (c) => c.checkpointId === checkpoint.checkpointId
      );
      const nextList =
        idx >= 0
          ? current.runCheckpoints.map((c, i) => (i === idx ? checkpoint : c))
          : [checkpoint, ...current.runCheckpoints];
      const shouldUpdateActive =
        current.activeCheckpoint?.checkpointId === checkpoint.checkpointId ||
        current.agentId === checkpoint.agentId;
      return {
        runCheckpoints: nextList,
        ...(shouldUpdateActive ? { activeCheckpoint: checkpoint } : {}),
      };
    });
  },

  applySnapshot: (snapshot) => {
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.state || !snapshot.agentId) {
      return;
    }

    const current = get();
    const incomingMessages = Array.isArray(snapshot.displayMessages)
      ? snapshot.displayMessages
      : [];

    const nextMessages =
      incomingMessages.length >= current.displayMessages.length
        ? incomingMessages
        : current.displayMessages;

    const nextExecutions: Record<string, AgentProtocol.ActiveCommandExecutionSnapshot> = {
      ...current.commandExecutions,
    };
    const nextOrder = [...current.commandExecutionOrder];
    if (Array.isArray(snapshot.activeCommandExecutions)) {
      for (const exec of snapshot.activeCommandExecutions) {
        if (!nextExecutions[exec.commandId]) {
          nextOrder.push(exec.commandId);
        }
        nextExecutions[exec.commandId] = exec;
      }
    }

    const nextFields: Partial<AgentStateStore> = {
      agentId: snapshot.agentId,
      workspaceId: snapshot.workspaceId || current.workspaceId,
      state: snapshot.state,
      displayMessages: nextMessages,
      pendingApproval: snapshot.pendingApproval || null,
      plan: snapshot.plan ?? current.plan,
      commandExecutions: nextExecutions,
      commandExecutionOrder: nextOrder,
      lastSequence:
        typeof snapshot.sequence === 'number'
          ? Math.max(current.lastSequence, snapshot.sequence)
          : current.lastSequence,
    };
    const conversations = syncActiveRecord(current, nextFields);
    set({ ...nextFields, conversations });
  },

  addUserMessage: (content: string) => {
    const current = get();
    const messages = [
      ...current.displayMessages,
      {
        id: generateId(),
        role: 'user' as const,
        content,
        timestamp: Date.now(),
      },
    ];
    const nextFields: Partial<AgentStateStore> = { displayMessages: messages };
    const conversations = syncActiveRecord(current, nextFields);
    set({ ...nextFields, conversations });
  },

  addToolResultMessage: (toolCallId: string, content: string) => {
    const current = get();
    const messages = [
      ...current.displayMessages,
      {
        id: generateId(),
        role: 'tool' as const,
        content,
        timestamp: Date.now(),
        toolCallId,
      },
    ];
    const nextFields: Partial<AgentStateStore> = { displayMessages: messages };
    const conversations = syncActiveRecord(current, nextFields);
    set({ ...nextFields, conversations });
  },

  processEvent: (event) => {
    const currentState = get();

    // Sideband checkpoint updates must never be blocked by or advance AgentSession sequence numbers
    if (event.type === AgentProtocol.AgentEventType.CheckpointUpdated) {
      const payload = event.payload as AgentProtocol.CheckpointUpdatedEvent;
      const cp = payload?.checkpoint;
      if (!cp) return;
      const idx = currentState.runCheckpoints.findIndex((c) => c.checkpointId === cp.checkpointId);
      const existing = idx >= 0 ? currentState.runCheckpoints[idx] : undefined;
      if (existing && cp.updatedAt < existing.updatedAt) {
        return;
      }
      const nextList =
        idx >= 0
          ? currentState.runCheckpoints.map((c, i) => (i === idx ? cp : c))
          : [cp, ...currentState.runCheckpoints];
      const matchesActive =
        !currentState.agentId ||
        currentState.agentId === cp.agentId ||
        currentState.agentId === event.agentId ||
        currentState.orchestrationRun?.runId === cp.checkpointId;
      set({
        runCheckpoints: nextList,
        ...(matchesActive ? { activeCheckpoint: cp } : {}),
      });
      return;
    }

    // Handle delegated child specialist approval events without dropping or overwriting siblings
    const isDelegatedChild = Boolean(
      currentState.agentId &&
        event.agentId &&
        event.agentId.startsWith(`${currentState.agentId}::`)
    );
    if (isDelegatedChild) {
      if (event.type === AgentProtocol.AgentEventType.ToolApprovalRequested) {
        const payload = event.payload as AgentProtocol.ToolApprovalRequestedEvent;
        if (payload.approvalMode !== 'policy_auto') {
          const entry: PendingApprovalEntry = {
            approvalId: payload.approvalId,
            toolCallId: payload.toolCallId,
            toolName: payload.toolName,
            arguments: payload.arguments,
            riskCategory: payload.riskCategory,
            riskLevel: payload.riskLevel,
            workspaceTrust: payload.workspaceTrust,
            executionEnvironment: payload.executionEnvironment,
            reason: payload.reason,
            allowedScopes: payload.allowedScopes,
            resourceSummary: payload.resourceSummary,
            agentId: event.agentId,
            subtaskId: event.agentId.split('::')[1],
          };
          const exists = currentState.pendingApprovals.some(
            (a) => a.approvalId === entry.approvalId
          );
          const nextQueue = exists
            ? currentState.pendingApprovals
            : [...currentState.pendingApprovals, entry];
          set({
            pendingApprovals: nextQueue,
            pendingApproval: nextQueue[0] ?? null,
          });
        }
      } else if (event.type === AgentProtocol.AgentEventType.StateChanged) {
        const payload = event.payload as AgentProtocol.StateChangedEvent;
        if (payload.state !== AgentProtocol.AgentState.AwaitingApproval) {
          const nextQueue = currentState.pendingApprovals.filter(
            (a) => a.agentId !== event.agentId
          );
          if (nextQueue.length !== currentState.pendingApprovals.length) {
            set({
              pendingApprovals: nextQueue,
              pendingApproval: nextQueue[0] ?? null,
            });
          }
        }
      }
      return;
    }

    // If this event belongs to a DIFFERENT conversation's agentId, either ignore
    // it (Test E isolation) or update that background conversation record cleanly.
    if (currentState.agentId && currentState.agentId !== event.agentId) {
      const bgIdx = currentState.conversations.findIndex((c) => c.agentId === event.agentId);
      if (bgIdx >= 0) {
        const bgConv = currentState.conversations[bgIdx];
        const bgUpdates = applyEventToSnapshotState(bgConv, event);
        if (bgUpdates) {
          const nextConvs = [...currentState.conversations];
          nextConvs[bgIdx] = {
            ...bgConv,
            ...bgUpdates,
            updatedAt: Date.now(),
          };
          persistConversations(nextConvs);
          set({ conversations: nextConvs });
        }
      }
      return;
    }

    if (event.sequence <= currentState.lastSequence) {
      console.warn(
        `[AgentStore] Dropping stale event seq=${event.sequence} (lastSeq=${currentState.lastSequence})`
      );
      return;
    }

    const updates = applyEventToSnapshotState(currentState, event);
    if (!updates) return;

    // Keep pendingApprovals queue synchronized with parent approval events
    let nextPendingApprovals = currentState.pendingApprovals;
    if (event.type === AgentProtocol.AgentEventType.ToolApprovalRequested && updates.pendingApproval) {
      const entry = updates.pendingApproval as PendingApprovalEntry;
      if (!nextPendingApprovals.some((a) => a.approvalId === entry.approvalId)) {
        nextPendingApprovals = [...nextPendingApprovals, entry];
      }
      updates.pendingApproval = nextPendingApprovals[0] ?? null;
    } else if (
      event.type === AgentProtocol.AgentEventType.StateChanged &&
      updates.pendingApproval === null
    ) {
      nextPendingApprovals = nextPendingApprovals.filter((a) => a.agentId !== event.agentId);
      updates.pendingApproval = nextPendingApprovals[0] ?? null;
    }

    const conversations = syncActiveRecord(currentState, updates);
    set({ ...updates, pendingApprovals: nextPendingApprovals, conversations });
  },

  createNewConversation: (workspaceId = null) => {
    const current = get();
    const persistedConvs =
      current.displayMessages.length > 0 || current.customTitle || current.isPinned
        ? syncActiveRecord(current, {})
        : current.conversations;

    const newId = generateId();
    const empty = createEmptyConversation(workspaceId ?? current.workspaceId, newId);
    set({
      activeConversationId: empty.id,
      conversations: [empty, ...persistedConvs.filter((c) => c.id !== empty.id)],
      customTitle: null,
      isPinned: false,
      forkedFromConversationId: null,
      forkedFromTitle: null,
      worktreePath: null,
      worktreeBranch: null,
      agentId: null,
      workspaceId: workspaceId ?? current.workspaceId,
      state: AgentProtocol.AgentState.Idle,
      statusReason: null,
      activeToolName: null,
      lastError: null,
      plan: null,
      displayMessages: [],
      pendingApproval: null,
      pendingApprovals: [],
      specialistActivities: [],
      activeCheckpoint: null,
      stopReason: null,
      resumable: false,
      iterationCount: 0,
      retryingInfo: null,
      commandExecutions: {},
      commandExecutionOrder: [],
      lastSequence: 0,
    });
  },

  selectConversation: (conversationId: string) => {
    const current = get();
    if (conversationId === current.activeConversationId) return;

    const savedConvs =
      current.displayMessages.length > 0 || current.customTitle || current.isPinned || current.agentId
        ? syncActiveRecord(current, {})
        : current.conversations;

    const target = savedConvs.find((c) => c.id === conversationId);
    if (!target) return;

    const matchingCp = target.agentId
      ? current.runCheckpoints.find(
          (c) => c.agentId === target.agentId || c.checkpointId === target.agentId
        ) || null
      : null;

    const clearedConvs = savedConvs.map((c) =>
      c.id === target.id && c.unread ? { ...c, unread: false } : c
    );
    if (target.unread) {
      persistConversations(clearedConvs);
    }

    set({
      activeConversationId: target.id,
      conversations: clearedConvs,
      customTitle: target.customTitle,
      isPinned: target.pinned,
      forkedFromConversationId: target.forkedFromConversationId ?? null,
      forkedFromTitle: target.forkedFromTitle ?? null,
      worktreePath: target.worktreePath ?? null,
      worktreeBranch: target.worktreeBranch ?? null,
      compactedSummary: target.compactedSummary ?? null,
      sideQuestionEntries: [],
      queuedMessages: Array.isArray(target.queuedMessages) ? target.queuedMessages : [],
      agentId: target.agentId,
      workspaceId: target.workspaceId,
      state: target.state,
      statusReason: target.statusReason,
      activeToolName: target.activeToolName,
      lastError: target.lastError,
      plan: target.plan,
      displayMessages: target.displayMessages,
      pendingApproval: null,
      specialistActivities: target.specialistActivities,
      activeCheckpoint: matchingCp,
      commandExecutions: target.commandExecutions,
      commandExecutionOrder: target.commandExecutionOrder,
      lastSequence: target.lastSequence,
    });
  },

  renameConversation: (title: string, conversationId?: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    const current = get();
    const targetId = conversationId || current.activeConversationId;
    if (targetId === current.activeConversationId) {
      const nextFields: Partial<AgentStateStore> = { customTitle: trimmed };
      const conversations = syncActiveRecord(current, nextFields);
      set({ ...nextFields, conversations });
    } else {
      const nextConvs = current.conversations.map((c) =>
        c.id === targetId ? { ...c, customTitle: trimmed, title: trimmed, updatedAt: Date.now() } : c
      );
      persistConversations(nextConvs);
      set({ conversations: nextConvs });
    }
  },

  togglePinConversation: (conversationId?: string) => {
    const current = get();
    const targetId = conversationId || current.activeConversationId;
    if (targetId === current.activeConversationId) {
      const nextFields: Partial<AgentStateStore> = { isPinned: !current.isPinned };
      const conversations = syncActiveRecord(current, nextFields);
      set({ ...nextFields, conversations });
    } else {
      const nextConvs = current.conversations.map((c) =>
        c.id === targetId ? { ...c, pinned: !c.pinned, updatedAt: Date.now() } : c
      );
      persistConversations(nextConvs);
      set({ conversations: nextConvs });
    }
  },

  archiveConversation: (conversationId?: string) => {
    const current = get();
    const targetId = conversationId || current.activeConversationId;
    let nextConvs =
      targetId === current.activeConversationId
        ? syncActiveRecord(current, {})
        : [...current.conversations];

    nextConvs = nextConvs.map((c) =>
      c.id === targetId ? { ...c, archived: true, updatedAt: Date.now() } : c
    );
    persistConversations(nextConvs);

    if (targetId === current.activeConversationId) {
      const newId = generateId();
      const empty = createEmptyConversation(current.workspaceId, newId);
      set({
        activeConversationId: empty.id,
        conversations: [empty, ...nextConvs],
        customTitle: null,
        isPinned: false,
        agentId: null,
        state: AgentProtocol.AgentState.Idle,
        statusReason: null,
        activeToolName: null,
        lastError: null,
        plan: null,
        displayMessages: [],
        pendingApproval: null,
        specialistActivities: [],
        commandExecutions: {},
        commandExecutionOrder: [],
        lastSequence: 0,
      });
    } else {
      set({ conversations: nextConvs });
    }
  },

  unarchiveConversation: (conversationId: string) => {
    const current = get();
    const nextConvs = current.conversations.map((c) =>
      c.id === conversationId ? { ...c, archived: false, updatedAt: Date.now() } : c
    );
    persistConversations(nextConvs);
    set({ conversations: nextConvs });
  },

  forkConversation: (
    sourceId?: string,
    options?: {
      workspaceId?: string | null;
      worktreePath?: string | null;
      worktreeBranch?: string | null;
    }
  ) => {
    const current = get();
    const savedConvs =
      current.displayMessages.length > 0 ||
      current.customTitle ||
      current.isPinned ||
      current.agentId
        ? syncActiveRecord(current, {})
        : current.conversations;

    const targetId = sourceId || current.activeConversationId;
    const source = savedConvs.find((c) => c.id === targetId);
    if (!source) return null;

    const now = Date.now();
    const newId = generateId();
    const clonedMessages: AgentProtocol.DisplayMessage[] = source.displayMessages.map((m) => ({
      ...m,
      id: generateId(),
    }));
    const clonedPlan: AgentProtocol.AgentPlan | null = source.plan
      ? {
          ...source.plan,
          steps: source.plan.steps.map((s) => ({ ...s })),
        }
      : null;

    const baseTitle = source.customTitle || source.title || 'Conversation';
    const forkTitle = options?.worktreeBranch
      ? `${baseTitle} (${options.worktreeBranch})`
      : `${baseTitle} (Fork)`;
    const effectiveWorkspace = options?.worktreePath ?? options?.workspaceId ?? source.workspaceId;

    const forkedRecord: AgentConversationRecord = {
      id: newId,
      title: forkTitle,
      customTitle: forkTitle,
      pinned: false,
      archived: false,
      workspaceId: effectiveWorkspace,
      agentId: null,
      state: AgentProtocol.AgentState.Idle,
      statusReason: null,
      activeToolName: null,
      lastError: null,
      plan: clonedPlan,
      displayMessages: clonedMessages,
      specialistActivities: [],
      commandExecutions: {},
      commandExecutionOrder: [],
      lastSequence: 0,
      forkedFromConversationId: source.id,
      forkedFromTitle: baseTitle,
      worktreePath: options?.worktreePath ?? null,
      worktreeBranch: options?.worktreeBranch ?? null,
      unread: false,
      createdAt: now,
      updatedAt: now,
    };

    const nextConvs = [forkedRecord, ...savedConvs];
    persistConversations(nextConvs);
    set({
      activeConversationId: forkedRecord.id,
      conversations: nextConvs,
      customTitle: forkedRecord.customTitle,
      isPinned: false,
      forkedFromConversationId: forkedRecord.forkedFromConversationId ?? null,
      forkedFromTitle: forkedRecord.forkedFromTitle ?? null,
      worktreePath: forkedRecord.worktreePath ?? null,
      worktreeBranch: forkedRecord.worktreeBranch ?? null,
      agentId: null,
      workspaceId: effectiveWorkspace,
      state: AgentProtocol.AgentState.Idle,
      statusReason: null,
      activeToolName: null,
      lastError: null,
      plan: clonedPlan,
      displayMessages: clonedMessages,
      pendingApproval: null,
      pendingApprovals: [],
      specialistActivities: [],
      activeCheckpoint: null,
      stopReason: null,
      resumable: false,
      iterationCount: 0,
      retryingInfo: null,
      commandExecutions: {},
      commandExecutionOrder: [],
      lastSequence: 0,
    });
    return forkedRecord.id;
  },

  compactConversation: (conversationId?: string) => {
    const current = get();
    const targetId = conversationId || current.activeConversationId;
    const isTargetActive = targetId === current.activeConversationId;
    const messages = isTargetActive
      ? current.displayMessages
      : current.conversations.find((c) => c.id === targetId)?.displayMessages || [];
    if (messages.length === 0) return null;

    const plan = isTargetActive
      ? current.plan
      : current.conversations.find((c) => c.id === targetId)?.plan || null;
    const firstUser = messages.find((m) => m.role === 'user');
    const objective = firstUser?.content?.trim().split('\n')[0]?.slice(0, 240) || 'Active task';

    const decisions = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-6)
      .map((m) => `${m.role === 'user' ? 'User' : 'Agent'}: ${m.content.trim().split('\n')[0].slice(0, 140)}`)
      .filter((s) => s.length > 8);

    const filesChanged =
      isTargetActive && current.activeCheckpoint
        ? current.activeCheckpoint.changes.map((c) => `${c.path} (${c.status})`)
        : [];

    const outstandingTasks = plan?.steps
      ? plan.steps
          .filter((s) => s.status !== 'completed')
          .map((s) => `[${s.status}] ${s.description}`)
      : [];
    if (isTargetActive && current.lastError) {
      outstandingTasks.push(`Last error/interruption: ${current.lastError.slice(0, 160)}`);
    }

    const summaryLines = [
      `Objective: ${objective}`,
      filesChanged.length > 0 ? `Files changed: ${filesChanged.join(', ')}` : '',
      outstandingTasks.length > 0 ? `Outstanding: ${outstandingTasks.join('; ')}` : '',
      `Original turns preserved: ${messages.length} messages.`,
    ].filter(Boolean);

    const summary: CompactedConversationSummary = {
      createdAt: Date.now(),
      originalMessageCount: messages.length,
      objective,
      decisions,
      filesChanged,
      outstandingTasks,
      checkpointId: isTargetActive ? current.activeCheckpoint?.checkpointId ?? null : null,
      forkedFromConversationId: isTargetActive ? current.forkedFromConversationId : null,
      summaryText: summaryLines.join('\n'),
    };

    if (isTargetActive) {
      const nextFields: Partial<AgentStateStore> = { compactedSummary: summary };
      const conversations = syncActiveRecord(current, nextFields);
      set({ compactedSummary: summary, conversations });
    } else {
      const nextConvs = current.conversations.map((c) =>
        c.id === targetId ? { ...c, compactedSummary: summary, updatedAt: Date.now() } : c
      );
      persistConversations(nextConvs);
      set({ conversations: nextConvs });
    }
    return summary;
  },

  recordSideQuestion: (question: string, answer: string) => {
    const q = question.trim();
    if (!q) return;
    set((state) => ({
      sideQuestionEntries: [
        ...state.sideQuestionEntries,
        { id: generateId(), question: q, answer, createdAt: Date.now() },
      ],
    }));
  },

  clearSideQuestions: () => set({ sideQuestionEntries: [] }),

  enqueueMessage: (content: string, conversationId?: string) => {
    const trimmed = content.trim();
    if (!trimmed) return null;
    const current = get();
    const targetId = conversationId || current.activeConversationId;
    const entry: QueuedMessageRecord = {
      id: generateId(),
      conversationId: targetId,
      content: trimmed,
      status: 'queued',
      createdAt: Date.now(),
    };
    if (targetId === current.activeConversationId) {
      const nextQueue = [...current.queuedMessages, entry];
      const conversations = syncActiveRecord(current, { queuedMessages: nextQueue });
      set({ queuedMessages: nextQueue, conversations });
    } else {
      const nextConvs = current.conversations.map((c) =>
        c.id === targetId
          ? { ...c, queuedMessages: [...(c.queuedMessages || []), entry], updatedAt: Date.now() }
          : c
      );
      persistConversations(nextConvs);
      set({ conversations: nextConvs });
    }
    return entry;
  },

  editQueuedMessage: (messageId: string, nextContent: string) => {
    const trimmed = nextContent.trim();
    if (!trimmed) return;
    const current = get();
    const nextQueue = current.queuedMessages.map((m) =>
      m.id === messageId && m.status === 'queued' ? { ...m, content: trimmed } : m
    );
    const conversations = syncActiveRecord(current, { queuedMessages: nextQueue });
    set({ queuedMessages: nextQueue, conversations });
  },

  removeQueuedMessage: (messageId: string) => {
    const current = get();
    const nextQueue = current.queuedMessages.filter((m) => m.id !== messageId);
    const conversations = syncActiveRecord(current, { queuedMessages: nextQueue });
    set({ queuedMessages: nextQueue, conversations });
  },

  moveQueuedMessage: (messageId: string, direction: 'up' | 'down') => {
    const current = get();
    const idx = current.queuedMessages.findIndex((m) => m.id === messageId);
    if (idx === -1) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= current.queuedMessages.length) return;
    const nextQueue = [...current.queuedMessages];
    const [item] = nextQueue.splice(idx, 1);
    nextQueue.splice(targetIdx, 0, item);
    const conversations = syncActiveRecord(current, { queuedMessages: nextQueue });
    set({ queuedMessages: nextQueue, conversations });
  },

  clearMessageQueue: (conversationId?: string) => {
    const current = get();
    const targetId = conversationId || current.activeConversationId;
    if (targetId === current.activeConversationId) {
      const remaining = current.queuedMessages.filter((m) => m.status === 'sending');
      const conversations = syncActiveRecord(current, { queuedMessages: remaining });
      set({ queuedMessages: remaining, conversations });
    }
  },

  claimNextQueuedMessage: (conversationId?: string, combineAll = false) => {
    const current = get();
    const targetId = conversationId || current.activeConversationId;
    if (targetId !== current.activeConversationId) return null;
    // Prevent duplicate concurrent dispatch if one is already sending
    if (current.queuedMessages.some((m) => m.status === 'sending')) return null;

    const pending = current.queuedMessages.filter((m) => m.status === 'queued');
    if (pending.length === 0) return null;

    if (combineAll && pending.length > 1) {
      const combinedEntry: QueuedMessageRecord = {
        id: pending[0].id,
        conversationId: targetId,
        content: pending.map((p) => p.content).join('\n\n'),
        status: 'sending',
        createdAt: pending[0].createdAt,
      };
      const pendingIds = new Set(pending.map((p) => p.id));
      const nextQueue = [
        ...current.queuedMessages.filter((m) => !pendingIds.has(m.id)),
        combinedEntry,
      ];
      const conversations = syncActiveRecord(current, { queuedMessages: nextQueue });
      set({ queuedMessages: nextQueue, conversations });
      return combinedEntry;
    }

    const first = pending[0];
    const claimed: QueuedMessageRecord = { ...first, status: 'sending' };
    const nextQueue = current.queuedMessages.map((m) => (m.id === first.id ? claimed : m));
    const conversations = syncActiveRecord(current, { queuedMessages: nextQueue });
    set({ queuedMessages: nextQueue, conversations });
    return claimed;
  },

  markQueuedMessageStatus: (messageId, status, error) => {
    const current = get();
    const nextQueue =
      status === 'sent'
        ? current.queuedMessages.filter((m) => m.id !== messageId)
        : current.queuedMessages.map((m) =>
            m.id === messageId ? { ...m, status, error } : m
          );
    const conversations = syncActiveRecord(current, { queuedMessages: nextQueue });
    set({ queuedMessages: nextQueue, conversations });
  },

  deleteConversation: (conversationId: string) => {
    const current = get();
    const nextConvs = current.conversations.filter((c) => c.id !== conversationId);
    persistConversations(nextConvs);

    if (conversationId === current.activeConversationId) {
      const nextActive = nextConvs.find((c) => !c.archived);
      if (nextActive) {
        set({
          activeConversationId: nextActive.id,
          conversations: nextConvs,
          customTitle: nextActive.customTitle,
          isPinned: nextActive.pinned,
          agentId: nextActive.agentId,
          workspaceId: nextActive.workspaceId,
          state: nextActive.state,
          statusReason: nextActive.statusReason,
          activeToolName: nextActive.activeToolName,
          lastError: nextActive.lastError,
          plan: nextActive.plan,
          displayMessages: nextActive.displayMessages,
          pendingApproval: null,
          specialistActivities: nextActive.specialistActivities,
          commandExecutions: nextActive.commandExecutions,
          commandExecutionOrder: nextActive.commandExecutionOrder,
          lastSequence: nextActive.lastSequence,
        });
      } else {
        const newId = generateId();
        set({
          activeConversationId: newId,
          conversations: nextConvs,
          customTitle: null,
          isPinned: false,
          agentId: null,
          state: AgentProtocol.AgentState.Idle,
          statusReason: null,
          activeToolName: null,
          lastError: null,
          plan: null,
          displayMessages: [],
          pendingApproval: null,
          specialistActivities: [],
          activeCheckpoint: null,
          commandExecutions: {},
          commandExecutionOrder: [],
          lastSequence: 0,
        });
      }
    } else {
      set({ conversations: nextConvs });
    }
  },

  clear: () => {
    set({
      activeConversationId: generateId(),
      customTitle: null,
      isPinned: false,
      agentId: null,
      workspaceId: null,
      state: AgentProtocol.AgentState.Idle,
      statusReason: null,
      activeToolName: null,
      lastError: null,
      plan: null,
      displayMessages: [],
      pendingApproval: null,
      pendingApprovals: [],
      specialistActivities: [],
      activeCheckpoint: null,
      stopReason: null,
      resumable: false,
      iterationCount: 0,
      retryingInfo: null,
      commandExecutions: {},
      commandExecutionOrder: [],
      lastSequence: 0,
    });
  },
}));
