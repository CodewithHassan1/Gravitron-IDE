import { AgentProtocol } from '@ag/protocol';
import { getAuthClient } from '../../utils/gateway';

export interface AgentAuthBridge {
  getTokens: () => { accessToken?: string; refreshToken?: string };
  onTokensUpdated: (accessToken: string, refreshToken?: string) => void;
  onSessionExpired: () => void;
}

let registeredAuthBridge: AgentAuthBridge | null = null;

export function registerAgentAuthBridge(bridge: AgentAuthBridge | null): void {
  registeredAuthBridge = bridge;
}

function isJwtExpired(token: string, skewMs: number = 30_000): boolean {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return true;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(base64);
    const payload = JSON.parse(json);
    if (typeof payload.exp !== 'number') return false;
    return payload.exp * 1000 <= Date.now() + skewMs;
  } catch {
    return true;
  }
}

export class AgentManager {
  private subscription: { dispose: () => void } | null = null;
  private onEventCallback: ((event: AgentProtocol.AgentEventEnvelope) => void) | null = null;

  /**
   * Safe constructor: does not access `window` or any browser globals.
   * Can safely be instantiated in any environment without throwing.
   */
  constructor() {
    // Intentionally no window/DOM access during construction
  }

  /**
   * Helper to safely get the Electron Agent API if available in browser context.
   */
  private get agentApi(): any | null {
    if (typeof window === 'undefined') {
      return null;
    }
    return (window as any).agApi?.agent || null;
  }

  /**
   * Returns true if running in a browser window with the Electron agApi.agent bridge available.
   */
  public isAvailable(): boolean {
    return this.agentApi !== null;
  }

  /**
   * Initializes the event subscription from Electron IPC.
   * Safe to call in browser after mount. Idempotent: ensures only one subscription is active.
   */
  public initialize(): void {
    if (this.subscription) {
      return; // Already subscribed
    }

    const api = this.agentApi;
    if (api?.subscribe) {
      this.subscription = api.subscribe((event: AgentProtocol.AgentEventEnvelope) => {
        if (this.onEventCallback) {
          try {
            this.onEventCallback(event);
          } catch (err) {
            console.error('[AgentManager] Error in onEvent callback:', err);
          }
        }
      });
    }
  }

  /**
   * Registers an event callback for agent events and returns an unsubscribe function.
   */
  public onEvent(callback: ((event: AgentProtocol.AgentEventEnvelope) => void) | null): () => void {
    this.onEventCallback = callback;
    return () => {
      if (this.onEventCallback === callback) {
        this.onEventCallback = null;
      }
    };
  }

  private ensureAvailable(operationName: string): any {
    const api = this.agentApi;
    if (!api) {
      throw new Error(
        `Agent IPC operation "${operationName}" failed: Electron agent bridge (window.agApi.agent) is unavailable. Ensure you are running within the Gravitron IDE desktop application.`
      );
    }
    return api;
  }

  private getStoredTokens(): { accessToken?: string; refreshToken?: string } {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
      return {};
    }
    const bridgeTokens = registeredAuthBridge?.getTokens() || {};
    let accessToken = bridgeTokens.accessToken || undefined;
    let refreshToken = bridgeTokens.refreshToken || undefined;

