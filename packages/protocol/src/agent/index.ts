import { AIStreamEvent } from '@ag/ai-providers';

export namespace AgentProtocol {
  export interface StartRequest {
    workspaceId: string;
    conversationId: string;
    agentId?: string;
  }

  export interface CancelRequest {
    agentId: string;
  }

  export interface StartResponse {
    agentId: string;
  }

  export enum AgentState {
    Idle = 'Idle',
    Planning = 'Planning',
    CallingProvider = 'CallingProvider',
    Streaming = 'Streaming',
    ToolCallPending = 'ToolCallPending',
    AwaitingApproval = 'AwaitingApproval',
    ExecutingTool = 'ExecutingTool',
    Completed = 'Completed',
    Cancelled = 'Cancelled',
    Failed = 'Failed',
  }

  export type WorkspaceTrustState = 'untrusted' | 'trusted' | 'restricted';

  export type ToolPermissionCategory =
    | 'file_read'
    | 'file_write'
    | 'file_delete'
    | 'terminal_execute'
    | 'network_access'
    | 'browser_action'
    | 'mcp_delegation';

  export type ToolPermissionRule = 'ask' | 'allow_session' | 'allow_workspace' | 'deny';

  export type ApprovalDecisionScope =
    | 'once'
    | 'session'
    | 'workspace'
    | 'deny_once'
    | 'deny_workspace';

  export type ExecutionRiskLevel = 'low' | 'medium' | 'high' | 'critical';

  export type ExecutionEnvironmentKind =
    | 'local_host_unsandboxed'
    | 'docker_isolated'
    | 'workspace_fs'
    | 'remote_specialist';

  export type WorkspaceIsolationMode = 'local_host_unsandboxed' | 'docker_isolated';

  export interface ApproveToolRequest {
    agentId: string;
    approvalId: string;
    toolCallId: string;
    approved: boolean;
    scope?: ApprovalDecisionScope;
  }

  export enum AgentEventType {
    StateChanged = 'StateChanged',
    StreamEvent = 'StreamEvent',
    ToolApprovalRequested = 'ToolApprovalRequested',
    PlanUpdated = 'PlanUpdated',
    SpecialistDelegation = 'SpecialistDelegation',
    CommandExecutionUpdated = 'CommandExecutionUpdated',
    OrchestrationUpdated = 'OrchestrationUpdated',
    RoutingDecisionMade = 'RoutingDecisionMade',
    InterAgentMessageSent = 'InterAgentMessageSent',
    CheckpointUpdated = 'CheckpointUpdated',
    FileAnalyzed = 'FileAnalyzed',
  }

  export type CommandExecutionOutcome =
    | 'completed'
    | 'failed'
    | 'timed_out'
    | 'cancelled_by_user'
    | 'terminated_by_policy';

  export type CommandTimeoutPreset = 'short' | 'normal' | 'long' | 'extended';

  export interface AgentTimeoutPolicy {
    defaultTimeoutMs: number;
    maxPermittedTimeoutMs: number;
    allowAgentExtension: boolean;
    requireConfirmationForLongCommands: boolean;
    terminationGracePeriodMs: number;
    warningThresholdRatio: number;
    criticalThresholdRatio: number;
  }

  export interface CommandTimeoutExtensionRecord {
    requestedBy: 'agent' | 'user';
    addedMs: number;
    previousTimeoutMs: number;
    newTimeoutMs: number;
    reason?: string;
    timestamp: number;
  }

  export interface CommandExecutionOptions {
    commandId?: string;
    description?: string;
    timeoutMs?: number;
    preset?: CommandTimeoutPreset;
    toolCallId?: string;
  }

  export interface CommandExecutionResult {
    stdout: string;
    stderr: string;
    exitCode: number;
    commandId?: string;
    command?: string;
    description?: string;
    outcome?: CommandExecutionOutcome;
    timedOut?: boolean;
    cancelled?: boolean;
    configuredTimeoutMs?: number;
    elapsedMs?: number;
    terminationResult?: string;
    extensions?: CommandTimeoutExtensionRecord[];
    canExtend?: boolean;
    policyViolation?: string;
    executionBackend?: 'local' | 'docker';
    isolationMode?: WorkspaceIsolationMode;
  }

