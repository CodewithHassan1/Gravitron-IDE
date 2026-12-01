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

  export interface ApproveToolRequest {
    agentId: string;
    approvalId: string;
    toolCallId: string;
    approved: boolean;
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
  }

  export interface ActiveCommandExecutionSnapshot {
    commandId: string;
    agentId: string;
    workspaceId: string;
    command: string;
    description: string;
    status: 'running' | 'warning' | 'critical' | 'terminating' | CommandExecutionOutcome;
    startedAt: number;
    deadlineAt: number;
    configuredTimeoutMs: number;
    maxTimeoutMs: number;
    canExtend: boolean;
    elapsedMs?: number;
    warningLevel?: 'none' | 'subtle' | 'critical';
    outputPreview?: string;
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

  export interface StateChangedEvent {
    type: AgentEventType.StateChanged;
    agentId: string;
    state: AgentState;
    reason?: string;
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
  }

  export interface PlanUpdatedEvent {
    type: AgentEventType.PlanUpdated;
    agentId: string;
    plan: AgentPlan;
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
    };
    plan?: AgentPlan;
    activeCommandExecutions?: ActiveCommandExecutionSnapshot[];
    timeoutPolicy?: AgentTimeoutPolicy;
    sequence: number;
  }

  export type AgentEventPayload =
    | StateChangedEvent
    | StreamEventPayload
    | ToolApprovalRequestedEvent
    | PlanUpdatedEvent
    | SpecialistDelegationPayload
    | CommandExecutionUpdatedEvent
    | OrchestrationUpdatedEvent
    | RoutingDecisionMadeEvent
    | InterAgentMessageSentEvent;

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
    | 'reassigned'
    | 'skipped'
    | 'cancelled';

  export interface OrchestrationSubtask {
    id: string;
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
    startedAt?: number;
    completedAt?: number;
    resultSummary?: string;
    artifactsModified?: string[];
    verificationPassed?: boolean;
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
