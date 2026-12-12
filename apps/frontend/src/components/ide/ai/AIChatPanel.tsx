import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { useAgentStore } from '../../../stores/useAgentStore';
import { useAuthStore } from '../../../stores/auth';
import { AgentManager } from '../../../services/ai/AgentManager';
import { AgentProtocol } from '@ag/protocol';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { WorkspaceSession } from '../../../services/workspace/WorkspaceSession';
import { WorkspaceEvents } from '../../../services/workspace/WorkspaceEvents';
import { WorkspaceEventType } from '../../../services/workspace/types';
import { useLayoutStore } from '../../../stores/ide/layoutStore';
import { useWorkspaceTreeStore } from '../../../stores/ide/workspaceTreeStore';
import { cn } from '@/lib/utils';
import { useRouter } from 'next/navigation';
import { CommandExecutionCard, formatDurationReadable } from './CommandExecutionCard';
import { CheckpointDiffReviewCard } from './CheckpointDiffReviewCard';
import { WorkspaceTrustBanner } from './WorkspaceTrustBanner';
import { isWorkspaceTrustPending } from '../workspaceTrustGate';
import { AgentSettingsView, AgentSettingsSection } from './AgentSettingsView';
import {
  PanelLeft,
  Search,
  MoreVertical,
  Plus,
  Columns,
  ChevronRight,
  ChevronDown,
  FileCode,
  Copy,
  Check,
  ThumbsUp,
  ThumbsDown,
  ArrowRight,
  Square,
  Sparkles,
  AlertTriangle,
  Terminal,
  FolderTree,
  GitBranch,
  Wrench,
  Pencil,
  Pin,
  Archive,
  Settings,
  PanelRight,
  PanelBottom,
  MessageSquare,
  X,
  Loader2,
  CheckCircle2,
  Circle,
  XCircle,
  ListChecks,
  Cpu,
  History,
  Trash2,
  KeyRound,
  ExternalLink,
  HardDrive,
  Lock,
  Store,
  RefreshCw,
} from 'lucide-react';
import { useModelStore } from '../../../stores/useModelStore';
import { modelManager } from '../../../services/models/ModelManager';
import { useNotificationPreferencesStore } from '../../../stores/ide/notificationPreferencesStore';
import { useIdePreferencesStore, playAgentSound } from '../../../stores/ide/idePreferencesStore';
import { ArrowUp, ArrowDown, Send, Layers, Gauge } from 'lucide-react';

const MODEL_FRIENDLY_NAMES: Record<string, string> = {
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
  'claude-3-5-sonnet-20241022': 'Claude 3.5 Sonnet',
  'claude-3-7-sonnet-20250219': 'Claude 3.7 Sonnet',
  'claude-3-5-haiku-20241022': 'Claude 3.5 Haiku',
  'gpt-4o': 'GPT-4o',
  'gpt-4o-mini': 'GPT-4o Mini',
  o1: 'OpenAI o1',
  'o3-mini': 'OpenAI o3-mini',
};

// Helper to reliably resolve the active workspace ID
function getResolvedWorkspaceId(): string {
  try {
    const fromWm = WorkspaceManager?.getActiveWorkspaceId?.();
    if (fromWm) return fromWm;
  } catch {}

  try {
    const fromSession = WorkspaceSession?.getWorkspaceId?.();
    if (fromSession) return fromSession;
  } catch {}

  if (typeof window !== 'undefined' && window.location) {
    try {
      const params = new URLSearchParams(window.location.search);
      const urlId = params.get('id') || params.get('workspaceId');
      if (urlId) return urlId;
    } catch {}
  }

  try {
    const layoutId = useLayoutStore.getState().currentWorkspaceId;
    if (layoutId && layoutId !== 'default') return layoutId;
  } catch {}

  return 'default';
}

function collectWorkspaceFiles(
  nodes: { type: string; path: string; name: string; children?: any[] }[],
  out: { name: string; path: string }[] = [],
  limit = 200
): { name: string; path: string }[] {
  for (const node of nodes) {
    if (out.length >= limit) break;
    if (node.type === 'file' && node.path) {
      out.push({ name: node.name, path: node.path });
    } else if (Array.isArray(node.children)) {
      collectWorkspaceFiles(node.children, out, limit);
    }
  }
  return out;
}

const SLASH_ACTIONS = [
  { command: '/inspect', label: 'Inspect repository structure', prompt: 'Inspect repository structure and summarize architecture and entry points.' },
  { command: '/fix', label: 'Diagnose & fix type/test errors', prompt: 'Run typecheck and test suite, diagnose errors and fix them.' },
  { command: '/specialists', label: 'Open AgentRouter Specialists', action: 'specialists' as const },
  { command: '/settings', label: 'Open Agent & Provider Settings', action: 'settings' as const },
  { command: '/new', label: 'Start a new conversation', action: 'new' as const },
  { command: '/clear', label: 'Clear search & draft', action: 'clear' as const },
];