  export interface ActiveCommandExecutionSnapshot {
    commandId: string;
    agentId: string;
    workspaceId: string;
    command: string;
    description: string;
    workingDirectory?: string;
    status: 'running' | 'warning' | 'critical' | 'terminating' | CommandExecutionOutcome;
    startedAt: number;
    deadlineAt: number;
    configuredTimeoutMs: number;
    maxTimeoutMs: number;
    canExtend: boolean;
    elapsedMs?: number;
    warningLevel?: 'none' | 'subtle' | 'critical';
    outputPreview?: string;
    stdout?: string;
    stderr?: string;
    outputTruncated?: boolean;
    extensions: CommandTimeoutExtensionRecord[];
    terminationResult?: string;
    exitCode?: number;
  }

  export interface CommandExecutionUpdatedEvent {
    type: AgentEventType.CommandExecutionUpdated;
    agentId: string;
    execution: ActiveCommandExecutionSnapshot;
  }

  export interface AgentPlanStep {
    id: string;
    description: string;
    status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  }

  export interface AgentPlan {
    steps: AgentPlanStep[];
  }

  export type AgentStopReason =
    | 'completed'
    | 'partial_completed'
    | 'iteration_limit'
    | 'provider_failure'
    | 'tool_failure'
    | 'cancelled'
    | 'timeout'
    | 'fatal_error';

  export interface CompletedToolRecord {
    toolCallId: string;
    toolName: string;
    resourceSummary: string;
    outcome: 'executed' | 'failed' | 'denied' | 'blocked_policy';
    timestamp: number;
  }

  export interface AgentTaskRecoveryRecord {
    taskId: string;
    agentId: string;
    workspaceId: string;
    conversationId: string;
    objective: string;
    state: AgentState;
    stopReason?: AgentStopReason;
    resumable: boolean;
    recoveryReason?: string;
    plan?: AgentPlan;
    completedToolCalls: CompletedToolRecord[];
    conversationHistory: Array<{
      role: 'user' | 'assistant' | 'system';
      content: string;
    }>;
    checkpointId?: string;
    iterationCount: number;
    maxIterations: number;
    continuationCount: number;
    maxContinuations: number;
    providerType?: SupportedProviderType;
    model?: string;
    orchestrationRunId?: string;
    isOrchestrationParent?: boolean;
    childSummary?: {
      total: number;
      completed: number;
      failed: number;
      pending: number;
    };
    createdAt: number;
    updatedAt: number;
  }

  export interface StateChangedEvent {
    type: AgentEventType.StateChanged;
    agentId: string;
    state: AgentState;
    reason?: string;
    stopReason?: AgentStopReason;
    resumable?: boolean;
    iterationCount?: number;
    maxIterations?: number;
    continuationCount?: number;
    maxContinuations?: number;
    retrying?: {
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      category: string;
    };
  }

  export interface StreamEventPayload {
    type: AgentEventType.StreamEvent;
    agentId: string;
    event: AIStreamEvent;
  }

  export interface ToolApprovalRequestedEvent {
    type: AgentEventType.ToolApprovalRequested;
    agentId: string;
    approvalId: string;
    toolCallId: string;
    toolName: string;
    arguments: unknown;
    approvalMode?: 'manual' | 'policy_auto';
    riskCategory?: ToolPermissionCategory;
    riskLevel?: ExecutionRiskLevel;
    workspaceTrust?: WorkspaceTrustState;
    executionEnvironment?: ExecutionEnvironmentKind;
    reason?: string;
    allowedScopes?: ApprovalDecisionScope[];
    resourceSummary?: string;
  }

  export interface PlanUpdatedEvent {
    type: AgentEventType.PlanUpdated;
    agentId: string;
    plan: AgentPlan;
  }

  export interface FileAnalyzedEvent {
    type: AgentEventType.FileAnalyzed;
    agentId: string;
    relativePath: string;
    lineStart: number;
    lineEnd: number;
  }

  export interface SpecialistDelegationPayload {
    type: AgentEventType.SpecialistDelegation;
    agentId: string;
    specialistName: string;
    status: 'starting' | 'running' | 'completed' | 'failed';
    reason?: string;
    summary?: string;
    evaluation?: 'accepted' | 'rejected' | 'pending';
    taskId?: string;
    timestamp?: number;
  }