    try {
      if (!accessToken) {
        accessToken = localStorage.getItem('ag_access_token') || undefined;
      }
      if (!refreshToken) {
        refreshToken = localStorage.getItem('ag_refresh_token') || undefined;
      }
      if (!accessToken || !refreshToken) {
        const sessionStr = localStorage.getItem('ag_auth_session');
        if (sessionStr) {
          const parsed = JSON.parse(sessionStr);
          if (!accessToken) accessToken = parsed?.state?.accessToken || undefined;
          if (!refreshToken) refreshToken = parsed?.state?.refreshToken || undefined;
        }
      }
    } catch {
      // Safe fallback if JSON parsing fails or localStorage is restricted
    }
    return { accessToken, refreshToken };
  }

  private async ensureValidAccessToken(forceRefresh: boolean = false): Promise<string> {
    const { accessToken, refreshToken } = this.getStoredTokens();

    if (!forceRefresh && accessToken && !isJwtExpired(accessToken)) {
      return accessToken;
    }

    if (refreshToken) {
      try {
        const client = getAuthClient();
        const refreshed = await client.refresh({ refreshToken });
        if (refreshed?.accessToken) {
          if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
            try {
              localStorage.setItem('ag_access_token', refreshed.accessToken);
              localStorage.setItem('ag_refresh_token', refreshed.refreshToken || refreshToken);
            } catch {
              // ignore storage errors
            }
          }
          registeredAuthBridge?.onTokensUpdated(
            refreshed.accessToken,
            refreshed.refreshToken || refreshToken
          );
          return refreshed.accessToken;
        }
      } catch (err: any) {
        console.warn('[AgentManager] Token refresh failed:', err?.message || err);
      }
    }

    registeredAuthBridge?.onSessionExpired();
    throw new Error('Your session has expired. Please sign in again to run the agent.');
  }

  async startAgent(
    workspaceId: string,
    conversationId: string,
    prompt: string,
    providerType?: any,
    providerConfig?: any,
    model?: string,
    options?: any
  ): Promise<string> {
    const api = this.ensureAvailable('startAgent');

    // The renderer's own access token authorizes the execution in the main
    // process. It is exchanged there for an ephemeral, execution-bound
    // delegation that is never returned to the renderer.
    const accessToken = await this.ensureValidAccessToken(false);

    try {
      return await api.start(
        workspaceId,
        conversationId,
        prompt,
        providerType,
        providerConfig,
        accessToken,
        model,
        options
      );
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (msg.includes('(401)')) {
        const refreshedToken = await this.ensureValidAccessToken(true);
        return await api.start(
          workspaceId,
          conversationId,
          prompt,
          providerType,
          providerConfig,
          refreshedToken,
          model,
          options
        );
      }
      throw err;
    }
  }

  async getProviderConfig(): Promise<AgentProtocol.GetProviderConfigResponsePayload> {
    const api = this.ensureAvailable('getProviderConfig');
    return await api.getProviderConfig();
  }

  async setProviderConfig(
    config: AgentProtocol.SetProviderConfigRequestPayload
  ): Promise<{ success: boolean; isConfigured: boolean; error?: string }> {
    const api = this.ensureAvailable('setProviderConfig');
    return await api.setProviderConfig(config);
  }

  async testProviderConfig(
    config: AgentProtocol.TestProviderConfigRequestPayload
  ): Promise<AgentProtocol.TestProviderConfigResponsePayload> {
    const api = this.ensureAvailable('testProviderConfig');
    return await api.testProviderConfig(config);
  }

  async snapshot(agentId: string): Promise<AgentProtocol.AgentSnapshot | null> {
    const api = this.ensureAvailable('snapshot');
    return await api.snapshot(agentId);
  }

  approveTool(
    agentId: string,
    approvalId: string,
    toolCallId: string,
    approved: boolean,
    scope?: AgentProtocol.ApprovalDecisionScope
  ): void {
    const api = this.ensureAvailable('approveTool');
    api.approveTool(agentId, approvalId, toolCallId, approved, scope);
  }

  cancelAgent(agentId: string): void {
    const api = this.ensureAvailable('cancelAgent');
    api.cancel(agentId);
  }

  async getTimeoutPolicy(): Promise<AgentProtocol.AgentTimeoutPolicy> {
    const api = this.ensureAvailable('getTimeoutPolicy');
    return await api.getTimeoutPolicy();
  }

  async setTimeoutPolicy(
    policy: Partial<AgentProtocol.AgentTimeoutPolicy>
  ): Promise<AgentProtocol.AgentTimeoutPolicy> {
    const api = this.ensureAvailable('setTimeoutPolicy');
    return await api.setTimeoutPolicy(policy);
  }

  async extendCommandTimeout(
    agentId: string,
    commandId: string,
    additionalMs: number,
    reason?: string
  ): Promise<{
    granted: boolean;
    newTimeoutMs: number;
    deadlineAt: number;
    addedMs: number;
    reason?: string;
  }> {
    const api = this.ensureAvailable('extendCommandTimeout');
    return await api.extendCommandTimeout(agentId, commandId, additionalMs, reason);
  }

  async cancelCommand(agentId: string, commandId: string): Promise<{ cancelled: boolean }> {
    const api = this.ensureAvailable('cancelCommand');
    return await api.cancelCommand(agentId, commandId);
  }

  async getSpecialistsStatus(): Promise<AgentProtocol.SpecialistsStatusResponsePayload> {
    const api = this.ensureAvailable('getSpecialistsStatus');
    return await api.getSpecialistsStatus();
  }

  async discoverSpecialists(
    options?: AgentProtocol.DiscoverSpecialistsRequestPayload
  ): Promise<AgentProtocol.SpecialistsStatusResponsePayload> {
    const api = this.ensureAvailable('discoverSpecialists');
    return await api.discoverSpecialists(options);
  }

  async setSpecialistEnabled(
    name: string,
    enabled: boolean
  ): Promise<AgentProtocol.SpecialistsStatusResponsePayload> {
    const api = this.ensureAvailable('setSpecialistEnabled');
    return await api.setSpecialistEnabled(name, enabled);
  }

  async getEntitlements(accessToken: string): Promise<any> {
    const api = this.ensureAvailable('getEntitlements');
    return await api.getEntitlements(accessToken);
  }

  async clearEntitlements(): Promise<void> {
    if (!this.isAvailable()) return;
    await (window as any).agApi?.agent?.clearEntitlements?.();
  }

  async getProviderConnections(): Promise<any[]> {
    const api = this.ensureAvailable('getProviderConnections');
    return await api.getProviderConnections();
  }

  async refreshProviderModels(payload?: {
    providerType?: string;
    gatewayUrl?: string;
    gatewayAccessToken?: string;
  }): Promise<any[]> {
    if (!this.isAvailable()) return [];
    const gatewayAccessToken =
      payload?.gatewayAccessToken ||
      (await this.ensureValidAccessToken(false).catch(() => undefined)) ||
      registeredAuthBridge?.getTokens()?.accessToken ||
      undefined;
    return (
      (await (window as any).agApi?.agent?.refreshProviderModels?.({
        ...payload,
        gatewayAccessToken,
      })) || []
    );
  }

  async connectProvider(payload: any): Promise<any> {
    const api = this.ensureAvailable('connectProvider');
    return await api.connectProvider(payload);
  }

  async connectProviderOAuth(payload: any): Promise<any> {
    const api = this.ensureAvailable('connectProviderOAuth');
    const gatewayAccessToken =
      payload?.gatewayAccessToken ||
      (await this.ensureValidAccessToken(false).catch(() => undefined)) ||
      registeredAuthBridge?.getTokens()?.accessToken ||
      undefined;
    return await api.connectProviderOAuth({
      ...payload,
      gatewayAccessToken,
    });
  }

  async cancelProviderOAuth(): Promise<{ cancelled: boolean }> {
    if (!this.isAvailable()) return { cancelled: false };
    return (await (window as any).agApi?.agent?.cancelProviderOAuth?.()) || { cancelled: false };
  }

  async disconnectProvider(providerType: string, accountIdentity?: string): Promise<any[]> {
    const api = this.ensureAvailable('disconnectProvider');
    return await api.disconnectProvider(providerType, accountIdentity);
  }

  async switchProviderAccount(providerType: string, accountIdentity: string): Promise<any[]> {
    const api = this.ensureAvailable('switchProviderAccount');
    return await api.switchProviderAccount(providerType, accountIdentity);
  }

  async setActiveUser(userId?: string | null): Promise<any[]> {
    if (!this.isAvailable()) return [];
    return await (window as any).agApi?.agent?.setActiveUser?.(userId);
  }

  async startOrchestration(params: {
    workspaceId: string;
    conversationId: string;
    prompt: string;
    providerType?: AgentProtocol.SupportedProviderType;
    providerConfig?: any;
    model?: string;
    options?: any;
    limits?: Partial<AgentProtocol.OrchestrationLimits>;
  }): Promise<{ agentId: string; runId: string }> {
    const api = this.ensureAvailable('startOrchestration');
    const accessToken = await this.ensureValidAccessToken(false);
    return await api.startOrchestration({ ...params, accessToken });
  }

  async resumeOrchestration(params: {
    runId: string;
    workspaceId: string;
    conversationId?: string;
    prompt?: string;
    providerType?: AgentProtocol.SupportedProviderType;
    providerConfig?: any;
    model?: string;
    options?: any;
  }): Promise<{ agentId: string; runId: string }> {
    const api = this.ensureAvailable('resumeOrchestration');
    const accessToken = await this.ensureValidAccessToken(false);
    return await api.resumeOrchestration({ ...params, accessToken });
  }

  async getOrchestrationRun(
    runId: string
  ): Promise<AgentProtocol.OrchestrationRunState | null> {
    const api = this.ensureAvailable('getOrchestrationRun');
    return await api.getOrchestrationRun(runId);
  }

  async listOrchestrationRuns(
    workspaceId?: string
  ): Promise<AgentProtocol.OrchestrationRunState[]> {
    const api = this.ensureAvailable('listOrchestrationRuns');
    return await api.listOrchestrationRuns(workspaceId);
  }

  async cancelOrchestration(
    runId: string,
    pauseForResume = false
  ): Promise<{ cancelled: boolean }> {
    const api = this.ensureAvailable('cancelOrchestration');
    return await api.cancelOrchestration(runId, pauseForResume);
  }

  async retryOrchestrationSubtask(params: {
    runId: string;
    subtaskId: string;
    workspaceId?: string;
    providerType?: AgentProtocol.SupportedProviderType;
    providerConfig?: any;
  }): Promise<{ agentId: string; runId: string; subtaskId: string }> {
    const api = this.ensureAvailable('retryOrchestrationSubtask');
    const accessToken = await this.ensureValidAccessToken(false);
    return await api.retryOrchestrationSubtask({ ...params, accessToken });
  }

  async listRunCheckpoints(workspaceId?: string): Promise<AgentProtocol.AgentRunCheckpoint[]> {
    if (!this.isAvailable()) return [];
    return (await (window as any).agApi?.agent?.listRunCheckpoints?.(workspaceId)) || [];
  }

  async getRunCheckpoint(checkpointId: string): Promise<AgentProtocol.AgentRunCheckpoint | null> {
    if (!this.isAvailable()) return null;
    return (await (window as any).agApi?.agent?.getRunCheckpoint?.(checkpointId)) || null;
  }

  async revertCheckpoint(payload: {
    checkpointId: string;
    workspaceId: string;
    filePath?: string;
  }): Promise<AgentProtocol.AgentRunCheckpoint> {
    const api = this.ensureAvailable('revertCheckpoint');
    return await api.revertCheckpoint(payload);
  }

  async acceptCheckpoint(payload: {
    checkpointId: string;
    workspaceId: string;
    filePath?: string;
  }): Promise<AgentProtocol.AgentRunCheckpoint> {
    const api = this.ensureAvailable('acceptCheckpoint');
    return await api.acceptCheckpoint(payload);
  }

  async getWorkspacePolicy(
    workspaceId: string,
    sessionId?: string
  ): Promise<AgentProtocol.WorkspaceTrustPolicyRecord | null> {
    if (!this.isAvailable()) return null;
    return (await (window as any).agApi?.agent?.getWorkspacePolicy?.(workspaceId, sessionId)) || null;
  }

  async setWorkspaceTrust(
    workspaceId: string,
    trustState: AgentProtocol.WorkspaceTrustState
  ): Promise<AgentProtocol.WorkspaceTrustPolicyRecord> {
    const api = this.ensureAvailable('setWorkspaceTrust');
    return await api.setWorkspaceTrust(workspaceId, trustState);
  }

  async setWorkspaceIsolationMode(
    workspaceId: string,
    isolationMode: AgentProtocol.WorkspaceIsolationMode
  ): Promise<AgentProtocol.WorkspaceTrustPolicyRecord> {
    const api = this.ensureAvailable('setWorkspaceIsolationMode');
    return await api.setWorkspaceIsolationMode(workspaceId, isolationMode);
  }

  async setToolPermission(payload: {
    workspaceId: string;
    category: AgentProtocol.ToolPermissionCategory;
    rule: AgentProtocol.ToolPermissionRule;
    sessionId?: string;
  }): Promise<AgentProtocol.WorkspaceTrustPolicyRecord> {
    const api = this.ensureAvailable('setToolPermission');
    return await api.setToolPermission(payload);
  }

  async revokeWorkspacePermissions(payload: {
    workspaceId: string;
    revokeTrust?: boolean;
    sessionId?: string;
  }): Promise<AgentProtocol.WorkspaceTrustPolicyRecord> {
    const api = this.ensureAvailable('revokeWorkspacePermissions');
    return await api.revokeWorkspacePermissions(payload);
  }

  async listExecutionAudit(
    query?: AgentProtocol.ExecutionAuditQuery
  ): Promise<AgentProtocol.ExecutionAuditEntry[]> {
    if (!this.isAvailable()) return [];
    return (await (window as any).agApi?.agent?.listExecutionAudit?.(query)) || [];
  }

  async listRecoverableTasks(
    workspaceId?: string
  ): Promise<AgentProtocol.AgentTaskRecoveryRecord[]> {
    if (!this.isAvailable()) return [];
    return (await (window as any).agApi?.agent?.listRecoverableTasks?.(workspaceId)) || [];
  }

  async resumeTask(payload: {
    taskId: string;
    orgId?: string;
    maxIterations?: number;
  }): Promise<{ agentId: string; taskId: string }> {
    const api = this.ensureAvailable('resumeTask');
    const accessToken =
      (await this.ensureValidAccessToken(false).catch(() => undefined)) ||
      registeredAuthBridge?.getTokens()?.accessToken ||
      undefined;
    return await api.resumeTask({
      ...payload,
      accessToken,
    });
  }

  async dismissRecoverableTask(taskId: string): Promise<{ dismissed: boolean }> {
    const api = this.ensureAvailable('dismissRecoverableTask');
    return await api.dismissRecoverableTask(taskId);
  }

  dispose(): void {
    if (this.subscription) {
      try {
        this.subscription.dispose();
      } catch (err) {
        console.warn('[AgentManager] Error disposing subscription:', err);
      }
      this.subscription = null;
    }
    this.onEventCallback = null;
  }
}