export function AIChatPanel() {
  const router = useRouter();
  const {
    activeConversationId,
    conversations,
    customTitle,
    isPinned,
    forkedFromConversationId,
    forkedFromTitle,
    worktreePath,
    worktreeBranch,
    compactedSummary,
    sideQuestionEntries,
    agentId,
    state,
    statusReason,
    activeToolName,
    lastError,
    plan,
    displayMessages,
    specialistActivities,
    orchestrationRun,
    activeCheckpoint,
    runCheckpoints,
    stopReason,
    resumable,
    continuationCount,
    maxContinuations,
    retryingInfo,
    commandExecutions,
    commandExecutionOrder,
    processEvent,
    applySnapshot,
    beginRun,
    setError,
    setRunCheckpoints,
    createNewConversation,
    selectConversation,
    renameConversation,
    togglePinConversation,
    archiveConversation,
    unarchiveConversation,
    forkConversation,
    compactConversation,
    recordSideQuestion,
    clearSideQuestions,
    deleteConversation,
    hydrateConversations,
    queuedMessages,
    enqueueMessage,
    editQueuedMessage,
    removeQueuedMessage,
    moveQueuedMessage,
    clearMessageQueue,
    claimNextQueuedMessage,
    markQueuedMessageStatus,
  } = useAgentStore();

  const idePrefs = useIdePreferencesStore((s) => s.preferences);
  const queueDeliveryMode = idePrefs.queueDeliveryMode;
  const queueCombineMode = idePrefs.queueCombineMode;
  const sendShortcut = idePrefs.sendShortcut;
  const conversationDensity = idePrefs.conversationDensity;
  const conversationWidth = idePrefs.conversationWidth;
  const screenReaderMode = idePrefs.screenReaderMode;
  const soundEnabled = idePrefs.soundEnabled;
  const soundVolume = idePrefs.soundVolume;

  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const [confirmClearQueue, setConfirmClearQueue] = useState(false);
  const [srAnnouncement, setSrAnnouncement] = useState('');
  const lastAutoDeliveredForAgentRef = useRef<string | null>(null);

  const toggleSidebar = useLayoutStore((s) => s.toggleSidebar);
  const toggleBottomPanel = useLayoutStore((s) => s.toggleBottomPanel);
  const setSecondarySidebarOpen = useLayoutStore((s) => s.setSecondarySidebarOpen);
  const setActiveSecondaryActivity = useLayoutStore((s) => s.setActiveSecondaryActivity);
  const workspaceTree = useWorkspaceTreeStore((s) => s.tree);

  const [agentManager, setAgentManager] = useState<AgentManager | null>(null);
  const providerConnections = useModelStore((s) => s.providerConnections);
  const providerConnectionsLoading = useModelStore((s) => s.providerConnectionsLoading);
  const refreshProviderConnections = useModelStore((s) => s.refreshProviderConnections);
  const refreshProviderModels = useModelStore((s) => s.refreshProviderModels);
  const syncActiveUser = useModelStore((s) => s.syncActiveUser);
  const localSnapshot = useModelStore((s) => s.localSnapshot);
  const refreshLocalModels = useModelStore((s) => s.refreshLocalModels);
  const setMarketplaceOpen = useModelStore((s) => s.setMarketplaceOpen);
  const accessToken = useAuthStore((s) => s.accessToken);
  const authUserId = useAuthStore((s) => s.user?.id || null);

  useEffect(() => {
    if (!agentId) return;
    const notif = useNotificationPreferencesStore.getState();
    if (state === AgentProtocol.AgentState.Completed) {
      notif.notify({
        eventKey: `agent-complete:${agentId}`,
        category: 'agentTaskComplete',
        title: 'Agent Task Completed',
        message: fullTitle || 'Autonomous task completed.',
      });
      if (soundEnabled) playAgentSound('complete', soundVolume);
      setSrAnnouncement(`Agent task completed: ${fullTitle || 'Autonomous task'}`);
    } else if (state === AgentProtocol.AgentState.Failed) {
      const isAuthOrQuota = Boolean(lastError && /401|403|429|quota|auth|oauth|token/i.test(lastError));
      notif.notify({
        eventKey: `agent-failed:${agentId}`,
        category: isAuthOrQuota ? 'providerAuthOrQuota' : 'agentTaskFailed',
        title: isAuthOrQuota ? 'Provider Auth or Quota Error' : 'Agent Task Failed',
        message: lastError || 'Task failed or was interrupted.',
      });
      if (soundEnabled) playAgentSound('error', soundVolume);
      setSrAnnouncement(`Agent task failed: ${lastError || 'Unknown error'}`);
    } else if (state === AgentProtocol.AgentState.AwaitingApproval) {
      notif.notify({
        eventKey: `agent-approval:${agentId}:${activeToolName || 'tool'}`,
        category: 'approvalRequired',
        title: 'Approval Required',
        message: `Agent requires approval for ${activeToolName || 'a privileged tool'}.`,
      });
      if (soundEnabled) playAgentSound('approval', soundVolume);
      setSrAnnouncement(`Approval required for ${activeToolName || 'a privileged tool'}`);
    }
  }, [agentId, state, lastError, activeToolName, soundEnabled, soundVolume]);

  useEffect(() => {
    void syncActiveUser(authUserId);
  }, [authUserId, syncActiveUser]);

  useEffect(() => {
    if (agentManager?.isAvailable()) {
      void refreshProviderConnections().then((conns) => {
        if ((conns || []).some((c) => c.status === 'connected')) {
          void refreshProviderModels();
        }
      });
    }
  }, [agentManager, refreshProviderConnections, refreshProviderModels]);

  useEffect(() => {
    if (modelManager.isAvailable()) {
      void refreshLocalModels();
    }
  }, [refreshLocalModels]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>('default');

  useEffect(() => {
    if (!agentManager?.isAvailable()) return;
    const wsFilter =
      activeWorkspaceId && activeWorkspaceId !== 'default' ? activeWorkspaceId : undefined;
    void agentManager
      .listRunCheckpoints(wsFilter)
      .then((cps) => setRunCheckpoints(cps || []))
      .catch(() => {});
  }, [agentManager, activeWorkspaceId, setRunCheckpoints]);
  const [multiAgentMode, setMultiAgentMode] = useState<boolean>(false);

  const [selectedProvider, setSelectedProvider] =
    useState<AgentProtocol.SupportedProviderType>('gemini');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [providerConfig, setProviderConfig] =
    useState<AgentProtocol.GetProviderConfigResponsePayload | null>(null);
  const hasManuallySelectedModelRef = useRef(false);

  // UI state toggles
  const [isSearching, setIsSearching] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [showArchivedHistory, setShowArchivedHistory] = useState(false);
  const [historySearchQuery, setHistorySearchQuery] = useState('');
  const [isTurnNavOpen, setIsTurnNavOpen] = useState(false);
  const [isForkingWorktree, setIsForkingWorktree] = useState(false);
  const [isSideQuestionOpen, setIsSideQuestionOpen] = useState(false);
  const [sideQuestionInput, setSideQuestionInput] = useState('');
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState<'split' | 'copy' | null>(null);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  const [isQuickMenuOpen, setIsQuickMenuOpen] = useState(false);
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<AgentSettingsSection>('providers');

  // Multiline composer state + @mention / /action autocomplete
  const [promptText, setPromptText] = useState('');
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);

  // Title rename state
  const [isRenaming, setIsRenaming] = useState(false);
  const [titleInput, setTitleInput] = useState('');

  // Reaction feedback state (thumbs up/down per message)
  const [reactions, setReactions] = useState<Record<string, 'up' | 'down'>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Right-click context menu state (Cut / Copy / Paste)
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    targetEl: HTMLInputElement | HTMLTextAreaElement | null;
    selectionStart: number;
    selectionEnd: number;
    selectedText: string;
  } | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesStreamRef = useRef<HTMLDivElement>(null);
  const followingLatestRef = useRef(true);
  const manualScrollInputRef = useRef(false);
  const jumpingToLatestRef = useRef(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const quickMenuRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 2500);
  };

  useEffect(() => {
    hydrateConversations();
  }, [hydrateConversations]);

  // Resolve active workspace dynamically on mount and on workspace events
  useEffect(() => {
    const updateWorkspace = () => {
      const id = getResolvedWorkspaceId();
      setActiveWorkspaceId(id);
    };

    updateWorkspace();
    const unsubOpened = WorkspaceEvents.on(WorkspaceEventType.WorkspaceOpened, updateWorkspace);
    const unsubUpdated = WorkspaceEvents.on(WorkspaceEventType.WorkspaceUpdated, updateWorkspace);

    return () => {
      unsubOpened();
      unsubUpdated();
    };
  }, []);

  // Compute full untruncated conversation title (default is "New Chat")
  const fullTitle = useMemo(() => {
    if (customTitle && customTitle.trim()) return customTitle.trim();
    const firstUserMsg = displayMessages.find((m) => m.role === 'user');
    if (!firstUserMsg) return 'New Chat';
    const firstLine = firstUserMsg.content.trim().replace(/^#+\s*/, '').split('\n')[0].trim();
    return firstLine || 'New Chat';
  }, [customTitle, displayMessages]);

  // View title truncated with ellipsis if longer than 22 characters
  const displayTitle = useMemo(() => {
    if (fullTitle.length <= 22) return fullTitle;
    return `${fullTitle.slice(0, 19)}...`;
  }, [fullTitle]);

  // Initialize browser-only AgentManager, sync provider config, and warm up AgentRouter discovery
  useEffect(() => {
    const manager = new AgentManager();
    manager.initialize();
    setAgentManager(manager);

    if (manager.isAvailable()) {
      manager
        .getProviderConfig()
        .then((cfg) => {
          if (!cfg) return;
          setProviderConfig(cfg);
          if (!hasManuallySelectedModelRef.current && cfg.activeProvider === 'local') {
            setSelectedProvider('local');
            setSelectedModel(cfg.activeModel || '');
          }
        })
        .catch(() => {});

      manager
        .getSpecialistsStatus()
        .then((status) => {
          if (status && !status.connected) {
            void manager.discoverSpecialists().catch(() => {});
          }
        })
        .catch(() => {});
    }

    return () => {
      manager.dispose();
      setAgentManager(null);
    };
  }, []);

  // Automatically pick ONLY a genuinely connected provider with verified live models (or installed local model)
  useEffect(() => {
    const installedLocal = localSnapshot?.models.find((m) => m.installState === 'installed');
    const currentCloudConn =
      selectedProvider !== 'local'
        ? providerConnections.find((c) => c.providerType === selectedProvider)
        : undefined;

    const currentReady =
      selectedProvider === 'local'
        ? Boolean(installedLocal)
        : Boolean(currentCloudConn?.status === 'connected' && currentCloudConn.availableModels.length > 0);

    if (
      currentReady &&
      currentCloudConn?.status === 'connected' &&
      currentCloudConn.availableModels.length > 0 &&
      !hasManuallySelectedModelRef.current &&
      (!selectedModel || !currentCloudConn.availableModels.includes(selectedModel))
    ) {
      setSelectedModel(currentCloudConn.availableModels[0]);
      return;
    }

    if (!currentReady && !hasManuallySelectedModelRef.current) {
      const firstReadyCloud = providerConnections.find(
        (c) => c.status === 'connected' && c.availableModels.length > 0
      );
      if (firstReadyCloud) {
        setSelectedProvider(firstReadyCloud.providerType);
        setSelectedModel(firstReadyCloud.availableModels[0]);
        return;
      }
      if (installedLocal) {
        setSelectedProvider('local');
        setSelectedModel(installedLocal.entry.id);
        return;
      }
      if (selectedModel) {
        setSelectedModel('');
      }
    }
  }, [localSnapshot, providerConnections, selectedModel, selectedProvider]);

  // Keep a single continuous event subscription across agentId changes so startup events are never missed
  useEffect(() => {
    if (!agentManager) return;

    const unsubscribe = agentManager.onEvent((event) => {
      processEvent(event);
      const payload = event.payload as any;
      if (
        (payload?.type === AgentProtocol.AgentEventType.StateChanged &&
          payload?.state === AgentProtocol.AgentState.Failed) ||
        (payload?.type === AgentProtocol.AgentEventType.StreamEvent &&
          payload?.event?.type === 'error')
      ) {
        void refreshProviderConnections();
      }
    });

    return () => {
      unsubscribe();
    };
  }, [agentManager, processEvent, refreshProviderConnections]);

  // Attach snapshot only when reconnecting to an existing session without local state
  useEffect(() => {
    if (!agentManager || !activeWorkspaceId || !agentId) return;
    const storeState = useAgentStore.getState();
    if (storeState.lastSequence > 0 && storeState.displayMessages.length > 0) {
      return;
    }

    agentManager.snapshot(agentId).then((snapshot) => {
      if (snapshot) applySnapshot(snapshot);
    });
  }, [agentManager, agentId, activeWorkspaceId, applySnapshot]);

  // Follow new activity only while the user is already at the bottom.
  useEffect(() => {
    if (!followingLatestRef.current) return;
    messagesEndRef.current?.scrollIntoView({ behavior: state === AgentProtocol.AgentState.Completed ? 'smooth' : 'auto' });
    setShowJumpToLatest(false);
  }, [displayMessages, commandExecutions, specialistActivities, state]);

  // Close floating menus on click outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setIsMoreMenuOpen(false);
        setActiveSubmenu(null);
      }
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) {
        setIsHistoryOpen(false);
      }
      if (modelPickerRef.current && !modelPickerRef.current.contains(e.target as Node)) {
        setIsModelPickerOpen(false);
      }
      if (quickMenuRef.current && !quickMenuRef.current.contains(e.target as Node)) {
        setIsQuickMenuOpen(false);
      }
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    const handleKeyClose = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
        setIsHistoryOpen(false);
        setMentionQuery(null);
        setSlashQuery(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyClose);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyClose);
    };
  }, []);

  const handleStart = async (prompt: string, addUserMsg = false) => {
    const wsId = activeWorkspaceId || getResolvedWorkspaceId();
    if (isWorkspaceTrustPending(wsId)) {
      showToast('Choose a workspace trust option before starting an agent task.');
      return;
    }
    setErrorMessage(null);

    // Capture prior conversational turns before appending the current user prompt
    const existingMessages = useAgentStore.getState().displayMessages;
    const priorSource = addUserMsg ? existingMessages : existingMessages.slice(0, -1);
    const priorMessages = priorSource
      .filter(
        (m) =>
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string' &&
          m.content.trim().length > 0
      )
      .slice(-20)
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      }));

    if (addUserMsg) {
      useAgentStore.getState().addUserMessage(prompt);
    }
    beginRun(wsId);

    try {
      if (!agentManager || !agentManager.isAvailable()) {
        throw new Error(
          'Desktop Agent IPC bridge is unavailable. Please run inside the Gravitron IDE desktop application.'
        );
      }
      if (selectedProvider === 'local') {
        const currentRuntime = localSnapshot?.runtime;
        if (currentRuntime?.loadedModelId !== selectedModel || currentRuntime?.status !== 'running') {
          await modelManager.loadModel(selectedModel);
          await refreshLocalModels();
        }
      } else {
        const providerEntry = providerConfig?.providers.find((p) => p.type === selectedProvider);
        const connInfo = providerConnections.find((c) => c.providerType === selectedProvider);
        const providerReady = Boolean(providerEntry?.isConfigured || connInfo?.status === 'connected');

        if (!providerReady) {
          throw new Error(
            `${selectedProvider.toUpperCase()} (${selectedModel}) is not connected. Open Subscriptions & Providers to sign in with your Google/ChatGPT account (no paid API key required for free tiers) or choose an installed Local Offline Model.`
          );
        }
        if (
          connInfo?.status === 'invalid_credentials' ||
          connInfo?.status === 'auth_expired' ||
          connInfo?.status === 'unsupported_subscription_auth'
        ) {
          throw new Error(
            `${connInfo.displayName} connection status is "${connInfo.status}": ${connInfo.error || 'Reconnect your provider credentials in AI Provider Connections.'}`
          );
        }
      }
      const convId = useAgentStore.getState().activeConversationId || crypto.randomUUID();
      const prefs = useIdePreferencesStore.getState().preferences;
      const effectiveOrchestratorModel = prefs.orchestratorModel || selectedModel;
      const effectiveExecutorModel = prefs.executorModel || selectedModel;
      if (multiAgentMode) {
        await agentManager.startOrchestration({
          workspaceId: wsId,
          conversationId: convId,
          prompt,
          providerType: selectedProvider,
          providerConfig: {},
          model: effectiveOrchestratorModel,
          options: priorMessages.length > 0 ? { priorMessages } : undefined,
        });
      } else {
        await agentManager.startAgent(
          wsId,
          convId,
          prompt,
          selectedProvider,
          {},
          effectiveExecutorModel,
          priorMessages.length > 0 ? { priorMessages } : undefined
        );
      }
    } catch (e: any) {
      const msg = e?.message || 'Failed to start agent task.';
      console.warn('[AIChatPanel] startAgent failed:', msg);
      setError(msg);
      setErrorMessage(msg);
    }
  };

  const handleResumeCurrentTask = async () => {
    if (!agentId || !agentManager || !agentManager.isAvailable()) return;
    setErrorMessage(null);
    setError(null);
    try {
      const res = await agentManager.resumeTask({ taskId: agentId });
      useAgentStore.setState({
        agentId: res.agentId,
        state: AgentProtocol.AgentState.Planning,
        statusReason: 'Resuming task from last verified safe state...',
        lastError: null,
        stopReason: null,
        resumable: false,
        lastSequence: 0,
      });
      showToast('Task resumed from last safe state.');
    } catch (err: any) {
      const msg = err?.message || 'Unable to resume task.';
      setErrorMessage(msg);
      showToast(msg);
    }
  };

  const handleCancel = () => {
    if (
      orchestrationRun &&
      agentManager?.isAvailable() &&
      !['completed', 'partially_completed', 'failed', 'cancelled', 'paused'].includes(
        orchestrationRun.phase
      )
    ) {
      void agentManager.cancelOrchestration(orchestrationRun.runId, true);
      showToast('Orchestration paused (resumable from Agent Tasks or Chat).');
      return;
    }
    if (agentId && agentManager && agentManager.isAvailable()) {
      agentManager.cancelAgent(agentId);
      showToast('Agent stopped.');
    } else if (isRunning) {
      setError(null);
      useAgentStore.setState({
        state: AgentProtocol.AgentState.Cancelled,
        statusReason: 'Cancelled by user',
      });
      showToast('Agent stopped.');
    }
  };

  const handleNewSession = () => {
    if (
      state !== AgentProtocol.AgentState.Idle &&
      state !== AgentProtocol.AgentState.Completed &&
      state !== AgentProtocol.AgentState.Failed &&
      state !== AgentProtocol.AgentState.Cancelled
    ) {
      handleCancel();
    }
    createNewConversation(activeWorkspaceId);
    setErrorMessage(null);
    setPromptText('');
    showToast('New session ready.');
  };

  const handleApproveTool = (
    approvalId: string,
    toolCallId: string,
    approved: boolean,
    scope?: AgentProtocol.ApprovalDecisionScope
  ) => {
    const activePending = useAgentStore.getState().pendingApproval;
    const targetAgentId = activePending?.agentId || agentId;
    if (targetAgentId && agentManager && agentManager.isAvailable()) {
      agentManager.approveTool(targetAgentId, approvalId, toolCallId, approved, scope);
      useAgentStore.getState().resolvePendingApproval(approvalId);
      if (activeWorkspaceId && activeWorkspaceId !== 'default') {
        void agentManager
          .getWorkspacePolicy(activeWorkspaceId, targetAgentId)
          .then((pol) => {
            if (pol) useAgentStore.getState().setWorkspacePolicy(pol);
          })
          .catch(() => {});
      }
    }
  };

  const handleExtendCommand = useCallback(
    async (commandId: string, additionalMs: number) => {
      if (!agentId || !agentManager || !agentManager.isAvailable()) return;
      try {
        const res = await agentManager.extendCommandTimeout(
          agentId,
          commandId,
          additionalMs,
          'User requested extension'
        );
        if (res.granted) {
          showToast(`Extended timeout by ${formatDurationReadable(res.addedMs)}`);
        } else {
          showToast(res.reason || 'Unable to extend command timeout');
        }
      } catch (err: any) {
        showToast(err?.message || 'Extension failed');
      }
    },
    [agentId, agentManager]
  );

  const handleCancelCommand = useCallback(
    async (commandId: string) => {
      if (!agentId || !agentManager || !agentManager.isAvailable()) return;
      try {
        const res = await agentManager.cancelCommand(agentId, commandId);
        if (res?.cancelled) {
          showToast('Command cancelled');
        }
      } catch (err: any) {
        showToast(err?.message || 'Cancel failed');
      }
    },
    [agentId, agentManager]
  );

  const handleCopyMessage = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      showToast('Copied to clipboard');
      setTimeout(() => setCopiedId(null), 2000);
    } catch (err) {
      console.warn('Failed to copy', err);
    }
  };

  const handleToggleReaction = (id: string, type: 'up' | 'down') => {
    setReactions((prev) => ({
      ...prev,
      [id]: prev[id] === type ? null! : type,
    }));
  };

  // Actions for the three dots menu items
  const handleStartRename = () => {
    setTitleInput(fullTitle); // Populate with the full untruncated name, not truncated with ellipsis
    setIsRenaming(true);
    setIsMoreMenuOpen(false);
  };

  const handleSaveRename = () => {
    const trimmed = titleInput.trim();
    if (trimmed && trimmed !== fullTitle) {
      renameConversation(trimmed);
      showToast('Conversation renamed');
    }
    setIsRenaming(false);
  };

  const handleTogglePin = () => {
    const next = !isPinned;
    togglePinConversation();
    showToast(next ? 'Conversation pinned' : 'Conversation unpinned');
    setIsMoreMenuOpen(false);
  };

  const handleArchive = () => {
    archiveConversation();
    setErrorMessage(null);
    showToast('Conversation archived');
    setIsMoreMenuOpen(false);
  };

  const handleForkCurrentWorkspace = () => {
    const newId = forkConversation(activeConversationId);
    setIsMoreMenuOpen(false);
    if (newId) {
      showToast('Forked conversation in current workspace');
    } else {
      showToast('Start a conversation before forking');
    }
  };

  const handleForkIntoWorktree = async () => {
    setIsMoreMenuOpen(false);
    const gitApi = typeof window !== 'undefined' ? (window as any).agApi?.git : null;
    const wsPath =
      activeWorkspaceId && activeWorkspaceId !== 'default'
        ? activeWorkspaceId
        : WorkspaceManager.getActiveWorkspaceId?.();
    if (!gitApi?.addWorktree || !wsPath) {
      showToast('Open a Git repository workspace to fork into a worktree');
      return;
    }
    setIsForkingWorktree(true);
    try {
      const wt = await gitApi.addWorktree(wsPath);
      const newId = forkConversation(activeConversationId, {
        workspaceId: wt.path,
        worktreePath: wt.path,
        worktreeBranch: wt.branch,
      });
      if (newId) {
        showToast(`Forked into Git worktree (${wt.branch})`);
      }
    } catch (err: any) {
      showToast(err?.message || 'Failed to create Git worktree for fork');
    } finally {
      setIsForkingWorktree(false);
    }
  };

  const userTurns = useMemo(
    () =>
      displayMessages
        .map((m, idx) => ({ id: m.id, content: m.content, index: idx }))
        .filter((_, i) => displayMessages[i].role === 'user'),
    [displayMessages]
  );

  const jumpToTurn = (messageId: string) => {
    setIsTurnNavOpen(false);
    if (typeof document === 'undefined') return;
    const el = document.querySelector(`[data-message-id="${messageId}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const handleCopyConversation = async () => {
    const formatted = displayMessages
      .map((m) => `### ${m.role.toUpperCase()}:\n${m.content}\n`)
      .join('\n---\n\n');
    await navigator.clipboard.writeText(formatted);
    showToast('Full conversation copied');
    setIsMoreMenuOpen(false);
    setActiveSubmenu(null);
  };

  const handleCopyLastCode = async () => {
    const allCode: string[] = [];
    displayMessages.forEach((m) => {
      const parts = m.content.match(/```[\s\S]*?```/g);
      if (parts) {
        parts.forEach((p) => allCode.push(p.replace(/```[a-z]*\n?/g, '').trim()));
      }
    });
    if (allCode.length > 0) {
      await navigator.clipboard.writeText(allCode[allCode.length - 1]);
      showToast('Latest code copied');
    } else {
      showToast('No code blocks found');
    }
    setIsMoreMenuOpen(false);
    setActiveSubmenu(null);
  };

  const handleCopyLatestResponse = async () => {
    const lastAssistant = [...displayMessages].reverse().find((m) => m.role === 'assistant');
    if (lastAssistant) {
      await navigator.clipboard.writeText(lastAssistant.content);
      showToast('Latest response copied');
    } else {
      showToast('No assistant response yet');
    }
    setIsMoreMenuOpen(false);
    setActiveSubmenu(null);
  };

  const handleOpenSettings = (section: AgentSettingsSection = 'providers') => {
    setIsMoreMenuOpen(false);
    setIsModelPickerOpen(false);
    setSettingsSection(section);
    setIsSettingsModalOpen(true);
  };

  const handleProviderConfigChanged = (cfg: AgentProtocol.GetProviderConfigResponsePayload) => {
    setProviderConfig(cfg);
    setSelectedProvider(cfg.activeProvider);
    setSelectedModel(cfg.activeModel);
  };

  const workspaceFiles = useMemo(() => collectWorkspaceFiles(workspaceTree), [workspaceTree]);

  const mentionMatches = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return workspaceFiles
      .filter((f) => f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q))
      .slice(0, 8);
  }, [mentionQuery, workspaceFiles]);

  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    const q = slashQuery.toLowerCase();
    return SLASH_ACTIONS.filter(
      (a) => a.command.includes(q) || a.label.toLowerCase().includes(q)
    );
  }, [slashQuery]);

  const handleComposerChange = (value: string, selectionStart: number) => {
    setPromptText(value);
    const el = composerRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(160, Math.max(44, el.scrollHeight))}px`;
    }

    const beforeCaret = value.slice(0, selectionStart);
    const atMatch = beforeCaret.match(/(?:^|\s)@([^\s@]*)$/);
    if (atMatch) {
      setMentionQuery(atMatch[1]);
      setSlashQuery(null);
      return;
    }
    setMentionQuery(null);

    if (value.startsWith('/') && !value.includes(' ') && !value.includes('\n')) {
      setSlashQuery(value.slice(1));
    } else {
      setSlashQuery(null);
    }
  };

  const handleInsertMention = (filePath: string) => {
    const el = composerRef.current;
    const caret = el?.selectionStart ?? promptText.length;
    const before = promptText.slice(0, caret).replace(/@([^\s@]*)$/, `@${filePath} `);
    const after = promptText.slice(caret);
    setPromptText(before + after);
    setMentionQuery(null);
    setTimeout(() => {
      if (composerRef.current) {
        composerRef.current.focus();
        composerRef.current.setSelectionRange(before.length, before.length);
      }
    }, 0);
  };

  const handleExecuteSlashAction = (actionItem: (typeof SLASH_ACTIONS)[number]) => {
    setSlashQuery(null);
    setPromptText('');
    if ('prompt' in actionItem && actionItem.prompt) {
      void handleStart(actionItem.prompt, true);
      return;
    }
    if (actionItem.action === 'specialists') {
      setActiveSecondaryActivity('planning');
    } else if (actionItem.action === 'settings') {
      handleOpenSettings('providers');
    } else if (actionItem.action === 'new') {
      handleNewSession();
    } else if (actionItem.action === 'clear') {
      setSearchQuery('');
      setPromptText('');
    }
  };

  const handleSubmitPrompt = () => {
    const trimmed = promptText.trim();
    if (!trimmed) return;
    setPromptText('');
    setMentionQuery(null);
    setSlashQuery(null);
    if (composerRef.current) {
      composerRef.current.style.height = '44px';
    }
    if (trimmed.toLowerCase() === '/compact') {
      if (isRunning) {
        enqueueMessage(trimmed);
        showToast('Queued /compact for after the current run.');
        return;
      }
      const summary = compactConversation(activeConversationId);
      showToast(
        summary
          ? `Conversation compacted (${summary.originalMessageCount} original turns preserved)`
          : 'No messages to compact yet'
      );
      return;
    }
    // Priority 8 Phase 2: Never block typing/submitting while agent is running — queue safely.
    if (isRunning) {
      const rec = enqueueMessage(trimmed);
      if (rec) {
        const pendingCount = useAgentStore
          .getState()
          .queuedMessages.filter((q) => q.status === 'queued').length;
        showToast(
          queueDeliveryMode === 'auto'
            ? `Queued follow-up (#${pendingCount}) — will send automatically when run finishes`
            : `Queued follow-up (#${pendingCount}) — click Send Next when ready`
        );
        setSrAnnouncement(`Message queued, position ${pendingCount}`);
      }
      return;
    }
    const promptWithCompactContext = compactedSummary
      ? `[Compacted Context]\n${compactedSummary.summaryText}\n\n[Continuation Request]\n${trimmed}`
      : trimmed;
    useAgentStore.getState().addUserMessage(trimmed);
    void handleStart(promptWithCompactContext);
  };

  const deliverNextQueuedBatch = useCallback(
    (combineAll: boolean) => {
      const claimed = claimNextQueuedMessage(activeConversationId, combineAll);
      if (!claimed) return;
      const combinedText = claimed.content;
      const claimedId = claimed.id;
      const promptWithCompactContext = compactedSummary
        ? `[Compacted Context]\n${compactedSummary.summaryText}\n\n[Continuation Request]\n${combinedText}`
        : combinedText;
      useAgentStore.getState().addUserMessage(combinedText);
      void handleStart(promptWithCompactContext)
        .then(() => {
          markQueuedMessageStatus(claimedId, 'sent');
        })
        .catch(() => {
          markQueuedMessageStatus(claimedId, 'failed');
        });
    },
    [activeConversationId, claimNextQueuedMessage, compactedSummary, markQueuedMessageStatus]
  );

  // Auto-deliver queued follow-up messages strictly on Completed (never on Failed/Cancelled)
  useEffect(() => {
    if (queueDeliveryMode !== 'auto') return;
    if (state !== AgentProtocol.AgentState.Completed) return;
    const pending = queuedMessages.filter((q) => q.status === 'queued');
    if (pending.length === 0) return;
    const deliveryKey = `${agentId || 'idle'}:${pending[0].id}`;
    if (lastAutoDeliveredForAgentRef.current === deliveryKey) return;
    lastAutoDeliveredForAgentRef.current = deliveryKey;
    const timer = setTimeout(() => {
      deliverNextQueuedBatch(queueCombineMode === 'combined');
    }, 150);
    return () => clearTimeout(timer);
  }, [
    state,
    agentId,
    queuedMessages,
    queueDeliveryMode,
    queueCombineMode,
    deliverNextQueuedBatch,
  ]);

  const handleAskSideQuestion = () => {
    const q = sideQuestionInput.trim();
    if (!q) return;
    setSideQuestionInput('');
    const contextLines = [
      `Active task: ${fullTitle || 'New Chat'} (${state})`,
      plan?.steps?.length ? `Plan progress: ${plan.steps.filter((s) => s.status === 'completed').length}/${plan.steps.length} steps completed` : null,
      activeCheckpoint ? `Checkpoint ${activeCheckpoint.checkpointId.slice(0, 8)}: ${activeCheckpoint.changes.length} file change(s)` : null,
      lastError ? `Latest error: ${lastError}` : null,
    ].filter(Boolean);
    recordSideQuestion(
      q,
      `Isolated context note (main conversation & checkpoint untouched):\n${contextLines.join(' · ')}`
    );
  };

  const isRunning =
    Boolean(state) &&
    state !== AgentProtocol.AgentState.Idle &&
    state !== AgentProtocol.AgentState.Completed &&
    state !== AgentProtocol.AgentState.Failed &&
    state !== AgentProtocol.AgentState.Cancelled;

  const activeError =
    errorMessage || (state === AgentProtocol.AgentState.Failed ? lastError : null);

  const localActiveMeta = localSnapshot?.models.find((m) => m.entry.id === selectedModel);
  const selectedCloudConn =
    selectedProvider !== 'local'
      ? providerConnections.find((c) => c.providerType === selectedProvider)
      : undefined;
  const selectedCloudMeta = selectedCloudConn?.discoveredModelsMeta?.find(
    (dm) => dm.id === selectedModel
  );
  const displayModelName =
    localActiveMeta?.entry.name ||
    selectedCloudMeta?.displayName ||
    MODEL_FRIENDLY_NAMES[selectedModel] ||
    selectedModel ||
    'Select Model';

  // Filter messages if search is active
  const filteredMessages = useMemo(() => {
    if (!searchQuery.trim()) return displayMessages;
    const q = searchQuery.toLowerCase();
    return displayMessages.filter((m) => m.content.toLowerCase().includes(q));
  }, [displayMessages, searchQuery]);

  const showWelcome =
    filteredMessages.length === 0 &&
    !isRunning &&
    !plan?.steps?.length &&
    specialistActivities.length === 0 &&
    commandExecutionOrder.length === 0 &&
    !activeError;

  const setNativeElementValue = (
    el: HTMLInputElement | HTMLTextAreaElement,
    nextVal: string,
    cursorPos: number
  ) => {
    const proto =
      el instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor?.set) {
      descriptor.set.call(el, nextVal);
    } else {
      el.value = nextVal;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    try {
      el.setSelectionRange(cursorPos, cursorPos);
    } catch {
      // Some input types don't support setSelectionRange
    }
  };

  const handlePanelContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const rawTarget = e.target as HTMLElement | null;
    const editableEl =
      rawTarget instanceof HTMLTextAreaElement || rawTarget instanceof HTMLInputElement
        ? rawTarget
        : null;

    let selectedText = '';
    let selectionStart = 0;
    let selectionEnd = 0;

    if (editableEl) {
      selectionStart = editableEl.selectionStart ?? editableEl.value.length;
      selectionEnd = editableEl.selectionEnd ?? editableEl.value.length;
      selectedText = editableEl.value.slice(selectionStart, selectionEnd);
    } else if (typeof window !== 'undefined') {
      selectedText = window.getSelection()?.toString() || '';
    }

    const menuWidth = 180;
    const menuHeight = 120;
    const x =
      typeof window !== 'undefined' ? Math.min(e.clientX, window.innerWidth - menuWidth - 8) : e.clientX;
    const y =
      typeof window !== 'undefined' ? Math.min(e.clientY, window.innerHeight - menuHeight - 8) : e.clientY;

    setContextMenu({
      x: Math.max(8, x),
      y: Math.max(8, y),
      targetEl: editableEl,
      selectionStart,
      selectionEnd,
      selectedText,
    });
  };

  const handleContextCut = async () => {
    if (!contextMenu) return;
    const { targetEl, selectionStart, selectionEnd, selectedText } = contextMenu;
    setContextMenu(null);
    if (!targetEl || !selectedText) return;

    try {
      await navigator.clipboard.writeText(selectedText);
      const nextVal =
        targetEl.value.slice(0, selectionStart) + targetEl.value.slice(selectionEnd);
      setNativeElementValue(targetEl, nextVal, selectionStart);
    } catch (err) {
      console.warn('Cut failed:', err);
    }
  };

  const handleContextCopy = async () => {
    if (!contextMenu) return;
    const { selectedText } = contextMenu;
    setContextMenu(null);
    if (!selectedText) return;

    try {
      await navigator.clipboard.writeText(selectedText);
      showToast('Copied to clipboard');
    } catch (err) {
      console.warn('Copy failed:', err);
    }
  };

  const handleContextPaste = async () => {
    if (!contextMenu) return;
    const { targetEl, selectionStart, selectionEnd } = contextMenu;
    setContextMenu(null);

    const destination =
      targetEl ||
      (document.getElementById('agent-composer-textarea') as HTMLTextAreaElement | null);
    if (!destination) return;

    try {
      const clipText = await navigator.clipboard.readText();
      if (!clipText) return;

      const start = targetEl ? selectionStart : destination.selectionStart ?? destination.value.length;
      const end = targetEl ? selectionEnd : destination.selectionEnd ?? destination.value.length;
      const nextVal = destination.value.slice(0, start) + clipText + destination.value.slice(end);
      setNativeElementValue(destination, nextVal, start + clipText.length);
    } catch (err) {
      console.warn('Paste failed:', err);
      showToast('Clipboard read blocked');
    }
  };

  return (
    <div
      onContextMenu={handlePanelContextMenu}
      className="ai-chat-panel flex flex-col h-full bg-[#0c0c0e] text-zinc-200 select-none relative font-sans"
    >
      {/* Right-Click Context Menu matching reference image */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          style={{ top: contextMenu.y, left: contextMenu.x }}
          className="fixed z-[100] w-44 bg-[#161619] border border-zinc-800 rounded-xl shadow-2xl py-1.5 text-xs text-zinc-200 select-none"
        >
          <button
            type="button"
            disabled={!contextMenu.targetEl || !contextMenu.selectedText}
            onClick={handleContextCut}
            className="w-full px-3.5 py-1.5 flex items-center justify-between hover:bg-zinc-800/80 hover:text-zinc-100 disabled:opacity-40 disabled:hover:bg-transparent transition-colors cursor-pointer"
          >
            <span>Cut</span>
            <span className="text-zinc-500 text-[11px] font-sans">Ctrl+X</span>
          </button>
          <button
            type="button"
            disabled={!contextMenu.selectedText}
            onClick={handleContextCopy}
            className="w-full px-3.5 py-1.5 flex items-center justify-between hover:bg-zinc-800/80 hover:text-zinc-100 disabled:opacity-40 disabled:hover:bg-transparent transition-colors cursor-pointer"
          >
            <span>Copy</span>
            <span className="text-zinc-500 text-[11px] font-sans">Ctrl+C</span>
          </button>
          <button
            type="button"
            onClick={handleContextPaste}
            className="w-full px-3.5 py-1.5 flex items-center justify-between hover:bg-zinc-800/80 hover:text-zinc-100 transition-colors cursor-pointer"
          >
            <span>Paste</span>
            <span className="text-zinc-500 text-[11px] font-sans">Ctrl+V</span>
          </button>
        </div>
      )}
      {/* Toast Feedback Notification */}
      {toastMessage && (
        <div className="absolute top-12 left-1/2 -translate-x-1/2 z-50 bg-zinc-800 text-zinc-100 px-3 py-1.5 rounded-full text-xs shadow-xl border border-zinc-700/80 animate-in fade-in duration-200 pointer-events-none flex items-center space-x-1.5">
          <Check className="w-3.5 h-3.5 text-emerald-400" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* In-IDE Agent Settings Modal (preserves active IDE session without navigation) */}
      {isSettingsModalOpen && (
        <div className="absolute inset-0 z-[80] bg-[#0c0c0e]/95 backdrop-blur-sm flex flex-col overflow-hidden">
          <div className="h-10 px-3 flex items-center justify-between border-b border-zinc-800/80 bg-[#0e0e11] shrink-0">
            <div className="flex items-center space-x-2 text-xs font-semibold text-zinc-100">
              <Settings className="w-3.5 h-3.5 text-primary" />
              <span>Agent Settings</span>
            </div>
            <div className="flex items-center space-x-1.5">
              <button
                type="button"
                onClick={() => {
                  setIsSettingsModalOpen(false);
                  router.push('/dashboard/settings?tab=agent');
                }}
                title="Open Full Settings Page"
                className="px-2 py-1 rounded text-[10px] text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 inline-flex items-center space-x-1"
              >
                <span>Full Page</span>
                <ExternalLink className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => setIsSettingsModalOpen(false)}
                title="Close Agent Settings"
                className="p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-3.5">
            <AgentSettingsView
              compact
              initialSection={settingsSection}
              onProviderConfigChanged={handleProviderConfigChanged}
            />
          </div>
        </div>
      )}

      {/* Top Header */}
      <div className="h-10 px-3 flex items-center justify-between text-xs font-medium text-zinc-300 shrink-0 border-b border-zinc-800/80 bg-[#0e0e11] relative">
        {/* Left Side: Sidebar toggle, History, Search, Truncated/Editable Title */}
        <div className="flex items-center space-x-1.5 min-w-0 flex-1 mr-2">
          <button
            onClick={toggleSidebar}
            title="Toggle Primary Sidebar"
            className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors shrink-0"
          >
            <PanelLeft className="w-4 h-4" />
          </button>

          <div ref={historyRef} className="shrink-0">
            <button
              type="button"
              onClick={() => setIsHistoryOpen(!isHistoryOpen)}
              title="Conversation history"
              className={cn(
                'p-1 rounded transition-colors',
                isHistoryOpen
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200'
              )}
            >
              <History className="w-4 h-4" />
            </button>

            {isHistoryOpen && (
              <div
                data-testid="conversation-history-drawer"
                className="absolute left-2 right-2 top-10 max-h-96 flex flex-col bg-[#161619] border border-zinc-800 rounded-xl shadow-2xl z-50 text-xs overflow-hidden"
              >
                <div className="px-3 py-2 border-b border-zinc-800 flex items-center justify-between gap-2">
                  <span className="font-semibold text-zinc-200">Conversations</span>
                  <button
                    type="button"
                    onClick={() => setShowArchivedHistory(!showArchivedHistory)}
                    className="text-[10px] text-zinc-400 hover:text-zinc-200 underline"
                  >
                    {showArchivedHistory ? 'Hide Archived' : 'Show Archived'}
                  </button>
                </div>
                <div className="px-2.5 py-1.5 border-b border-zinc-800/80 bg-[#121215]">
                  <input
                    type="text"
                    data-testid="conversation-history-search"
                    value={historySearchQuery}
                    onChange={(e) => setHistorySearchQuery(e.target.value)}
                    placeholder="Filter conversations by title, message, or state..."
                    className="w-full px-2 py-1 rounded bg-zinc-900 border border-zinc-800 text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-primary"
                  />
                </div>
                <div className="overflow-y-auto p-1.5 space-y-1">
                  {conversations
                    .filter((c) => (showArchivedHistory ? true : !c.archived))
                    .filter((c) => {
                      const q = historySearchQuery.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        (c.title || '').toLowerCase().includes(q) ||
                        (c.worktreeBranch || '').toLowerCase().includes(q) ||
                        String(c.state || '').toLowerCase().includes(q) ||
                        c.displayMessages.some((m) => (m.content || '').toLowerCase().includes(q))
                      );
                    })
                    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
                    .map((conv) => (
                      <div
                        key={conv.id}
                        data-testid={`history-item-${conv.id}`}
                        className={cn(
                          'group rounded-lg px-2.5 py-2 flex items-center justify-between gap-2 cursor-pointer transition-colors',
                          conv.id === activeConversationId
                            ? 'bg-primary/15 border border-primary/30 text-zinc-100'
                            : 'hover:bg-zinc-800/70 text-zinc-300'
                        )}
                        onClick={() => {
                          selectConversation(conv.id);
                          setIsHistoryOpen(false);
                        }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center space-x-1">
                            {conv.pinned && <Pin className="w-3 h-3 text-amber-400 shrink-0" />}
                            {conv.forkedFromConversationId && (
                              <GitBranch className="w-3 h-3 text-sky-400 shrink-0" />
                            )}
                            <span className="font-medium truncate">{conv.title || 'New Chat'}</span>
                          </div>
                          <div className="text-[10px] text-zinc-500 flex items-center flex-wrap gap-1.5 mt-0.5">
                            <span>{conv.displayMessages.length} msgs</span>
                            <span>•</span>
                            <span
                              className={cn(
                                conv.state === AgentProtocol.AgentState.Failed && 'text-red-400',
                                conv.state === AgentProtocol.AgentState.AwaitingApproval && 'text-amber-400',
                                (conv.state === AgentProtocol.AgentState.ExecutingTool ||
                                  conv.state === AgentProtocol.AgentState.Planning ||
                                  conv.state === AgentProtocol.AgentState.Streaming) &&
                                  'text-sky-400',
                                conv.state === AgentProtocol.AgentState.Completed && 'text-emerald-400'
                              )}
                            >
                              {conv.state}
                            </span>
                            {conv.worktreeBranch && (
                              <span className="text-sky-300 font-mono truncate max-w-[110px]">
                                {conv.worktreeBranch}
                              </span>
                            )}
                            {conv.archived && <span className="text-zinc-400">• archived</span>}
                          </div>
                        </div>
                        <div className="flex items-center space-x-0.5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              togglePinConversation(conv.id);
                            }}
                            title={conv.pinned ? 'Unpin' : 'Pin'}
                            className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-amber-300"
                          >
                            <Pin className="w-3 h-3" />
                          </button>
                          {conv.archived && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                unarchiveConversation(conv.id);
                              }}
                              title="Unarchive conversation"
                              className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-emerald-300"
                            >
                              <Archive className="w-3 h-3" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              deleteConversation(conv.id);
                            }}
                            title="Delete conversation"
                            className="p-1 rounded hover:bg-zinc-700 text-zinc-400 hover:text-red-400"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  {conversations.filter((c) => (showArchivedHistory ? true : !c.archived))
                    .length === 0 && (
                    <div className="text-center text-zinc-500 py-6 text-[11px]">
                      No saved conversations yet.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <button
            onClick={() => setIsSearching(!isSearching)}
            title="Search conversation"
            className={cn(
              'p-1 rounded transition-colors shrink-0',
              isSearching
                ? 'bg-zinc-800 text-zinc-100'
                : 'hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200'
            )}
          >
            <Search className="w-4 h-4" />
          </button>

          {userTurns.length > 0 && (
            <div className="relative shrink-0">
              <button
                type="button"
                data-testid="conversation-turn-navigator-btn"
                onClick={() => setIsTurnNavOpen(!isTurnNavOpen)}
                title={`Jump to turn (${userTurns.length} turns)`}
                className={cn(
                  'p-1 rounded transition-colors',
                  isTurnNavOpen
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200'
                )}
              >
                <ListChecks className="w-4 h-4" />
              </button>
              {isTurnNavOpen && (
                <div
                  data-testid="conversation-turn-navigator"
                  className="absolute left-0 top-8 w-64 max-h-72 overflow-y-auto bg-[#161619] border border-zinc-800 rounded-xl shadow-2xl p-1.5 z-50 text-xs space-y-0.5"
                >
                  <div className="px-2 py-1 text-[10px] font-semibold text-zinc-400 uppercase tracking-wider">
                    Turn Navigator ({userTurns.length})
                  </div>
                  {userTurns.map((t, i) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => jumpToTurn(t.id)}
                      className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-zinc-800 text-zinc-300 hover:text-zinc-100 flex items-center gap-2"
                    >
                      <span className="text-[10px] font-mono text-primary shrink-0">#{i + 1}</span>
                      <span className="truncate text-[11px]">{t.content.trim().split('\n')[0]}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {isRenaming ? (
            <input
              type="text"
              value={titleInput}
              onChange={(e) => setTitleInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSaveRename();
                if (e.key === 'Escape') setIsRenaming(false);
              }}
              onBlur={handleSaveRename}
              className="bg-zinc-900 border border-zinc-700 text-zinc-100 px-2 py-0.5 rounded text-xs focus:outline-none focus:ring-1 focus:ring-primary w-full max-w-[180px]"
              autoFocus
            />
          ) : (
            <div className="flex items-center space-x-1 min-w-0">
              <span
                className="font-medium text-zinc-200 truncate max-w-[150px] text-xs cursor-pointer hover:text-zinc-100 transition-colors"
                title={fullTitle}
                onClick={handleStartRename}
              >
                {displayTitle}
              </span>
              {isPinned && <Pin className="w-3 h-3 text-amber-400/80 shrink-0" />}
            </div>
          )}
        </div>

        {/* Right Side: Three Dots Menu (⋮), New Chat (+), Close / Sidebar toggle */}
        <div className="flex items-center space-x-1 relative shrink-0">
          <div className="relative" ref={moreMenuRef}>
            <button
              onClick={() => {
                setIsMoreMenuOpen(!isMoreMenuOpen);
                setActiveSubmenu(null);
              }}
              title="More options"
              className={cn(
                'p-1 rounded transition-colors',
                isMoreMenuOpen
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200'
              )}
            >
              <MoreVertical className="w-4 h-4" />
            </button>

            {/* Exact Three Dots Menu matching User Uploaded Image */}
            {isMoreMenuOpen && (
              <div className="absolute right-0 top-8 w-44 bg-[#161619] border border-zinc-800 rounded-xl shadow-2xl py-1.5 z-50 text-xs text-zinc-200">
                {/* 1. Rename */}
                <button
                  onClick={handleStartRename}
                  className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center space-x-2.5 transition-colors cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Rename</span>
                </button>

                {/* 2. Pin */}
                <button
                  onClick={handleTogglePin}
                  className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center space-x-2.5 transition-colors cursor-pointer"
                >
                  <Pin className={cn('w-3.5 h-3.5', isPinned ? 'text-amber-400' : 'text-zinc-400')} />
                  <span>{isPinned ? 'Unpin' : 'Pin'}</span>
                </button>

                {/* 3. Archive */}
                <button
                  onClick={handleArchive}
                  className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center space-x-2.5 transition-colors cursor-pointer"
                >
                  <Archive className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Archive</span>
                </button>

                {/* 3b. Fork Conversation */}
                <button
                  data-testid="fork-conversation-btn"
                  onClick={handleForkCurrentWorkspace}
                  className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center space-x-2.5 transition-colors cursor-pointer"
                >
                  <GitBranch className="w-3.5 h-3.5 text-sky-400" />
                  <span>Fork Conversation</span>
                </button>

                {/* 3c. Fork into Git Worktree */}
                <button
                  data-testid="fork-worktree-btn"
                  disabled={isForkingWorktree}
                  onClick={() => void handleForkIntoWorktree()}
                  className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center space-x-2.5 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <FolderTree className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{isForkingWorktree ? 'Creating Worktree...' : 'Fork into Worktree'}</span>
                </button>

                {/* 3d. Compact Conversation (/compact) */}
                <button
                  data-testid="compact-conversation-btn"
                  onClick={() => {
                    setIsMoreMenuOpen(false);
                    const s = compactConversation(activeConversationId);
                    showToast(
                      s
                        ? `Compacted (${s.originalMessageCount} original turns preserved)`
                        : 'No messages to compact yet'
                    );
                  }}
                  className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center space-x-2.5 transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-purple-400" />
                  <span>Compact (/compact)</span>
                </button>

                {/* 3e. Side Question (Isolated) */}
                <button
                  data-testid="side-question-toggle-btn"
                  onClick={() => {
                    setIsMoreMenuOpen(false);
                    setIsSideQuestionOpen((prev) => !prev);
                  }}
                  className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center space-x-2.5 transition-colors cursor-pointer"
                >
                  <MessageSquare className="w-3.5 h-3.5 text-cyan-400" />
                  <span>{isSideQuestionOpen ? 'Close Side Question' : 'Side Question'}</span>
                </button>

                {/* Separator */}
                <div className="h-px bg-zinc-800 my-1 mx-1" />

                {/* 4. Split > with Submenu */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveSubmenu('split')}
                  onMouseLeave={() => setActiveSubmenu(null)}
                >
                  <button
                    onClick={() => setActiveSubmenu(activeSubmenu === 'split' ? null : 'split')}
                    className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center justify-between transition-colors cursor-pointer"
                  >
                    <div className="flex items-center space-x-2.5">
                      <Columns className="w-3.5 h-3.5 text-zinc-400" />
                      <span>Split</span>
                    </div>
                    <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
                  </button>

                  {/* Split Submenu */}
                  {activeSubmenu === 'split' && (
                    <div className="absolute right-full top-0 mr-1 w-36 bg-[#161619] border border-zinc-800 rounded-xl shadow-2xl py-1 text-xs">
                      <button
                        onClick={() => {
                          setSecondarySidebarOpen(true);
                          setIsMoreMenuOpen(false);
                          showToast('Split layout adjusted');
                        }}
                        className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 flex items-center space-x-2"
                      >
                        <PanelRight className="w-3.5 h-3.5 text-zinc-400" />
                        <span>Split Right</span>
                      </button>
                      <button
                        onClick={() => {
                          toggleBottomPanel();
                          setIsMoreMenuOpen(false);
                        }}
                        className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 flex items-center space-x-2"
                      >
                        <PanelBottom className="w-3.5 h-3.5 text-zinc-400" />
                        <span>Split Down</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* 5. Copy > with Submenu */}
                <div
                  className="relative"
                  onMouseEnter={() => setActiveSubmenu('copy')}
                  onMouseLeave={() => setActiveSubmenu(null)}
                >
                  <button
                    onClick={() => setActiveSubmenu(activeSubmenu === 'copy' ? null : 'copy')}
                    className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center justify-between transition-colors cursor-pointer"
                  >
                    <div className="flex items-center space-x-2.5">
                      <Copy className="w-3.5 h-3.5 text-zinc-400" />
                      <span>Copy</span>
                    </div>
                    <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
                  </button>

                  {/* Copy Submenu */}
                  {activeSubmenu === 'copy' && (
                    <div className="absolute right-full top-0 mr-1 w-44 bg-[#161619] border border-zinc-800 rounded-xl shadow-2xl py-1 text-xs">
                      <button
                        onClick={handleCopyConversation}
                        className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 flex items-center space-x-2"
                      >
                        <MessageSquare className="w-3.5 h-3.5 text-zinc-400" />
                        <span>Copy Conversation</span>
                      </button>
                      <button
                        onClick={handleCopyLastCode}
                        className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 flex items-center space-x-2"
                      >
                        <FileCode className="w-3.5 h-3.5 text-zinc-400" />
                        <span>Copy Code Blocks</span>
                      </button>
                      <button
                        onClick={handleCopyLatestResponse}
                        className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 flex items-center space-x-2"
                      >
                        <Terminal className="w-3.5 h-3.5 text-zinc-400" />
                        <span>Copy Latest Response</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Separator */}
                <div className="h-px bg-zinc-800 my-1 mx-1" />

                {/* 6. Settings */}
                <button
                  onClick={() => handleOpenSettings('providers')}
                  className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/80 hover:text-zinc-100 flex items-center space-x-2.5 transition-colors cursor-pointer"
                >
                  <Settings className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Agent Settings</span>
                </button>
              </div>
            )}
          </div>

          <button
            onClick={handleNewSession}
            title="New Conversation"
            className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            <Plus className="w-4 h-4" />
          </button>

          <button
            onClick={() => setSecondarySidebarOpen(false)}
            title="Close Secondary Sidebar"
            className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors"
          >
            <Columns className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* In-Panel Search Bar */}
      {isSearching && (
        <div className="px-3 py-1.5 border-b border-zinc-800/80 bg-zinc-900/80 flex items-center space-x-2 shrink-0">
          <Search className="w-3.5 h-3.5 text-zinc-500" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search in conversation..."
            className="w-full bg-transparent text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none"
            autoFocus
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="text-zinc-500 hover:text-zinc-300 text-xs p-0.5"
            >
              ✕
            </button>
          )}
        </div>
      )}

      {/* Fork Lineage Banner */}
      {forkedFromConversationId && (
        <div
          data-testid="fork-lineage-banner"
          className="px-3 py-1.5 border-b border-sky-900/50 bg-sky-950/25 flex items-center justify-between gap-2 text-[11px] text-sky-200 shrink-0"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <GitBranch className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            <span className="truncate">
              Forked from{' '}
              <button
                type="button"
                data-testid="fork-parent-link"
                onClick={() => selectConversation(forkedFromConversationId)}
                className="underline font-medium hover:text-white"
              >
                {forkedFromTitle || 'Original Conversation'}
              </button>
            </span>
          </div>
          {worktreeBranch && (
            <span
              title={worktreePath || worktreeBranch}
              className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-mono text-[10px] shrink-0"
            >
              {worktreeBranch}
            </span>
          )}
        </div>
      )}

      {/* Compacted Conversation Summary Card */}
      {compactedSummary && (
        <div
          data-testid="compacted-summary-card"
          className="mx-3 mt-2 rounded-xl border border-purple-800/50 bg-purple-950/20 p-2.5 text-[11px] text-purple-100 space-y-1 shrink-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-purple-300 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5" />
              Compacted Context Summary ({compactedSummary.originalMessageCount} original turns preserved)
            </span>
            {compactedSummary.checkpointId && (
              <span className="font-mono text-[10px] text-purple-300/80">
                CP:{compactedSummary.checkpointId.slice(0, 8)}
              </span>
            )}
          </div>
          <div className="text-zinc-200">
            <strong>Objective:</strong> {compactedSummary.objective}
          </div>
          {compactedSummary.filesChanged.length > 0 && (
            <div className="text-zinc-300 font-mono text-[10px]">
              Files: {compactedSummary.filesChanged.join(', ')}
            </div>
          )}
          {compactedSummary.outstandingTasks.length > 0 && (
            <div className="text-amber-200 text-[10px]">
              Outstanding: {compactedSummary.outstandingTasks.join(' · ')}
            </div>
          )}
        </div>
      )}

      {/* Isolated Side-Question Drawer */}
      {isSideQuestionOpen && (
        <div
          data-testid="side-question-drawer"
          className="mx-3 mt-2 rounded-xl border border-cyan-800/60 bg-cyan-950/20 p-2.5 text-[11px] space-y-2 shrink-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-cyan-300">
              Side Question (Isolated — does not modify main task or checkpoints)
            </span>
            <div className="flex items-center gap-2">
              {sideQuestionEntries.length > 0 && (
                <button
                  type="button"
                  onClick={clearSideQuestions}
                  className="text-[10px] text-zinc-400 hover:text-zinc-200 underline"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={() => setIsSideQuestionOpen(false)}
                className="text-[10px] text-cyan-300 hover:text-white underline"
              >
                Return to Main
              </button>
            </div>
          </div>
          {sideQuestionEntries.length > 0 && (
            <div className="max-h-32 overflow-y-auto space-y-1.5">
              {sideQuestionEntries.map((entry) => (
                <div key={entry.id} className="rounded bg-zinc-900/70 p-1.5 border border-zinc-800">
                  <div className="text-cyan-200 font-medium">Q: {entry.question}</div>
                  <div className="text-zinc-300 whitespace-pre-wrap mt-0.5">{entry.answer}</div>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              data-testid="side-question-input"
              value={sideQuestionInput}
              onChange={(e) => setSideQuestionInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleAskSideQuestion();
              }}
              placeholder="Ask a temporary side question..."
              className="flex-1 px-2 py-1 rounded bg-zinc-900 border border-zinc-700 text-zinc-100 text-[11px] outline-none focus:border-cyan-400"
            />
            <button
              type="button"
              onClick={handleAskSideQuestion}
              className="px-2.5 py-1 rounded bg-cyan-600 hover:bg-cyan-500 text-white text-[11px] font-medium"
            >
              Ask
            </button>
          </div>
        </div>
      )}

      {/* Screen Reader Live Region (Phase 3 Accessibility) */}
      {screenReaderMode && (
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="sr-live-region"
          className="sr-only"
        >
          {srAnnouncement}
        </div>
      )}

      {/* Main Messages Stream Area */}
      <div
        ref={messagesStreamRef}
        data-testid="chat-messages-stream"
        data-density={conversationDensity}
        data-width={conversationWidth}
        className={cn(
          'flex-1 overflow-y-auto px-4 select-text mx-auto w-full',
          conversationDensity === 'compact'
            ? 'py-2 space-y-2 text-[11px]'
            : conversationDensity === 'detailed'
              ? 'py-4 space-y-5 text-[13px]'
              : 'py-3 space-y-4 text-xs',
          conversationWidth === 'standard'
            ? 'max-w-3xl'
            : conversationWidth === 'wide'
              ? 'max-w-5xl'
              : 'max-w-none'
        )}
        onScroll={(event) => {
          const element = event.currentTarget;
          const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
          if (jumpingToLatestRef.current) {
            if (atBottom) {
              followingLatestRef.current = true;
              jumpingToLatestRef.current = false;
            }
          } else if (manualScrollInputRef.current) {
            followingLatestRef.current = atBottom;
            manualScrollInputRef.current = false;
          } else if (!atBottom) {
            followingLatestRef.current = false;
          }
          setShowJumpToLatest(!followingLatestRef.current);
        }}
        onWheel={() => {
          manualScrollInputRef.current = true;
          requestAnimationFrame(() => {
            const element = messagesStreamRef.current;
            if (!element) return;
            const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
            followingLatestRef.current = atBottom;
            manualScrollInputRef.current = false;
            setShowJumpToLatest(!atBottom);
          });
        }}
        onKeyDown={(event) => {
          if (!['Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
          manualScrollInputRef.current = true;
          requestAnimationFrame(() => {
            const element = messagesStreamRef.current;
            if (!element) return;
            const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
            followingLatestRef.current = atBottom;
            manualScrollInputRef.current = false;
            setShowJumpToLatest(!atBottom);
          });
        }}
        style={{ overflowAnchor: 'none' }}
      >
        <WorkspaceTrustBanner workspaceId={activeWorkspaceId} agentId={agentId || undefined} />
        {showWelcome ? (
          <EmptyWelcomeState onSelectPrompt={(p) => handleStart(p, true)} />
        ) : (
          <>
            {plan && plan.steps && plan.steps.length > 0 && <AgentPlanCard plan={plan} />}

            {[...filteredMessages.map((message, index) => ({
              kind: 'message' as const,
              time: message.timestamp,
              order: index,
              message,
              index,
            })), ...commandExecutionOrder.flatMap((id, index) => {
              const execution = commandExecutions[id];
              return execution ? [{ kind: 'command' as const, time: execution.startedAt, order: 100000 + index, execution }] : [];
            }), ...specialistActivities.map((activity, index) => ({
              kind: 'specialist' as const,
              time: activity.timestamp || 0,
              order: 200000 + index,
              activity,
            }))]
              .sort((a, b) => a.time - b.time || a.order - b.order)
              .map((item) => item.kind === 'message' ? (
                <div key={item.message.id} data-message-id={item.message.id}>
                  <MessageItem
                    message={item.message}
                    onCopy={handleCopyMessage}
                    isCopied={copiedId === item.message.id}
                    reaction={reactions[item.message.id]}
                    onReaction={(type) => handleToggleReaction(item.message.id, type)}
                    isActiveAssistant={isRunning && item.index === filteredMessages.length - 1 && item.message.role === 'assistant'}
                    activeToolName={activeToolName}
                  />
                </div>
              ) : item.kind === 'command' ? (
                <CommandExecutionCard
                  key={item.execution.commandId}
                  execution={item.execution}
                  onExtend={handleExtendCommand}
                  onCancel={handleCancelCommand}
                />
              ) : (
                <SpecialistActivityList key={`${item.activity.specialistName}-${item.order}`} activities={[item.activity]} />
              ))}

          </>
        )}

        {activeError && (
          <div className="p-3 bg-red-950/60 border border-red-800/80 rounded-xl text-xs text-red-200 flex items-start justify-between">
            <div className="flex items-start space-x-2">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <div className="space-y-1.5">
                <div className="font-semibold text-red-100">Unable to Complete Agent Task</div>
                <div className="text-[11px] text-red-200/90 break-words">{activeError}</div>
                <div className="flex flex-wrap gap-1.5">
                  {(activeError.includes('401') ||
                    activeError.toLowerCase().includes('session has expired')) && (
                    <button
                      type="button"
                      onClick={() => {
                        useAuthStore.getState().logout();
                        router.push('/login');
                      }}
                      className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-[11px] font-medium border border-zinc-700/70 transition-colors"
                    >
                      Sign In Again
                    </button>
                  )}
                  {(activeError.toLowerCase().includes('api key') ||
                    activeError.toLowerCase().includes('provider') ||
                    activeError.toLowerCase().includes('subscription') ||
                    activeError.toLowerCase().includes('quota') ||
                    activeError.includes('429') ||
                    activeError.includes('402')) && (
                    <button
                      type="button"
                      onClick={() => handleOpenSettings('providers')}
                      className="px-2.5 py-1 rounded-lg bg-primary/20 hover:bg-primary/30 text-primary text-[11px] font-medium border border-primary/40 transition-colors inline-flex items-center space-x-1"
                    >
                      <KeyRound className="w-3 h-3" />
                      <span>Manage Subscriptions & Providers</span>
                    </button>
                  )}
                  {(activeError.includes('429') ||
                    activeError.includes('402') ||
                    activeError.toLowerCase().includes('quota') ||
                    activeError.toLowerCase().includes('usage limit') ||
                    activeError.toLowerCase().includes('rate limit')) &&
                    (() => {
                      const installedLocal = localSnapshot?.models.find(
                        (m) => m.installState === 'installed'
                      );
                      if (!installedLocal) return null;
                      return (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedProvider('local');
                            setSelectedModel(installedLocal.entry.id);
                            setErrorMessage(null);
                            setError(null);
                            void modelManager
                              .loadModel(installedLocal.entry.id)
                              .then(() => refreshLocalModels());
                          }}
                          className="px-2.5 py-1 rounded-lg bg-emerald-950/70 hover:bg-emerald-900/70 text-emerald-200 text-[11px] font-medium border border-emerald-700/60 transition-colors inline-flex items-center space-x-1"
                        >
                          <HardDrive className="w-3 h-3" />
                          <span>Switch to Local ({installedLocal.entry.name})</span>
                        </button>
                      );
                    })()}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setError(null);
              }}
              className="text-red-400 hover:text-red-200 ml-2 p-0.5 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {!showWelcome && state === AgentProtocol.AgentState.AwaitingApproval && (
          <ApprovalBanner onApprove={handleApproveTool} />
        )}

        {!showWelcome &&
          (() => {
            const matchedCheckpoint =
              activeCheckpoint ||
              (agentId
                ? runCheckpoints.find((cp) => cp.agentId === agentId || cp.checkpointId === agentId)
                : undefined);
            if (!matchedCheckpoint) return null;
            return (
              <CheckpointDiffReviewCard
                checkpoint={matchedCheckpoint}
                workspaceId={activeWorkspaceId}
                defaultExpanded={
                  matchedCheckpoint.status !== 'active' && matchedCheckpoint.changes.length > 0
                }
              />
            );
          })()}

        {!showWelcome && retryingInfo && isRunning && (
          <div
            data-testid="provider-retry-banner"
            className="flex flex-wrap items-center justify-between gap-2 text-[11px] px-3 py-2 rounded-xl border border-amber-800/70 bg-amber-950/30 text-amber-200"
          >
            <span>
              Recovering from temporary {retryingInfo.category} error (attempt {retryingInfo.attempt}/
              {retryingInfo.maxAttempts})...
            </span>
            <button
              type="button"
              onClick={handleCancel}
              className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[10px] font-medium"
            >
              Cancel Recovery
            </button>
          </div>
        )}

        {!showWelcome && (
          <AgentStatus
            state={state}
            statusReason={statusReason}
            activeToolName={activeToolName}
            onCancel={handleCancel}
          />
        )}

        {!showWelcome && orchestrationRun && (
          <div
            data-testid="chat-orchestration-card"
            className="rounded-xl border border-zinc-800/80 bg-zinc-900/60 p-2.5 text-[11px] space-y-2 text-zinc-200"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="font-semibold text-zinc-100">
                Multi-Agent Run:{' '}
                <span className="uppercase text-[10px] text-primary">
                  {orchestrationRun.phase.replace('_', ' ')}
                </span>
              </span>
              <span className="text-[10px] text-zinc-400">
                {orchestrationRun.subtasks.filter((s) => s.status === 'completed').length}/
                {orchestrationRun.subtasks.length} specialists completed
              </span>
            </div>
            <div className="space-y-1">
              {orchestrationRun.subtasks.map((sub) => (
                <div
                  key={sub.id}
                  className="flex items-center justify-between gap-2 text-[10px] px-2 py-1 rounded bg-zinc-950/60 border border-zinc-800/70"
                >
                  <span className="truncate">
                    <span className="text-zinc-400">[{sub.role}]</span> {sub.title}
                  </span>
                  <span
                    className={`shrink-0 uppercase text-[9px] font-semibold ${
                      sub.status === 'completed'
                        ? 'text-emerald-400'
                        : sub.status === 'failed'
                          ? 'text-red-400'
                          : sub.status === 'interrupted' || sub.status === 'cancelled'
                            ? 'text-amber-400'
                            : 'text-zinc-400'
                    }`}
                  >
                    {sub.status}
                  </span>
                </div>
              ))}
            </div>
            {(orchestrationRun.interruptionReason || orchestrationRun.error) && (
              <div className="text-[10px] text-amber-300 leading-relaxed">
                {orchestrationRun.interruptionReason || orchestrationRun.error}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              {orchestrationRun.resumable &&
                ['paused', 'partially_completed', 'failed', 'cancelled'].includes(
                  orchestrationRun.phase
                ) &&
                agentManager?.isAvailable() && (
                  <button
                    type="button"
                    data-testid="chat-resume-orchestration-btn"
                    onClick={() => {
                      void agentManager
                        .resumeOrchestration({
                          runId: orchestrationRun.runId,
                          workspaceId: orchestrationRun.workspaceId,
                        })
                        .catch((err: any) => setError(err?.message || 'Resume failed'));
                    }}
                    className="px-2.5 py-1 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-[10px] font-medium"
                  >
                    Resume Orchestration
                  </button>
                )}
            </div>
          </div>
        )}

        {!showWelcome &&
          !isRunning &&
          resumable &&
          agentId &&
          (state === AgentProtocol.AgentState.Failed ||
            state === AgentProtocol.AgentState.Cancelled) && (
            <div
              data-testid="task-recovery-banner"
              className="rounded-xl border border-amber-800/70 bg-amber-950/25 p-2.5 text-[11px] space-y-2 text-amber-100"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-semibold text-amber-300">
                  {stopReason === 'iteration_limit'
                    ? 'Iteration Limit Reached'
                    : stopReason === 'partial_completed'
                      ? 'Task Partially Completed'
                      : stopReason === 'cancelled'
                        ? 'Task Interrupted / Cancelled'
                        : 'Task Paused After Recoverable Failure'}
                </span>
                <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-300">
                  Continuation {continuationCount}/{maxContinuations}
                </span>
              </div>
              {statusReason && (
                <div className="text-[10px] text-zinc-300 leading-relaxed">{statusReason}</div>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleResumeCurrentTask()}
                  className="px-2.5 py-1 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-[10px] font-medium transition-colors"
                >
                  {stopReason === 'iteration_limit' ? 'Continue Task' : 'Resume Task'}
                </button>
                <button
                  type="button"
                  onClick={handleNewSession}
                  className="px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[10px] font-medium transition-colors"
                >
                  Start Fresh
                </button>
              </div>
            </div>
          )}

        {!showWelcome &&
          !isRunning &&
          !activeError &&
          (state === AgentProtocol.AgentState.Completed ||
            state === AgentProtocol.AgentState.Cancelled) && (
            <div className="flex items-center justify-between text-[11px] px-3 py-1.5 rounded-xl border border-zinc-800/80 bg-zinc-900/40 text-zinc-400">
              <div className="flex items-center space-x-1.5">
                {state === AgentProtocol.AgentState.Completed ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <XCircle className="w-3.5 h-3.5 text-zinc-400" />
                )}
                <span>
                  {state === AgentProtocol.AgentState.Completed
                    ? 'Task completed'
                    : statusReason || 'Execution stopped'}
                </span>
              </div>
              <button
                type="button"
                onClick={handleNewSession}
                className="text-zinc-400 hover:text-zinc-200 text-[10px] font-medium"
              >
                New Chat
              </button>
            </div>
          )}
        {showJumpToLatest && (
          <button
            type="button"
            data-testid="jump-to-latest"
            onClick={() => {
              followingLatestRef.current = true;
              manualScrollInputRef.current = false;
              jumpingToLatestRef.current = true;
              messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
              setShowJumpToLatest(false);
              requestAnimationFrame(() => {
                const element = messagesStreamRef.current;
                if (element && element.scrollHeight - element.scrollTop - element.clientHeight < 64) {
                  jumpingToLatestRef.current = false;
                  followingLatestRef.current = true;
                  setShowJumpToLatest(false);
                }
              });
            }}
            className="sticky bottom-2 mx-auto block rounded-full border border-cyan-500/40 bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-cyan-200 shadow-lg hover:bg-zinc-800"
          >Jump to latest</button>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Floating Bottom Composer */}
      <div className="p-3 bg-[#0c0c0e] shrink-0 space-y-2">
        {/* Phase 2: Agent Message Queue Tray */}
        {queuedMessages.filter((q) => q.status !== 'sent').length > 0 && (
          <div
            data-testid="agent-message-queue-tray"
            className="rounded-xl border border-cyan-500/25 bg-[#12141a] p-2.5 space-y-2 shadow-lg"
          >
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-1.5 text-cyan-300 font-semibold">
                <Layers className="w-3.5 h-3.5" />
                <span>
                  Queued Messages ({queuedMessages.filter((q) => q.status !== 'sent').length})
                </span>
                <span className="px-1.5 py-0.5 rounded-full text-[9px] font-medium bg-cyan-500/15 text-cyan-200 border border-cyan-500/25">
                  {queueDeliveryMode === 'auto'
                    ? queueCombineMode === 'combined'
                      ? 'Auto · Combine'
                      : 'Auto · Sequential'
                    : 'Manual'}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {!isRunning &&
                  queuedMessages.some((q) => q.status === 'queued' || q.status === 'failed') && (
                    <button
                      type="button"
                      data-testid="queue-send-next-btn"
                      onClick={() => deliverNextQueuedBatch(queueCombineMode === 'combined')}
                      className="px-2 py-0.5 rounded-full bg-cyan-600 hover:bg-cyan-500 text-white text-[10px] font-medium flex items-center gap-1"
                    >
                      <Send className="w-2.5 h-2.5" />
                      <span>{queueCombineMode === 'combined' ? 'Send All' : 'Send Next'}</span>
                    </button>
                  )}
                {confirmClearQueue ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      data-testid="queue-clear-confirm-btn"
                      onClick={() => {
                        clearMessageQueue();
                        setConfirmClearQueue(false);
                      }}
                      className="px-2 py-0.5 rounded-full bg-red-600 hover:bg-red-500 text-white text-[10px] font-medium"
                    >
                      Confirm Clear
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearQueue(false)}
                      className="px-1.5 py-0.5 rounded-full bg-zinc-800 text-zinc-300 text-[10px]"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-testid="queue-clear-btn"
                    onClick={() => setConfirmClearQueue(true)}
                    className="px-1.5 py-0.5 rounded-full text-zinc-400 hover:text-red-300 hover:bg-zinc-800 text-[10px]"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-0.5">
              {queuedMessages
                .filter((q) => q.status !== 'sent')
                .map((item, idx, visibleList) => (
                  <div
                    key={item.id}
                    data-testid={`queued-message-item-${idx}`}
                    className="rounded-lg border border-zinc-800/80 bg-zinc-900/70 px-2.5 py-1.5 flex items-start justify-between gap-2 text-[11px]"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        <span className="font-mono text-[9px] text-zinc-500">#{idx + 1}</span>
                        <span
                          className={cn(
                            'px-1.5 py-0.2 rounded-full text-[9px] font-medium border',
                            item.status === 'sending'
                              ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                              : item.status === 'failed'
                                ? 'bg-red-500/15 text-red-300 border-red-500/30'
                                : 'bg-zinc-800 text-zinc-300 border-zinc-700'
                          )}
                        >
                          {item.status === 'sending'
                            ? 'Sending'
                            : item.status === 'failed'
                              ? 'Failed'
                              : 'Queued'}
                        </span>
                      </div>
                      {editingQueueId === item.id ? (
                        <div className="flex items-center gap-1 mt-1">
                          <input
                            type="text"
                            data-testid="queue-edit-input"
                            value={editingQueueText}
                            onChange={(e) => setEditingQueueText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                editQueuedMessage(item.id, editingQueueText);
                                setEditingQueueId(null);
                              } else if (e.key === 'Escape') {
                                setEditingQueueId(null);
                              }
                            }}
                            className="flex-1 px-2 py-0.5 rounded bg-zinc-950 border border-cyan-500/50 text-zinc-100 text-[11px] outline-none"
                            autoFocus
                          />
                          <button
                            type="button"
                            data-testid="queue-edit-save-btn"
                            onClick={() => {
                              editQueuedMessage(item.id, editingQueueText);
                              setEditingQueueId(null);
                            }}
                            className="px-2 py-0.5 rounded bg-cyan-600 text-white text-[10px]"
                          >
                            Save
                          </button>
                        </div>
                      ) : (
                        <p className="text-zinc-200 whitespace-pre-wrap break-words line-clamp-2">
                          {item.content}
                        </p>
                      )}
                    </div>

                    {item.status !== 'sending' && editingQueueId !== item.id && (
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveQueuedMessage(item.id, 'up')}
                          title="Move up"
                          className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 disabled:opacity-30"
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === visibleList.length - 1}
                          onClick={() => moveQueuedMessage(item.id, 'down')}
                          title="Move down"
                          className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 disabled:opacity-30"
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          data-testid={`queue-edit-btn-${idx}`}
                          onClick={() => {
                            setEditingQueueId(item.id);
                            setEditingQueueText(item.content);
                          }}
                          title="Edit queued message"
                          className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          data-testid={`queue-remove-btn-${idx}`}
                          onClick={() => removeQueuedMessage(item.id)}
                          title="Remove queued message"
                          className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-red-300"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
            </div>
          </div>
        )}

        <div className="relative rounded-2xl border border-zinc-800 bg-[#161619] shadow-xl p-3 focus-within:border-cyan-500/40 transition-colors">
          {/* @ Workspace File Mention Autocomplete */}
          {mentionQuery !== null && mentionMatches.length > 0 && (
            <div className="absolute left-2 right-2 bottom-full mb-1.5 bg-zinc-900 border border-zinc-800 rounded-xl shadow-2xl p-1 z-50 max-h-48 overflow-y-auto text-xs space-y-0.5">
              <div className="px-2 py-0.5 text-[10px] font-semibold text-zinc-500 uppercase">
                Mention Workspace File
              </div>
              {mentionMatches.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => handleInsertMention(f.path)}
                  className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center justify-between text-zinc-200"
                >
                  <span className="font-mono text-[11px] truncate">{f.path}</span>
                  <span className="text-[10px] text-zinc-500 ml-2 shrink-0">{f.name}</span>
                </button>
              ))}
            </div>
          )}

          {/* / Slash Command Menu */}
          {slashQuery !== null && slashMatches.length > 0 && (
            <div className="absolute left-2 right-2 bottom-full mb-1.5 bg-zinc-900 border border-zinc-800 rounded-xl shadow-2xl p-1 z-50 max-h-48 overflow-y-auto text-xs space-y-0.5">
              <div className="px-2 py-0.5 text-[10px] font-semibold text-zinc-500 uppercase">
                Quick Actions
              </div>
              {slashMatches.map((item) => (
                <button
                  key={item.command}
                  type="button"
                  onClick={() => handleExecuteSlashAction(item)}
                  className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-zinc-800 flex items-center justify-between text-zinc-200"
                >
                  <span className="font-mono text-primary font-semibold">{item.command}</span>
                  <span className="text-[11px] text-zinc-400 truncate ml-2">{item.label}</span>
                </button>
              ))}
            </div>
          )}

          <textarea
            ref={composerRef}
            value={promptText}
            onChange={(e) => handleComposerChange(e.target.value, e.target.selectionStart ?? 0)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              const isCtrlOrMetaEnter = e.key === 'Enter' && (e.ctrlKey || e.metaKey);
              const isPlainEnter = e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey;
              const shouldSend =
                sendShortcut === 'ctrl_enter' ? isCtrlOrMetaEnter : isPlainEnter;
              if (shouldSend) {
                e.preventDefault();
                if (slashQuery !== null && slashMatches.length > 0) {
                  handleExecuteSlashAction(slashMatches[0]);
                  return;
                }
                if (mentionQuery !== null && mentionMatches.length > 0) {
                  handleInsertMention(mentionMatches[0].path);
                  return;
                }
                handleSubmitPrompt();
              }
            }}
            placeholder={
              isRunning
                ? `Agent is running — type to queue a follow-up (${sendShortcut === 'ctrl_enter' ? 'Ctrl+Enter' : 'Enter'})...`
                : `Ask anything, @ to mention files, / for actions (${sendShortcut === 'ctrl_enter' ? 'Ctrl+Enter to send' : 'Enter to send'})...`
            }
            aria-label="Agent message composer"
            rows={1}
            className="w-full bg-transparent text-zinc-100 placeholder:text-zinc-500 text-xs focus:outline-none resize-none no-scrollbar min-h-[44px] max-h-[160px] leading-relaxed"
            id="agent-composer-textarea"
          />

          {/* Bottom Toolbar Row inside Composer Card */}
          <div className="flex items-center justify-between gap-1.5 pt-2 border-t border-zinc-800/40 min-w-0">
            <div className="flex items-center space-x-1.5 relative min-w-0 flex-1">
              {/* Plus Button for Context / Quick Actions */}
              <div className="relative shrink-0" ref={quickMenuRef}>
                <button
                  type="button"
                  onClick={() => setIsQuickMenuOpen(!isQuickMenuOpen)}
                  className="p-1 rounded-md text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/60 transition-colors"
                  title="Quick actions & context"
                >
                  <Plus className="w-4 h-4" />
                </button>

                {isQuickMenuOpen && (
                  <div className="absolute left-0 bottom-8 w-60 bg-zinc-900 border border-zinc-800 rounded-xl shadow-2xl p-1 z-50 text-xs space-y-0.5">
                    <button
                      onClick={() => {
                        handleStart(
                          'Inspect repository structure and summarize architecture and entry points.',
                          true
                        );
                        setIsQuickMenuOpen(false);
                      }}
                      className="w-full text-left p-2 hover:bg-zinc-800 rounded-lg text-zinc-200 flex items-center space-x-2"
                    >
                      <FolderTree className="w-3.5 h-3.5 text-primary" />
                      <span>Inspect Repository Structure</span>
                    </button>
                    <button
                      onClick={() => {
                        handleStart(
                          'Run typecheck and test suite, diagnose errors and fix them.',
                          true
                        );
                        setIsQuickMenuOpen(false);
                      }}
                      className="w-full text-left p-2 hover:bg-zinc-800 rounded-lg text-zinc-200 flex items-center space-x-2"
                    >
                      <Wrench className="w-3.5 h-3.5 text-primary" />
                      <span>Diagnose & Fix Errors</span>
                    </button>
                    <button
                      onClick={() => {
                        handleStart(
                          'Plan and implement enhancements delegating to specialists for review.',
                          true
                        );
                        setIsQuickMenuOpen(false);
                      }}
                      className="w-full text-left p-2 hover:bg-zinc-800 rounded-lg text-zinc-200 flex items-center space-x-2"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-primary" />
                      <span>Implement Feature with Specialists</span>
                    </button>
                    <button
                      onClick={() => {
                        handleStart(
                          'Review git status, unstaged diffs, and pending modifications.',
                          true
                        );
                        setIsQuickMenuOpen(false);
                      }}
                      className="w-full text-left p-2 hover:bg-zinc-800 rounded-lg text-zinc-200 flex items-center space-x-2"
                    >
                      <GitBranch className="w-3.5 h-3.5 text-primary" />
                      <span>Review Git Status & Diffs</span>
                    </button>
                  </div>
                )}
              </div>

              {/* Model Selector Pill */}
              <div className="relative min-w-0 flex-1 max-w-[165px]" ref={modelPickerRef}>
                <button
                  type="button"
                  onClick={() => setIsModelPickerOpen(!isModelPickerOpen)}
                  className="w-full flex items-center justify-between space-x-1 px-2.5 py-1 rounded-full bg-zinc-800/70 hover:bg-zinc-800 text-zinc-300 text-[11px] font-medium border border-zinc-700/50 transition-colors min-w-0"
                >
                  <span className="truncate">{displayModelName}</span>
                  <ChevronDown className="w-3 h-3 text-zinc-400 shrink-0" />
                </button>

                {/* Model Picker Popover - Pure model selection without manual API key entry */}
                {isModelPickerOpen && (
                  <div className="absolute left-0 bottom-8 w-72 max-h-[400px] overflow-y-auto bg-zinc-900 border border-zinc-800 rounded-xl shadow-2xl p-1.5 z-50 text-xs space-y-1.5">
                    <div className="flex items-center justify-between px-2 py-1 gap-1.5">
                      <span className="text-[10px] font-semibold text-zinc-500 uppercase">
                        Select AI Model
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void refreshProviderModels()}
                          disabled={providerConnectionsLoading}
                          title="Refresh available account models"
                          className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 disabled:opacity-50"
                        >
                          <RefreshCw className={cn('w-3 h-3', providerConnectionsLoading && 'animate-spin')} />
                        </button>
                        <span className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 font-medium">
                          {providerConnections.filter((c) => c.status === 'connected').length}/3 Cloud Connected
                        </span>
                      </div>
                    </div>

                    {/* Local Offline Models */}
                    <div className="space-y-0.5 pt-1 border-t border-zinc-800">
                      <div className="px-2 py-0.5 text-[10px] text-emerald-400 font-semibold flex items-center justify-between">
                        <span className="flex items-center space-x-1">
                          <HardDrive className="w-3 h-3" />
                          <span>Local Offline Models</span>
                        </span>
                        <span className="text-[9px] text-zinc-500">No cloud required</span>
                      </div>

                      {localSnapshot?.models.filter((m) => m.installState === 'installed').length ? (
                        localSnapshot.models
                          .filter((m) => m.installState === 'installed')
                          .map((m) => {
                            const isRunningLocal =
                              localSnapshot.runtime.loadedModelId === m.entry.id &&
                              localSnapshot.runtime.status === 'running';
                            const isSelected =
                              selectedProvider === 'local' && selectedModel === m.entry.id;
                            return (
                              <button
                                key={m.entry.id}
                                onClick={() => {
                                  hasManuallySelectedModelRef.current = true;
                                  setSelectedProvider('local');
                                  setSelectedModel(m.entry.id);
                                  setIsModelPickerOpen(false);
                                  if (!isRunningLocal) {
                                    void modelManager.loadModel(m.entry.id).then(() => refreshLocalModels());
                                  }
                                }}
                                className={cn(
                                  'w-full text-left px-2 py-1.5 rounded-md text-[11px] transition-colors flex items-center justify-between gap-1',
                                  isSelected
                                    ? 'bg-primary/20 text-primary font-medium'
                                    : 'text-zinc-300 hover:bg-zinc-800'
                                )}
                              >
                                <div className="min-w-0">
                                  <div className="truncate">{m.entry.name}</div>
                                  <div className="text-[9px] text-zinc-500">
                                    {m.entry.quantization} ·{' '}
                                    {(m.entry.downloadSizeBytes / 1024 ** 3).toFixed(1)} GB ·{' '}
                                    {isRunningLocal ? 'Running locally' : 'Installed'}
                                  </div>
                                </div>
                                {isSelected && <Check className="w-3 h-3 text-primary shrink-0" />}
                              </button>
                            );
                          })
                      ) : (
                        <div className="px-2 py-1 text-[10px] text-zinc-500">
                          No offline models installed yet.
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setIsModelPickerOpen(false);
                          setMarketplaceOpen(true);
                        }}
                        className="w-full text-left px-2 py-1.5 rounded-md text-[11px] text-emerald-300 hover:bg-zinc-800 flex items-center space-x-1.5 font-medium"
                      >
                        <Store className="w-3 h-3" />
                        <span>Browse Model Marketplace...</span>
                      </button>
                    </div>

                    {/* Cloud Models — Verified Account / Subscription / API Key Only */}
                    {(
                      [
                        { key: 'gemini', label: 'Google Gemini' },
                        { key: 'anthropic', label: 'Anthropic Claude' },
                        { key: 'openai', label: 'OpenAI' },
                      ] as const
                    ).map(({ key, label }) => {
                      const conn = providerConnections.find((c) => c.providerType === key);
                      const executableReady = Boolean(
                        conn?.status === 'connected' && conn.availableModels.length > 0
                      );
                      const isOAuthAccount =
                        conn?.authMethod === 'chatgpt_oauth' ||
                        conn?.authMethod === 'google_cloud_adc' ||
                        conn?.authMethod === 'google_ai_oauth';
                      const routeBadge =
                        conn?.status === 'connected'
                          ? isOAuthAccount
                            ? conn.verificationState?.gcpProjectVerified && conn.projectId
                              ? `GCP OAuth · ${conn.projectId}`
                              : conn.projectId
                                ? `OAuth · ${conn.projectId}`
                                : 'Account OAuth'
                            : 'API Key'
                          : conn?.status === 'usage_limit_reached'
                            ? 'Quota Exhausted'
                            : conn?.status === 'unsupported_subscription_auth'
                              ? conn.subscription?.tierDisplayName || 'Restricted'
                              : conn?.status === 'auth_expired'
                                ? 'Re-auth Required'
                                : 'Not Verified';

                      const modelsToShow =
                        executableReady && conn?.availableModels?.length
                          ? conn.availableModels.slice(0, 25)
                          : [];
                      const unavailableMeta =
                        conn?.discoveredModelsMeta
                          ? conn.discoveredModelsMeta.filter((dm) => !dm.available).slice(0, 4)
                          : [];

                      return (
                        <div key={key} className="space-y-0.5 pt-1 border-t border-zinc-800">
                          <div className="px-2 py-0.5 text-[10px] text-zinc-400 font-semibold flex items-center justify-between gap-1">
                            <span className="truncate">{label}</span>
                            <span
                              className={cn(
                                'text-[9px] px-1 rounded border shrink-0 max-w-[130px] truncate',
                                executableReady
                                  ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/50'
                                  : conn?.status === 'usage_limit_reached' || conn?.status === 'unsupported_subscription_auth' || conn?.status === 'auth_expired'
                                    ? 'bg-amber-950/60 text-amber-300 border-amber-800/50'
                                    : 'bg-zinc-900 text-zinc-500 border-zinc-800'
                              )}
                            >
                              {routeBadge}
                            </span>
                          </div>
                          {modelsToShow.length > 0 ? (
                            <>
                              {conn?.usage?.summaryText && (
                                <div className="px-2 py-0.5 text-[9px] text-zinc-500 truncate" title={conn.usage.summaryText}>
                                  {conn.verificationState?.gcpProjectVerified ? 'Cloud Quota' : 'Quota'}:{' '}
                                  {conn.usage.quotaGroups?.[0]
                                    ? conn.usage.quotaGroups[0].remaining !== undefined
                                      ? `${conn.usage.quotaGroups[0].remaining}/${conn.usage.quotaGroups[0].limit} (${conn.usage.quotaGroups[0].windowLabel || 'quota'})`
                                      : `Limit ${conn.usage.quotaGroups[0].limit} (${conn.usage.quotaGroups[0].windowLabel || 'quota'})`
                                    : conn.usage.syncStatus === 'exhausted'
                                      ? 'Exhausted'
                                      : 'Unexposed by provider'}
                                </div>
                              )}
                              {modelsToShow.map((m) => {
                                const isSelected = selectedProvider === key && selectedModel === m;
                                const meta = conn?.discoveredModelsMeta?.find((dm) => dm.id === m);
                                const friendly = meta?.displayName || MODEL_FRIENDLY_NAMES[m] || m;
                                const isModelExhausted = Boolean(meta?.quotaExhausted);
                                return (
                                  <button
                                    key={m}
                                    type="button"
                                    disabled={isModelExhausted}
                                    onClick={() => {
                                      if (isModelExhausted) return;
                                      hasManuallySelectedModelRef.current = true;
                                      setSelectedProvider(key);
                                      setSelectedModel(m);
                                      setIsModelPickerOpen(false);
                                    }}
                                    title={
                                      isModelExhausted
                                        ? `${meta?.restrictionReason || 'Quota exhausted'}${meta?.quotaResetAt ? ` (resets ${meta.quotaResetAt})` : ''}`
                                        : meta?.description ||
                                          `Verified via ${routeBadge} (${conn?.subscription?.tierDisplayName || label})`
                                    }
                                    className={cn(
                                      'w-full text-left px-2 py-1 rounded-md text-[11px] transition-colors flex items-center justify-between gap-1',
                                      isModelExhausted
                                        ? 'text-amber-300/60 bg-amber-950/15 cursor-not-allowed'
                                        : isSelected
                                          ? 'bg-primary/20 text-primary font-medium'
                                          : 'text-zinc-300 hover:bg-zinc-800'
                                    )}
                                  >
                                    <div className="min-w-0">
                                      <div className="truncate">{friendly}</div>
                                      {isModelExhausted ? (
                                        <div className="text-[9px] text-amber-400 truncate">
                                          Quota exhausted{meta?.quotaResetAt ? ` · resets ${new Date(meta.quotaResetAt).toLocaleTimeString()}` : ''}
                                        </div>
                                      ) : meta?.inputTokenLimit ? (
                                        <div className="text-[9px] text-zinc-500 truncate">
                                          {Math.round(meta.inputTokenLimit / 1000)}k context
                                        </div>
                                      ) : null}
                                    </div>
                                    <span className="flex items-center space-x-1 shrink-0">
                                      {isModelExhausted ? (
                                        <Lock className="w-2.5 h-2.5 text-amber-400" />
                                      ) : isSelected ? (
                                        <Check className="w-3 h-3 text-primary" />
                                      ) : null}
                                    </span>
                                  </button>
                                );
                              })}
                              {unavailableMeta.map((um) => (
                                <div
                                  key={um.id}
                                  title={um.unavailableReason || 'Restricted or unsupported for chat execution'}
                                  className="w-full text-left px-2 py-1 rounded-md text-[10px] text-zinc-600 flex items-center justify-between gap-1 cursor-not-allowed"
                                >
                                  <span className="truncate">{um.displayName}</span>
                                  <span className="text-[8px] px-1 rounded border border-zinc-800 bg-zinc-950 text-zinc-500 shrink-0">
                                    Unavailable
                                  </span>
                                </div>
                              ))}
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setIsModelPickerOpen(false);
                                handleOpenSettings('providers');
                              }}
                              className="w-full text-left px-2 py-1 rounded-md text-[10px] text-zinc-400 hover:bg-zinc-800/80 flex items-center justify-between gap-1"
                            >
                              <span className="truncate">
                                {conn?.status === 'unsupported_subscription_auth'
                                  ? `${conn.subscription?.tierDisplayName || label}: Connect GCP Project or API Key`
                                  : conn?.status === 'usage_limit_reached'
                                    ? 'Quota exhausted — wait for reset or switch provider'
                                    : conn?.status === 'auth_expired'
                                      ? `Reconnect ${label} session...`
                                      : `Connect ${label} Account or API Key...`}
                              </span>
                              <KeyRound className="w-2.5 h-2.5 shrink-0 text-zinc-500" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {/* Configure Subscriptions & Providers Link */}
                    <div className="pt-1 border-t border-zinc-800">
                      <button
                        type="button"
                        onClick={() => handleOpenSettings('providers')}
                        className="w-full text-left px-2 py-1.5 rounded-md text-[11px] text-primary hover:bg-zinc-800 flex items-center justify-between font-medium"
                      >
                        <span className="flex items-center space-x-1.5">
                          <KeyRound className="w-3 h-3" />
                          <span>Subscriptions & Providers</span>
                        </span>
                        {(() => {
                          const activeConn = providerConnections.find(
                            (c) => c.providerType === selectedProvider
                          );
                          const ready =
                            selectedProvider === 'local' ||
                            Boolean(activeConn?.status === 'connected' && activeConn.availableModels.length > 0);
                          return (
                            <span
                              className={cn(
                                'text-[9px] px-1.5 py-0.5 rounded',
                                ready
                                  ? 'bg-emerald-950 text-emerald-300'
                                  : 'bg-amber-950 text-amber-300'
                              )}
                            >
                              {selectedProvider === 'local'
                                ? 'Local'
                                : activeConn?.status === 'connected'
                                  ? activeConn.authMethod === 'chatgpt_oauth' ||
                                      activeConn.authMethod === 'google_cloud_adc' ||
                                      activeConn.authMethod === 'google_ai_oauth'
                                    ? 'Account OAuth'
                                    : 'API Ready'
                                  : ready
                                    ? 'Ready'
                                    : 'Setup needed'}
                            </span>
                          );
                        })()}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => setMultiAgentMode((v) => !v)}
                title="Multi-Agent Autonomous Orchestration (Architect, Researcher, Developer, Tester)"
                className={cn(
                  'px-2 py-1 rounded-full text-[10px] font-medium border transition-colors shrink-0',
                  multiAgentMode
                    ? 'bg-primary/20 text-primary border-primary/40'
                    : 'bg-zinc-900/70 text-zinc-400 border-zinc-800 hover:text-zinc-200'
                )}
              >
                {multiAgentMode ? 'Multi-Agent: ON' : 'Multi-Agent'}
              </button>
            </div>

            {/* Context & Quota Indicator Pill + Send / Queue / Stop Controls */}
            <div className="flex items-center gap-1.5 shrink-0">
              {(() => {
                const estTokens = Math.max(
                  0,
                  Math.round(
                    displayMessages.reduce((sum, m) => sum + (m.content?.length || 0), 0) / 4
                  )
                );
                const modelMeta = selectedCloudConn?.discoveredModelsMeta?.find(
                  (m) => m.id === selectedModel
                );
                const ctxLimit = modelMeta?.inputTokenLimit || 0;
                const ctxLabel =
                  ctxLimit > 0
                    ? `${(estTokens / 1000).toFixed(1)}k/${Math.round(ctxLimit / 1000)}k`
                    : `${(estTokens / 1000).toFixed(1)}k tok`;
                const quotaStatus =
                  selectedProvider === 'local'
                    ? 'Local'
                    : selectedCloudConn?.status === 'connected'
                      ? selectedCloudConn.usage?.quotaGroups?.length
                        ? 'Live Quota'
                        : 'Live API'
                      : 'No quota';
                return (
                  <button
                    type="button"
                    data-testid="composer-context-quota-pill"
                    onClick={() => handleOpenSettings('providers')}
                    title={`Estimated context: ~${estTokens.toLocaleString()} tokens${ctxLimit ? ` of ${ctxLimit.toLocaleString()} limit` : ''}. Quota: ${quotaStatus}. Click for Models & Usage.`}
                    className="hidden sm:flex items-center gap-1 px-2 py-0.5 rounded-full bg-zinc-900/80 hover:bg-zinc-800 border border-zinc-800 text-[10px] text-zinc-400 hover:text-zinc-200 transition-colors"
                  >
                    <Gauge className="w-3 h-3 text-cyan-400/80" />
                    <span className="font-mono">{ctxLabel}</span>
                    <span className="text-zinc-600">·</span>
                    <span>{quotaStatus}</span>
                  </button>
                );
              })()}

              {isRunning && promptText.trim() && (
                <button
                  type="button"
                  data-testid="composer-queue-btn"
                  onClick={handleSubmitPrompt}
                  className="h-7 px-2.5 rounded-full bg-cyan-600 hover:bg-cyan-500 text-white text-[10px] font-semibold flex items-center gap-1 transition-colors shadow-sm shrink-0"
                  title={`Queue follow-up message (${sendShortcut === 'ctrl_enter' ? 'Ctrl+Enter' : 'Enter'})`}
                >
                  <Layers className="w-3 h-3" />
                  <span>Queue</span>
                </button>
              )}

              {isRunning ? (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="w-7 h-7 rounded-full bg-red-600/90 hover:bg-red-600 text-white flex items-center justify-center transition-colors shadow-sm shrink-0"
                  title="Stop generation"
                >
                  <Square className="w-3 h-3 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="composer-send-btn"
                  disabled={!promptText.trim()}
                  onClick={handleSubmitPrompt}
                  className="w-7 h-7 rounded-full bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-200 flex items-center justify-center transition-colors border border-zinc-700/60 shrink-0"
                  title={`Send message (${sendShortcut === 'ctrl_enter' ? 'Ctrl+Enter' : 'Enter'})`}
                >
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Syntax-highlighted code block matching reference image
// ---------------------------------------------------------------------------
function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.warn('Copy failed', err);
    }
  };

  const lines = code.split('\n');

  return (
    <div className="relative my-2.5 rounded-xl border border-zinc-800/90 bg-[#121215] p-3 text-xs font-mono group">
      <button
        onClick={handleCopy}
        className="absolute right-2 top-2 p-1 rounded hover:bg-zinc-800 text-zinc-500 hover:text-zinc-200 opacity-0 group-hover:opacity-100 transition-all"
        title="Copy code"
      >
        {copied ? (
          <Check className="w-3.5 h-3.5 text-emerald-400" />
        ) : (
          <Copy className="w-3.5 h-3.5" />
        )}
      </button>

      <pre className="overflow-x-auto no-scrollbar leading-relaxed">
        {lines.map((line, i) => {
          const colored = line
            .replace(/\b(setSelectedModel|setConfigFeedback|setTestFeedback)\b/g, '___FN_$1___')
            .replace(/\b(null|true|false|undefined|const|let|var)\b/g, '___KW_$1___')
            .replace(/\b(defModel)\b/g, '___ID_$1___');

          const segments = colored.split(/(___FN_[^_]+___|___KW_[^_]+___|___ID_[^_]+___)/g);

          return (
            <div key={i}>
              {segments.map((seg, sIdx) => {
                if (seg.startsWith('___FN_')) {
                  return (
                    <span key={sIdx} className="text-amber-300 font-semibold">
                      {seg.slice(6, -3)}
                    </span>
                  );
                }
                if (seg.startsWith('___KW_')) {
                  return (
                    <span key={sIdx} className="text-sky-400">
                      {seg.slice(6, -3)}
                    </span>
                  );
                }
                if (seg.startsWith('___ID_')) {
                  return (
                    <span key={sIdx} className="text-zinc-300">
                      {seg.slice(6, -3)}
                    </span>
                  );
                }
                return (
                  <span key={sIdx} className="text-zinc-200">
                    {seg}
                  </span>
                );
              })}
            </div>
          );
        })}
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Markdown formatter matching typography and highlighted badges in reference image
// ---------------------------------------------------------------------------
function FormattedMessage({ content }: { content: string }) {
  if (!content) return null;

  const parts = content.split(/(```[\s\S]*?```)/g);

  return (
    <div className="space-y-2 text-xs leading-relaxed text-zinc-200">
      {parts.map((part, pIdx) => {
        if (part.startsWith('```') && part.endsWith('```')) {
          const inner = part.slice(3, -3);
          const firstBreak = inner.indexOf('\n');
          const code = firstBreak !== -1 ? inner.slice(firstBreak + 1) : inner;
          return <CodeBlock key={pIdx} code={code.trim()} />;
        }

        const lines = part.split('\n');
        return (
          <div key={pIdx} className="space-y-1.5">
            {lines.map((line, lIdx) => {
              if (!line.trim()) return <div key={lIdx} className="h-1" />;

              if (line.match(/^#+\s+/)) {
                return (
                  <h4 key={lIdx} className="text-sm font-bold text-zinc-100 mt-2 mb-1">
                    {line.replace(/^#+\s*/, '')}
                  </h4>
                );
              }

              const tokens = line.split(
                /(`[^`]+`|\b0\b|\/dashboard\/ide|D:\\Gravitron-IDE|\+2|-2)/g
              );

              const isBullet = line.trim().startsWith('•') || line.trim().startsWith('-');

              return (
                <div key={lIdx} className={cn('whitespace-pre-wrap', isBullet && 'pl-2')}>
                  {tokens.map((tok, tIdx) => {
                    if (tok.startsWith('`') && tok.endsWith('`')) {
                      return (
                        <span
                          key={tIdx}
                          className="px-1.5 py-0.5 rounded bg-zinc-800/90 text-amber-300 font-mono text-[11px] border border-zinc-700/60 mx-0.5"
                        >
                          {tok.slice(1, -1)}
                        </span>
                      );
                    }
                    if (tok === '0') {
                      return (
                        <span
                          key={tIdx}
                          className="px-1.5 py-0.5 rounded bg-zinc-800/90 text-cyan-300 font-mono text-[11px] border border-zinc-700/60 mx-0.5"
                        >
                          0
                        </span>
                      );
                    }
                    if (tok === '/dashboard/ide' || tok === 'D:\\Gravitron-IDE') {
                      return (
                        <span
                          key={tIdx}
                          className="px-1.5 py-0.5 rounded bg-zinc-800/90 text-amber-300 font-mono text-[11px] border border-zinc-700/60 mx-0.5"
                        >
                          {tok}
                        </span>
                      );
                    }
                    if (tok === '+2') {
                      return (
                        <span key={tIdx} className="text-emerald-400 font-mono font-semibold">
                          +2
                        </span>
                      );
                    }
                    if (tok === '-2') {
                      return (
                        <span key={tIdx} className="text-red-400 font-mono font-semibold">
                          -2
                        </span>
                      );
                    }
                    return <span key={tIdx}>{tok}</span>;
                  })}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Real File Changes Summary Card derived from write_file / edit_file tool calls
// ---------------------------------------------------------------------------
interface RealFileModification {
  path: string;
  lineCount: number;
  preview: string;
}

function FileChangesDiffCard({ changes }: { changes: RealFileModification[] }) {
  const [isReviewOpen, setIsReviewOpen] = useState(false);

  if (!changes || changes.length === 0) return null;

  const totalLines = changes.reduce((sum, c) => sum + c.lineCount, 0);

  return (
    <div className="my-2.5">
      <div className="p-2 px-2.5 rounded-xl border border-zinc-800/90 bg-zinc-900/60 flex items-center justify-between gap-2 text-xs shadow-xs min-w-0">
        <div
          onClick={() => setIsReviewOpen(!isReviewOpen)}
          className="flex items-center space-x-1.5 cursor-pointer select-none group min-w-0 flex-1"
        >
          <span className="text-zinc-300 font-medium truncate">
            {changes.length} file{changes.length > 1 ? 's' : ''} written
          </span>
          {totalLines > 0 && (
            <span className="text-emerald-400 font-mono font-semibold text-[10px] shrink-0">
              {totalLines}L
            </span>
          )}
          <ChevronRight
            className={cn(
              'w-3.5 h-3.5 text-zinc-500 transition-transform shrink-0',
              isReviewOpen && 'rotate-90'
            )}
          />
        </div>

        <button
          type="button"
          onClick={() => setIsReviewOpen(!isReviewOpen)}
          className="flex items-center space-x-1 px-2 py-0.5 rounded-lg border border-zinc-700/70 bg-zinc-800/80 hover:bg-zinc-700 text-zinc-200 text-[11px] font-medium transition-colors shrink-0"
        >
          <FileCode className="w-3.5 h-3.5 text-zinc-400" />
          <span>{isReviewOpen ? 'Hide' : 'Inspect'}</span>
        </button>
      </div>

      {isReviewOpen && (
        <div className="mt-2 p-3 bg-zinc-950 border border-zinc-800 rounded-xl text-xs font-mono text-zinc-400 space-y-2.5 overflow-x-auto">
          {changes.map((chg, idx) => (
            <div key={`${chg.path}-${idx}`} className="space-y-1">
              <div className="text-[11px] font-semibold text-zinc-200 flex items-center space-x-1.5">
                <span className="text-emerald-400">W</span>
                <span className="truncate">{chg.path}</span>
                {chg.lineCount > 0 && (
                  <span className="text-[10px] text-zinc-500 font-normal">
                    ({chg.lineCount} lines)
                  </span>
                )}
              </div>
              {chg.preview && (
                <pre className="text-[10px] text-zinc-400 leading-relaxed max-h-40 overflow-auto whitespace-pre-wrap break-words bg-zinc-900/50 p-2 rounded border border-zinc-800/60">
                  {chg.preview}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Live Antigravity-style task plan progress card
// ---------------------------------------------------------------------------
function AgentPlanCard({ plan }: { plan: AgentProtocol.AgentPlan }) {
  const [expanded, setExpanded] = useState(true);
  const completedCount = plan.steps.filter((s) => s.status === 'completed').length;
  const totalCount = plan.steps.length;
  const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  return (
    <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/50 overflow-hidden text-xs">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full px-3 py-2 flex items-center justify-between hover:bg-zinc-800/40 transition-colors"
      >
        <div className="flex items-center space-x-2 text-zinc-200 font-medium">
          <ListChecks className="w-3.5 h-3.5 text-primary shrink-0" />
          <span>Task Plan</span>
          <span className="text-[11px] text-zinc-500 font-normal">
            {completedCount}/{totalCount} completed
          </span>
        </div>
        <ChevronDown
          className={cn(
            'w-3.5 h-3.5 text-zinc-500 transition-transform',
            !expanded && '-rotate-90'
          )}
        />
      </button>

      <div className="h-0.5 bg-zinc-800/80 w-full">
        <div
          className="h-full bg-primary transition-all duration-300"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {expanded && (
        <div className="px-3 py-2 space-y-1.5">
          {plan.steps.map((step) => (
            <div key={step.id} className="flex items-start space-x-2 text-[11px] leading-snug">
              {step.status === 'in_progress' && (
                <Loader2 className="w-3.5 h-3.5 text-primary animate-spin shrink-0 mt-0.5" />
              )}
              {step.status === 'completed' && (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
              )}
              {step.status === 'failed' && (
                <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
              )}
              {(step.status === 'pending' || step.status === 'skipped') && (
                <Circle className="w-3.5 h-3.5 text-zinc-600 shrink-0 mt-0.5" />
              )}
              <span
                className={cn(
                  step.status === 'completed' && 'text-zinc-400 line-through',
                  step.status === 'in_progress' && 'text-zinc-100 font-medium',
                  step.status === 'failed' && 'text-red-300',
                  (step.status === 'pending' || step.status === 'skipped') && 'text-zinc-400'
                )}
              >
                {step.description}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Live specialist delegation activity cards
// ---------------------------------------------------------------------------
function SpecialistActivityList({
  activities,
}: {
  activities: AgentProtocol.SpecialistDelegationPayload[];
}) {
  return (
    <div className="space-y-1.5">
      {activities.map((activity, idx) => (
        <div
          key={`${activity.specialistName}-${idx}`}
          className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-3 py-2 text-[11px] space-y-1"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-1.5 text-zinc-200 font-medium">
              <Cpu className="w-3.5 h-3.5 text-primary shrink-0" />
              <span>{activity.specialistName}</span>
            </div>
            {activity.status === 'running' || activity.status === 'starting' ? (
              <span className="flex items-center space-x-1 text-primary">
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>Consulting</span>
              </span>
            ) : activity.status === 'completed' ? (
              <span className="text-emerald-400">Completed</span>
            ) : (
              <span className="text-red-400">Failed</span>
            )}
          </div>
          {(activity.summary || activity.reason) && (
            <div className="text-zinc-400 leading-snug break-words">
              {activity.summary || activity.reason}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Compact collapsible tool call row matching Antigravity activity rows
// ---------------------------------------------------------------------------
function ToolCallPill({
  toolCall,
  isActive,
}: {
  toolCall: NonNullable<AgentProtocol.DisplayMessage['toolCalls']>[number];
  isActive: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  const argPreview = useMemo(() => {
    const args = toolCall.arguments as Record<string, unknown> | null;
    if (!args || typeof args !== 'object') return '';
    const candidate =
      args.path ||
      args.filePath ||
      args.command ||
      args.query ||
      args.pattern ||
      args.target ||
      args.directory;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
    return '';
  }, [toolCall.arguments]);

  if (toolCall.name === 'update_plan') {
    return null;
  }

  return (
    <div className="my-1.5 rounded-xl border border-zinc-800/80 bg-zinc-900/40 text-[11px] overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full px-2.5 py-1.5 flex items-center justify-between hover:bg-zinc-800/40 transition-colors text-left"
      >
        <div className="flex items-center space-x-2 min-w-0">
          {isActive ? (
            <Loader2 className="w-3.5 h-3.5 text-primary animate-spin shrink-0" />
          ) : (
            <Terminal className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          )}
          <span className="font-mono text-zinc-200 font-medium shrink-0">{toolCall.name}</span>
          {argPreview && (
            <span className="text-zinc-500 font-mono truncate">{argPreview}</span>
          )}
        </div>
        <ChevronRight
          className={cn(
            'w-3.5 h-3.5 text-zinc-500 shrink-0 transition-transform',
            expanded && 'rotate-90'
          )}
        />
      </button>

      {expanded && (
        <pre className="px-2.5 pb-2 pt-1 text-[10px] font-mono text-zinc-400 overflow-x-auto border-t border-zinc-800/60 bg-zinc-950/60">
          {JSON.stringify(toolCall.arguments, null, 2)}
        </pre>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Single message item with action toolbar matching reference image
// ---------------------------------------------------------------------------
function MessageItem({
  message,
  onCopy,
  isCopied,
  reaction,
  onReaction,
  isActiveAssistant = false,
  activeToolName = null,
}: {
  message: AgentProtocol.DisplayMessage;
  onCopy: (id: string, text: string) => void;
  isCopied: boolean;
  reaction?: 'up' | 'down';
  onReaction: (type: 'up' | 'down') => void;
  isActiveAssistant?: boolean;
  activeToolName?: string | null;
}) {
  const [toolExpanded, setToolExpanded] = useState(false);
  const isUser = message.role === 'user';
  const isTool = message.role === 'tool';

  const fileModifications = useMemo<RealFileModification[]>(() => {
    if (isUser || isTool || !message.toolCalls) return [];
    const mods: RealFileModification[] = [];
    for (const tc of message.toolCalls) {
      if (tc.name === 'write_file' || tc.name === 'edit_file') {
        const args = (tc.arguments as Record<string, any>) || {};
        const filePath = String(args.path || args.filePath || '').trim();
        if (!filePath) continue;
        const content = typeof args.content === 'string' ? args.content : '';
        const lines = content ? content.split('\n') : [];
        mods.push({
          path: filePath,
          lineCount: lines.length,
          preview: lines.slice(0, 20).join('\n') + (lines.length > 20 ? '\n...' : ''),
        });
      }
    }
    return mods;
  }, [message.toolCalls, isUser, isTool]);

  if (isTool) {
    const trimmed = message.content.trim();
    const preview = trimmed.length > 90 ? `${trimmed.slice(0, 90)}...` : trimmed;
    return (
      <div className="rounded-xl border border-zinc-800/60 bg-zinc-900/30 text-[11px] overflow-hidden">
        <button
          type="button"
          onClick={() => setToolExpanded(!toolExpanded)}
          className="w-full px-2.5 py-1.5 flex items-center justify-between text-zinc-400 hover:bg-zinc-800/30 transition-colors text-left"
        >
          <div className="flex items-center space-x-2 min-w-0">
            <CheckCircle2 className="w-3 h-3 text-emerald-500/80 shrink-0" />
            <span className="truncate font-mono text-[10px] text-zinc-400">
              {preview || 'Tool completed'}
            </span>
          </div>
          <ChevronRight
            className={cn(
              'w-3 h-3 text-zinc-500 shrink-0 transition-transform',
              toolExpanded && 'rotate-90'
            )}
          />
        </button>
        {toolExpanded && (
          <pre className="px-2.5 pb-2 pt-1 text-[10px] font-mono text-zinc-400 overflow-x-auto max-h-48 border-t border-zinc-800/50 bg-zinc-950/60 whitespace-pre-wrap break-words">
            {message.content}
          </pre>
        )}
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex flex-col',
        isUser ? 'self-end items-end max-w-[85%]' : 'self-start items-start w-full'
      )}
    >
      <div
        className={cn(
          'text-xs leading-relaxed break-words overflow-hidden',
          isUser
            ? 'p-2.5 px-3 rounded-2xl bg-zinc-800 text-zinc-100 font-medium max-w-full'
            : 'w-full text-zinc-200'
        )}
      >
        <FormattedMessage content={message.content} />

        {fileModifications.length > 0 && <FileChangesDiffCard changes={fileModifications} />}

        {message.toolCalls &&
          message.toolCalls.map((tc, tcIdx) => (
            <ToolCallPill
              key={tc.id}
              toolCall={tc}
              isActive={
                isActiveAssistant &&
                tcIdx === (message.toolCalls?.length ?? 0) - 1 &&
                activeToolName === tc.name
              }
            />
          ))}
      </div>

      {!isUser && !isActiveAssistant && Boolean(message.content?.trim()) && (
        <div className="flex items-center space-x-3 text-zinc-500 text-xs mt-2 select-none">
          <button
            onClick={() => onCopy(message.id, message.content)}
            className="hover:text-zinc-300 transition-colors"
            title="Copy response"
          >
            {isCopied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>

          <button
            onClick={() => onReaction('up')}
            className={cn(
              'hover:text-zinc-300 transition-colors',
              reaction === 'up' && 'text-primary'
            )}
            title="Good response"
          >
            <ThumbsUp className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() => onReaction('down')}
            className={cn(
              'hover:text-zinc-300 transition-colors',
              reaction === 'down' && 'text-red-400'
            )}
            title="Bad response"
          >
            <ThumbsDown className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Minimal welcome state when there are no messages
// ---------------------------------------------------------------------------
function EmptyWelcomeState({ onSelectPrompt }: { onSelectPrompt: (p: string) => void }) {
  return (
    <div className="flex flex-col items-center justify-center p-3 py-4 text-center my-auto space-y-3 w-full max-w-sm mx-auto select-none">
      <div className="p-2.5 rounded-2xl bg-zinc-900 border border-zinc-800 text-primary shadow-inner">
        <img src="/brand/gravitron-mark.png" alt="Gravitron" className="w-7 h-7 object-contain" />
      </div>
      <div className="space-y-1">
        <h3 className="text-sm font-bold text-zinc-100 tracking-tight">Gravitron AI Assistant</h3>
        <p className="text-xs text-zinc-400 leading-relaxed">
          Ask questions, inspect workspace code, or ask the agent to build and verify features.
        </p>
      </div>

      <div className="w-full space-y-1.5 pt-2 text-left">
        <button
          onClick={() =>
            onSelectPrompt(
              'Inspect this workspace repository structure and summarize core architecture.'
            )
          }
          className="w-full p-2.5 rounded-xl border border-zinc-800 bg-zinc-900/60 hover:bg-zinc-800/80 text-zinc-300 text-xs text-left transition-colors flex items-center justify-between"
        >
          <span>Inspect repository structure</span>
          <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
        </button>
        <button
          onClick={() =>
            onSelectPrompt('Run the typechecker or test suite, diagnose errors and fix them.')
          }
          className="w-full p-2.5 rounded-xl border border-zinc-800 bg-zinc-900/60 hover:bg-zinc-800/80 text-zinc-300 text-xs text-left transition-colors flex items-center justify-between"
        >
          <span>Diagnose & fix errors</span>
          <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tool Approval Request Dialog
// ---------------------------------------------------------------------------
export function ApprovalBanner({
  onApprove,
}: {
  onApprove: (
    approvalId: string,
    toolCallId: string,
    approved: boolean,
    scope?: AgentProtocol.ApprovalDecisionScope
  ) => void;
}) {
  const pendingApproval = useAgentStore((s) => s.pendingApproval);
  const pendingApprovalsCount = useAgentStore((s) => s.pendingApprovals.length);
  if (!pendingApproval) return null;

  const args = (pendingApproval.arguments as Record<string, any>) || {};
  const requestedTimeoutSec =
    typeof args.timeoutSeconds === 'number' && args.timeoutSeconds > 0
      ? args.timeoutSeconds
      : args.timeoutPreset === 'extended'
        ? 600
        : args.timeoutPreset === 'long'
          ? 300
          : args.timeoutPreset === 'short'
            ? 30
            : null;

  const allowedScopes = pendingApproval.allowedScopes || ['once', 'deny_once'];
  const canAllowSession = allowedScopes.includes('session');
  const canAllowWorkspace = allowedScopes.includes('workspace');
  const canDenyWorkspace = allowedScopes.includes('deny_workspace');
  const isCritical = pendingApproval.riskLevel === 'critical';
  const isLocalHostUnsandboxed = pendingApproval.executionEnvironment === 'local_host_unsandboxed';
  const isDockerIsolated = pendingApproval.executionEnvironment === 'docker_isolated';

  return (
    <div
      data-testid="tool-approval-banner"
      className={cn(
        'border p-3 rounded-2xl my-3 shadow-md space-y-2',
        isCritical
          ? 'bg-red-950/35 border-red-800/70'
          : 'bg-amber-950/30 border-amber-800/70'
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <h3
          className={cn(
            'font-semibold flex items-center text-xs',
            isCritical ? 'text-red-300' : 'text-amber-300'
          )}
        >
          <AlertTriangle
            className={cn('w-4 h-4 mr-1.5 shrink-0', isCritical ? 'text-red-400' : 'text-amber-400')}
          />
          <span>Tool Approval Required</span>
          {pendingApproval.subtaskId && (
            <span className="ml-1.5 px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-[9px] text-zinc-300 font-mono">
              Specialist: {pendingApproval.subtaskId}
            </span>
          )}
          {pendingApprovalsCount > 1 && (
            <span
              data-testid="approval-queue-badge"
              className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-900/60 border border-amber-700/70 text-[9px] text-amber-200 font-mono"
            >
              1 of {pendingApprovalsCount}
            </span>
          )}
        </h3>
        <div className="flex flex-wrap items-center gap-1">
          {pendingApproval.riskCategory && (
            <span className="px-1.5 py-0.5 rounded bg-zinc-900/80 border border-zinc-700 text-[9px] font-mono uppercase text-zinc-200">
              {pendingApproval.riskCategory.replace(/_/g, ' ')}
            </span>
          )}
          {pendingApproval.riskLevel && (
            <span
              className={cn(
                'px-1.5 py-0.5 rounded border text-[9px] font-semibold uppercase',
                isCritical
                  ? 'bg-red-950 text-red-200 border-red-700'
                  : pendingApproval.riskLevel === 'high'
                    ? 'bg-amber-950 text-amber-200 border-amber-700'
                    : 'bg-zinc-900 text-zinc-300 border-zinc-700'
              )}
            >
              {pendingApproval.riskLevel} risk
            </span>
          )}
          {pendingApproval.workspaceTrust && (
            <span className="px-1.5 py-0.5 rounded bg-zinc-900/80 border border-zinc-700 text-[9px] uppercase text-zinc-300">
              {pendingApproval.workspaceTrust}
            </span>
          )}
          {pendingApproval.toolName === 'execute_command' && requestedTimeoutSec !== null && (
            <span className="px-1.5 py-0.5 rounded-full bg-amber-900/50 border border-amber-700/70 text-[9px] font-mono text-amber-200">
              Timeout: {formatDurationReadable(requestedTimeoutSec * 1000)}
            </span>
          )}
        </div>
      </div>

      {isLocalHostUnsandboxed && (
        <div className="text-[10px] text-amber-200 bg-amber-950/50 border border-amber-800/60 rounded-lg px-2 py-1">
          Runs directly on your local host shell (unsandboxed). Review command carefully before approving.
        </div>
      )}

      {isDockerIsolated && (
        <div className="text-[10px] text-emerald-200 bg-emerald-950/50 border border-emerald-800/60 rounded-lg px-2 py-1">
          Runs inside an ephemeral non-root Docker container (read-only rootfs, dropped capabilities, workspace mount only).
        </div>
      )}

      {pendingApproval.reason && (
        <div className="text-[11px] text-zinc-300 leading-snug">{pendingApproval.reason}</div>
      )}

      <div className="text-xs space-y-1.5">
        <div className="bg-zinc-950 p-2 rounded-xl font-mono text-[11px] overflow-auto max-h-36 border border-zinc-800 text-zinc-400">
          <div className="font-bold text-primary mb-1">{pendingApproval.toolName}</div>
          <pre className="whitespace-pre-wrap break-all">
            {JSON.stringify(pendingApproval.arguments, null, 2)}
          </pre>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5 pt-1">
        <button
          type="button"
          className="px-2.5 py-1.5 bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg text-[11px] font-medium transition-colors"
          onClick={() =>
            onApprove(pendingApproval.approvalId, pendingApproval.toolCallId, true, 'once')
          }
        >
          Approve Execution
        </button>
        {canAllowSession && (
          <button
            type="button"
            className="px-2.5 py-1.5 bg-cyan-900/60 hover:bg-cyan-800/70 border border-cyan-700/60 text-cyan-200 rounded-lg text-[11px] font-medium transition-colors"
            onClick={() =>
              onApprove(pendingApproval.approvalId, pendingApproval.toolCallId, true, 'session')
            }
          >
            Allow Session
          </button>
        )}
        {canAllowWorkspace && (
          <button
            type="button"
            className="px-2.5 py-1.5 bg-emerald-900/60 hover:bg-emerald-800/70 border border-emerald-700/60 text-emerald-200 rounded-lg text-[11px] font-medium transition-colors"
            onClick={() =>
              onApprove(pendingApproval.approvalId, pendingApproval.toolCallId, true, 'workspace')
            }
          >
            Allow Workspace
          </button>
        )}
        <button
          type="button"
          className="px-2.5 py-1.5 bg-zinc-800 hover:bg-zinc-700 rounded-lg text-zinc-200 text-[11px] font-medium transition-colors"
          onClick={() =>
            onApprove(pendingApproval.approvalId, pendingApproval.toolCallId, false, 'deny_once')
          }
        >
          Reject
        </button>
        {canDenyWorkspace && (
          <button
            type="button"
            className="px-2.5 py-1.5 bg-red-950/60 hover:bg-red-900/70 border border-red-800/60 rounded-lg text-red-200 text-[11px] font-medium transition-colors"
            onClick={() =>
              onApprove(
                pendingApproval.approvalId,
                pendingApproval.toolCallId,
                false,
                'deny_workspace'
              )
            }
          >
            Always Deny
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Agent Status Indicator
// ---------------------------------------------------------------------------
function formatAgentStatusLabel(
  state: AgentProtocol.AgentState,
  activeToolName: string | null,
  statusReason: string | null
): { title: string; detail?: string } {
  let title = 'Working';
  switch (state) {
    case AgentProtocol.AgentState.Planning:
      title = 'Planning next steps';
      break;
    case AgentProtocol.AgentState.CallingProvider:
      title = 'Thinking';
      break;
    case AgentProtocol.AgentState.Streaming:
      title = 'Generating response';
      break;
    case AgentProtocol.AgentState.ToolCallPending:
      title = activeToolName ? `Preparing ${activeToolName}` : 'Preparing tool execution';
      break;
    case AgentProtocol.AgentState.AwaitingApproval:
      title = activeToolName ? `Waiting for approval: ${activeToolName}` : 'Waiting for approval';
      break;
    case AgentProtocol.AgentState.ExecutingTool:
      title = activeToolName ? `Running ${activeToolName}` : 'Executing tool';
      break;
    default:
      title = state || 'Working';
  }

  const detail =
    statusReason && statusReason.trim() && statusReason.trim() !== title
      ? statusReason.trim()
      : undefined;
  return { title, detail };
}

export function AgentStatus({
  state,
  statusReason = null,
  activeToolName = null,
  onCancel,
}: {
  state: AgentProtocol.AgentState;
  statusReason?: string | null;
  activeToolName?: string | null;
  onCancel: () => void;
}) {
  if (
    !state ||
    state === AgentProtocol.AgentState.Idle ||
    state === AgentProtocol.AgentState.Completed ||
    state === AgentProtocol.AgentState.Cancelled ||
    state === AgentProtocol.AgentState.Failed
  ) {
    return null;
  }

  const { title, detail } = formatAgentStatusLabel(state, activeToolName, statusReason);

  return (
    <div className="flex items-center justify-between gap-2 text-xs text-zinc-400 my-2 p-2.5 px-3 bg-zinc-900/60 rounded-xl border border-zinc-800/90">
      <div className="flex items-center space-x-2.5 min-w-0">
        <img
          src="/brand/gravitron-loader.png"
          alt="Gravitron working"
          className="w-5 h-5 object-contain animate-pulse shrink-0 rounded"
        />
        <div className="min-w-0">
          <div className="font-medium text-zinc-200 truncate">{title}...</div>
          {detail && <div className="text-[11px] text-zinc-400 truncate">{detail}</div>}
        </div>
      </div>
      <button
        type="button"
        onClick={onCancel}
        className="shrink-0 text-red-400 hover:text-red-300 px-2 py-0.5 rounded hover:bg-red-950/30 text-[11px] transition-colors"
      >
        Cancel
      </button>
    </div>
  );
}