  export interface SnapshotRequest {
    agentId: string;
  }

  export interface DisplayMessage {
    id: string;
    role: 'user' | 'assistant' | 'tool' | 'system';
    content: string;
    timestamp: number;
    toolCalls?: {
      id: string;
      name: string;
      arguments: unknown;
    }[];
    toolCallId?: string;
  }

  export interface AgentSnapshot {
    agentId: string;
    workspaceId: string;
    state: AgentState;
    displayMessages: DisplayMessage[];
    pendingApproval?: {
      approvalId: string;
      toolCallId: string;
      toolName: string;
      arguments: unknown;
      riskCategory?: ToolPermissionCategory;
      riskLevel?: ExecutionRiskLevel;
      workspaceTrust?: WorkspaceTrustState;
      executionEnvironment?: ExecutionEnvironmentKind;
      reason?: string;
      allowedScopes?: ApprovalDecisionScope[];
      resourceSummary?: string;
    };
    plan?: AgentPlan;
    activeCommandExecutions?: ActiveCommandExecutionSnapshot[];
    timeoutPolicy?: AgentTimeoutPolicy;
    stopReason?: AgentStopReason;
    resumable?: boolean;
    iterationCount?: number;
    maxIterations?: number;
    continuationCount?: number;
    maxContinuations?: number;
    completedToolCalls?: CompletedToolRecord[];
    sequence: number;
  }

  export type AgentEventPayload =
    | StateChangedEvent
    | StreamEventPayload
    | ToolApprovalRequestedEvent
    | PlanUpdatedEvent
    | FileAnalyzedEvent
    | SpecialistDelegationPayload
    | CommandExecutionUpdatedEvent
    | OrchestrationUpdatedEvent
    | RoutingDecisionMadeEvent
    | InterAgentMessageSentEvent
    | CheckpointUpdatedEvent;

  export interface AgentEventEnvelope {
    eventId: string;
    agentId: string;
    workspaceId: string;
    sequence: number;
    timestamp: number;
    type: AgentEventType;
    payload: AgentEventPayload;
  }

  export interface AgentCapabilityContext {
    agentId: string;
    workspaceId: string;
    signal: AbortSignal;
    onCommandExecutionUpdate?: (execution: ActiveCommandExecutionSnapshot) => void;
    onFileAnalyzed?: (file: { relativePath: string; lineStart: number; lineEnd: number }) => void;
    timeoutPolicy?: AgentTimeoutPolicy;
  }

  export interface IntelligenceQueryResult<T> {
    workspaceId: string;
    snapshotSequence: number;
    results: T[];
  }

  export interface DefinitionResult {
    symbolName: string;
    kind: string;
    filePath: string;
    line: number;
    column: number;
    startOffset?: number;
    endOffset?: number;
    snippet?: string;
  }

  export interface ReferenceResult {
    symbolName: string;
    filePath: string;
    line: number;
    column: number;
    startOffset?: number;
    endOffset?: number;
  }

  export interface RepositoryMapResult {
    content: string;
  }

  export interface SemanticSearchResult {
    filePath: string;
    chunkId: string;
    score: number;
    content: string;
    symbolName?: string;
  }

  export interface IAgentCapabilityBridge {
    readFile(context: AgentCapabilityContext, path: string): Promise<string>;

    writeFile(
      context: AgentCapabilityContext,
      path: string,
      content: string | Uint8Array
    ): Promise<void>;

    executeCommand(
      context: AgentCapabilityContext,
      command: string,
      cwd?: string,
      options?: CommandExecutionOptions
    ): Promise<CommandExecutionResult>;

    extendCommandTimeout?(
      context: AgentCapabilityContext,
      commandId: string,
      additionalMs: number,
      requestedBy: 'agent' | 'user',
      reason?: string
    ): Promise<{
      granted: boolean;
      newTimeoutMs: number;
      deadlineAt: number;
      addedMs: number;
      reason?: string;
    }>;

    cancelCommand?(context: AgentCapabilityContext, commandId: string): Promise<boolean>;

    getTimeoutPolicy?(): AgentTimeoutPolicy;

    evaluateToolPermission?(
      context: AgentCapabilityContext,
      request: {
        toolName: string;
        arguments: unknown;
        autoApproveRequested?: boolean;
        isLongRunningCommand?: boolean;
      }
    ): Promise<ToolPermissionEvaluation>;

    recordToolAudit?(
      entry: Omit<ExecutionAuditEntry, 'auditId' | 'timestamp' | 'canonicalWorkspaceId'> & {
        canonicalWorkspaceId?: string;
      }
    ): Promise<void>;

    searchWorkspace(
      context: AgentCapabilityContext,
      query: string,
      options?: { limit?: number }
    ): Promise<IntelligenceQueryResult<DefinitionResult>>;

    findDefinition(
      context: AgentCapabilityContext,
      symbolName: string,
      options?: { limit?: number }
    ): Promise<IntelligenceQueryResult<DefinitionResult>>;

    findReferences(
      context: AgentCapabilityContext,
      symbolName: string,
      options?: { limit?: number }
    ): Promise<IntelligenceQueryResult<ReferenceResult>>;

    getRepositoryMap(
      context: AgentCapabilityContext
    ): Promise<IntelligenceQueryResult<RepositoryMapResult>>;

    semanticSearch(
      context: AgentCapabilityContext,
      query: string,
      options?: { limit?: number }
    ): Promise<IntelligenceQueryResult<SemanticSearchResult>>;

    addEpisodicMemory(
      context: AgentCapabilityContext,
      sessionId: string,
      memory: any
    ): Promise<void>;

    getEpisodicMemory(
      context: AgentCapabilityContext,
      sessionId: string,
      limit?: number
    ): Promise<any[]>;

    addLongTermMemory(context: AgentCapabilityContext, memory: any): Promise<void>;

    getLongTermMemory(context: AgentCapabilityContext, limit?: number): Promise<any[]>;

    searchLongTermMemory(
      context: AgentCapabilityContext,
      queryEmbedding: number[],
      limit?: number
    ): Promise<any[]>;
  }

  export type SupportedProviderType = 'anthropic' | 'openai' | 'gemini' | 'local';

  export interface ProviderInfo {
    type: SupportedProviderType;
    name: string;
    defaultModel: string;
    supportedModels: string[];
    isConfigured: boolean;
  }

  export interface SetProviderConfigRequestPayload {
    providerType: SupportedProviderType;
    apiKey?: string;
    model?: string;
    baseURL?: string;
  }

  export interface TestProviderConfigRequestPayload {
    providerType: SupportedProviderType;
    apiKey?: string;
    model?: string;
    baseURL?: string;
  }

  export interface TestProviderConfigResponsePayload {
    success: boolean;
    providerType: SupportedProviderType;
    model: string;
    latencyMs: number;
    message?: string;
    error?: string;
  }

  export interface GetProviderConfigResponsePayload {
    providers: ProviderInfo[];
    activeProvider: SupportedProviderType;
    activeModel: string;
  }

  export interface SpecialistStatus {
    name: string;
    description: string;
    riskLevel: 'read' | 'write' | 'execute' | 'destructive';
    approved: boolean;
    discovered: boolean;
    registered: boolean;
    enabled: boolean;
  }

  export interface DiscoverSpecialistsRequestPayload {
    endpoint?: string;
    timeoutMs?: number;
  }

  export interface SetSpecialistEnabledRequestPayload {
    name: string;
    enabled: boolean;
  }

  export interface SpecialistsStatusResponsePayload {
    connected: boolean;
    endpoint: string;
    discoveredCount: number;
    approvedCount: number;
    registeredCount: number;
    specialists: SpecialistStatus[];
    error?: string;
  }

  // =========================================================================
  // M10: Multi-Agent Orchestration, Dynamic Routing & Cross-Tenant Delegation
  // =========================================================================

  export type SpecialistRole =
    | 'orchestrator'
    | 'architect'
    | 'researcher'
    | 'developer'
    | 'reviewer'
    | 'tester'
    | 'security'
    | 'debugger';

  export type ExecutionTarget =
    | 'local_specialist'
    | 'remote_mcp_specialist'
    | 'cloud_specialist'
    | 'primary_fallback'
    | 'cross_tenant_delegate';

  export interface RoutingCandidateScore {
    specialistId: string;
    role: SpecialistRole;
    target: ExecutionTarget;
    score: number;
    available: boolean;
    reasons: string[];
    rejectedReason?: string;
  }

  export interface RoutingDecision {
    taskId: string;
    selectedSpecialistId: string;
    selectedRole: SpecialistRole;
    target: ExecutionTarget;
    confidence: number;
    rationale: string;
    fallbackUsed: boolean;
    candidates: RoutingCandidateScore[];
    decidedAt: number;
  }

  export type OrchestrationPhase =
    | 'planning'
    | 'delegating'
    | 'executing'
    | 'integrating'
    | 'verifying'
    | 'reflecting'
    | 'repairing'
    | 'completed'
    | 'partially_completed'
    | 'failed'
    | 'cancelled'
    | 'paused';

  export type SubtaskStatus =
    | 'pending'
    | 'queued'
    | 'running'
    | 'awaiting_approval'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | 'reassigned'
    | 'skipped'
    | 'cancelled';

  export interface OrchestrationSubtask {
    id: string;
    delegationId?: string;
    parentTaskId?: string;
    title: string;
    description: string;
    role: SpecialistRole;
    dependsOn: string[];
    targetFiles?: string[];
    acceptanceCriteria?: string[];
    status: SubtaskStatus;
    routing?: RoutingDecision;
    attempt: number;
    maxAttempts: number;
    assignedAgentId?: string;
    checkpointId?: string;
    plan?: AgentPlan;
    completedToolCalls?: CompletedToolRecord[];
    startedAt?: number;
    completedAt?: number;
    resultSummary?: string;
    artifactsModified?: string[];
    verificationPassed?: boolean;
    verified?: boolean;
    retryableFailure?: boolean;
    failureCategory?: string;
    interruptionReason?: string;
    error?: string;
  }

  export interface InterAgentMessage {
    id: string;
    runId: string;
    fromRole: SpecialistRole;
    toRole: SpecialistRole;
    fromAgentId: string;
    toAgentId: string;
    taskId: string;
    kind:
      | 'task_assignment'
      | 'handoff'
      | 'result'
      | 'review_feedback'
      | 'repair_request'
      | 'escalation';
    summary: string;
    payload?: Record<string, unknown>;
    timestamp: number;
  }

  export interface VerificationOutcome {
    passed: boolean;
    checks: Array<{
      name: string;
      passed: boolean;
      details: string;
    }>;
    summary: string;
    verifiedAt: number;
  }

  export interface OrchestrationLimits {
    maxConcurrency: number;
    maxDepth: number;
    maxSubtasks: number;
    maxRetriesPerSubtask: number;
    maxTokenBudget: number;
    subtaskTimeoutMs: number;
  }

  export interface OrchestrationRunState {
    runId: string;
    agentId: string;
    workspaceId: string;
    conversationId?: string;
    objective: string;
    phase: OrchestrationPhase;
    subtasks: OrchestrationSubtask[];
    messages: InterAgentMessage[];
    verification?: VerificationOutcome;
    limits: OrchestrationLimits;
    tokensUsed: number;
    replanCount: number;
    resumable: boolean;
    checkpointId?: string;
    interruptionReason?: string;
    aggregatedSummary?: string;
    createdAt: number;
    updatedAt: number;
    error?: string;
  }

  export interface OrchestrationUpdatedEvent {
    type: AgentEventType.OrchestrationUpdated;
    agentId: string;
    run: OrchestrationRunState;
  }

  export interface RoutingDecisionMadeEvent {
    type: AgentEventType.RoutingDecisionMade;
    agentId: string;
    runId: string;
    decision: RoutingDecision;
  }

  export interface InterAgentMessageSentEvent {
    type: AgentEventType.InterAgentMessageSent;
    agentId: string;
    message: InterAgentMessage;
  }

  export type FileCheckpointStatus = 'created' | 'modified' | 'reverted';

  export interface FileCheckpointChange {
    path: string;
    status: FileCheckpointStatus;
    beforeExists: boolean;
    afterExists: boolean;
    addedLines: number;
    removedLines: number;
    unifiedDiff: string;
    updatedAt: number;
    revertedAt?: number;
    accepted?: boolean;
    oversized?: boolean;
  }

  export type AgentRunCheckpointStatus =
    | 'active'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'accepted'
    | 'reverted'
    | 'partial_reverted';

  export interface AgentRunCheckpoint {
    checkpointId: string;
    workspaceId: string;
    agentId: string;
    runId?: string;
    objective: string;
    createdAt: number;
    updatedAt: number;
    status: AgentRunCheckpointStatus;
    summary?: string;
    plan?: AgentPlan;
    changes: FileCheckpointChange[];
    commandCount: number;
    commandsSucceeded: number;
    commandsFailed: number;
  }

  export interface CheckpointUpdatedEvent {
    type: AgentEventType.CheckpointUpdated;
    agentId: string;
    checkpoint: AgentRunCheckpoint;
  }

  export interface CrossTenantConsentGrant {
    consentId: string;
    grantorOrgId: string;
    granteeOrgId: string;
    targetWorkspaceId: string;
    allowedScopes: string[];
    grantedByUserId: string;
    expiresAt: number;
    revokedAt?: number;
    createdAt: number;
  }

  export interface CrossTenantDelegationRequest {
    targetOrgId: string;
    targetWorkspaceId: string;
    consentId: string;
    requestedScopes: string[];
    purpose: string;
    ttlSeconds?: number;
  }

  export interface WorkspaceTrustPolicyRecord {
    canonicalWorkspaceId: string;
    workspacePath: string;
    trustState: WorkspaceTrustState;
    isolationMode?: WorkspaceIsolationMode;
    updatedAt: number;
    permissions: Partial<Record<ToolPermissionCategory, ToolPermissionRule>>;
    sessionGrants?: Partial<Record<ToolPermissionCategory, 'allow_session'>>;
    pathValid: boolean;
    warning?: string;
  }

  export interface ToolPermissionEvaluation {
    decision: 'allow' | 'ask' | 'deny';
    category: ToolPermissionCategory;
    riskLevel: ExecutionRiskLevel;
    workspaceTrust: WorkspaceTrustState;
    canonicalWorkspaceId: string;
    approvalSource:
      | 'policy_auto'
      | 'session_grant'
      | 'workspace_grant'
      | 'trust_restriction'
      | 'explicit_deny'
      | 'manual_required'
      | 'fail_closed';
    reason: string;
    executionEnvironment: ExecutionEnvironmentKind;
    allowedScopes: ApprovalDecisionScope[];
    resourceSummary: string;
    destructive: boolean;
  }

  export interface ExecutionAuditEntry {
    auditId: string;
    timestamp: number;
    canonicalWorkspaceId: string;
    workspaceId: string;
    agentId?: string;
    sessionId?: string;
    runId?: string;
    parentTaskId?: string;
    childTaskId?: string;
    delegationId?: string;
    toolName: string;
    category: ToolPermissionCategory;
    riskLevel: ExecutionRiskLevel;
    resourceSummary: string;
    workspaceTrust: WorkspaceTrustState;
    decision: 'allow' | 'ask' | 'deny';
    approvalSource: string;
    approvalScope?: ApprovalDecisionScope | ToolPermissionRule;
    outcome: 'executed' | 'denied' | 'failed' | 'cancelled' | 'blocked_policy';
    reason?: string;
    error?: string;
    executionEnvironment?: ExecutionEnvironmentKind;
    executionBackend?: 'local' | 'docker';
  }

  export interface ExecutionAuditQuery {
    workspaceId?: string;
    agentId?: string;
    sessionId?: string;
    toolName?: string;
    decision?: ExecutionAuditEntry['decision'];
    outcome?: ExecutionAuditEntry['outcome'];
    limit?: number;
  }

  export interface CrossTenantDelegationAuditEntry {
    auditId: string;
    delegationId: string;
    executionId: string;
    sourceOrgId: string;
    sourceUserId: string;
    targetOrgId: string;
    targetWorkspaceId: string;
    consentId: string;
    scopes: string[];
    status: 'issued' | 'verified' | 'rejected' | 'revoked' | 'expired';
    reason?: string;
    timestamp: number;
  }
}
