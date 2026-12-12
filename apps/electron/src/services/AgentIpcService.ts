import { ProviderFactory } from '@ag/ai-providers';
import {
AgentProtocol,
Channels,
ProtocolVersion,
ResponseEnvelope,
type AccountEntitlements,
type CloudProviderId,
type ConnectProviderRequestPayload,
type DisconnectProviderRequestPayload,
type ProviderConnectionInfo,
type RefreshProviderModelsRequestPayload
} from '@ag/protocol';
import type { DelegationContext } from '@ag/worker-ai';
import {
AgentRuntime,
DynamicSpecialistRouter,
ExecutionCheckpointStore,
MultiAgentOrchestrator,
SpecialistRegistry,
createWorkspaceOrchestrator,
verifyDelegationWithPublicKey,
} from '@ag/worker-ai';
import { randomUUID } from 'crypto';
import { app } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IpcContext } from '../ipc/IpcContext';
import { AgentCapabilityBridgeImpl } from './AgentCapabilityBridgeImpl';
import { ConfigService } from './ConfigService';
import { IIpcService,ILifecycleService,IService } from './IService';
import { IWorkspaceService } from './IWorkspaceService';
import { IntelligenceManager } from './IntelligenceManager';
import { ServiceIds } from './ServiceIds';
import { WindowService } from './WindowService';
import { IWorkspaceExecutionService } from './execution/IWorkspaceExecutionService';
import { ModelManagerService } from './models/ModelManagerService';
import { AgentTimeoutSettingsStore } from './security/AgentTimeoutSettingsStore';
import { AgentCheckpointService } from './security/AgentCheckpointService';
import {
  ExecutionPolicyService,
  resolveCanonicalWorkspace,
} from './security/ExecutionPolicyService';
import { AgentTaskRecoveryStore } from './security/AgentTaskRecoveryStore';
import {
ProviderAccountOAuthService,
type ProviderOAuthConnectOptions,
} from './security/ProviderAccountOAuthService';
import { SecureCredentialStore } from './security/SecureCredentialStore';
import type { SkillsService } from './SkillsService';
import type { AgentHooksService } from './security/AgentHooksService';

interface StartRequestPayload {
  workspaceId: string;
  conversationId: string;
  agentId?: string;
  prompt: string;
  providerType?: any;
  providerConfig?: any;
  model?: string;
  options?: any;
  // The renderer's own access token. Exchanged for an ephemeral, execution
  // bound agent delegation in the main process. The raw delegation token is
  // NEVER returned to the renderer and is NEVER persisted.
  accessToken?: string;
  orgId?: string;
}

export class AgentIpcService implements IService, ILifecycleService, IIpcService {
  public readonly id = ServiceIds.AgentIpc;
  public readonly dependencies = [
    ServiceIds.Window,
    ServiceIds.Workspace,
    ServiceIds.WorkspaceExecution,
    ServiceIds.Intelligence,
  ];
  private runtime: AgentRuntime;
  private windowService: WindowService;
  private workspaceService: IWorkspaceService;
  private credentialStore: SecureCredentialStore;
  private providerOAuthService: ProviderAccountOAuthService;
  private timeoutSettingsStore: AgentTimeoutSettingsStore;
  private checkpointService: AgentCheckpointService;
  private executionPolicyService: ExecutionPolicyService;
  private taskRecoveryStore: AgentTaskRecoveryStore;
  private configService?: ConfigService;
  private modelManagerService?: ModelManagerService;
  private skillsService?: SkillsService;
  private hooksService?: AgentHooksService;
  private cachedEntitlements: AccountEntitlements | null = null;
  private capabilityBridge: AgentCapabilityBridgeImpl;
  private routerConnected = false;
  private routerEndpoint = 'https://agent-router.org/mcp';
  private routerLastError?: string;
  private orchestrators = new Map<string, MultiAgentOrchestrator>();
  private sharedRouter = new DynamicSpecialistRouter();
  private readonly cachedPublicKeys = new Map<string, string>();

  constructor(
    windowService: WindowService,
    workspaceService: IWorkspaceService,
    workspaceExecutionService: IWorkspaceExecutionService,
    intelligenceManager: IntelligenceManager,
    credentialStore?: SecureCredentialStore,
    timeoutSettingsStore?: AgentTimeoutSettingsStore,
    configService?: ConfigService,
    modelManagerService?: ModelManagerService,
    checkpointBaseDir?: string,
    executionPolicyService?: ExecutionPolicyService,
    taskRecoveryBaseDir?: string,
    skillsService?: SkillsService,
    hooksService?: AgentHooksService
  ) {
    this.configService = configService;
    this.modelManagerService = modelManagerService;
    this.skillsService = skillsService;
    this.hooksService = hooksService;
    this.workspaceService = workspaceService;
    this.windowService = windowService;
    this.timeoutSettingsStore = timeoutSettingsStore || new AgentTimeoutSettingsStore();
    this.checkpointService = new AgentCheckpointService(
      checkpointBaseDir || this.getRunCheckpointDir()
    );
    this.executionPolicyService =
      executionPolicyService || new ExecutionPolicyService(this.getPolicyDir());
    this.taskRecoveryStore = new AgentTaskRecoveryStore(
      taskRecoveryBaseDir || this.getTaskRecoveryDir()
    );
    try {
      new ExecutionCheckpointStore(this.getCheckpointDir()).markInterruptedOnStartup();
    } catch {
      // Non-fatal startup scan
    }
    this.capabilityBridge = new AgentCapabilityBridgeImpl(
      workspaceService,
      workspaceExecutionService,
      intelligenceManager,
      this.timeoutSettingsStore,
      this.checkpointService,
      (checkpoint, agentId, workspaceId) => {
        this.broadcastCheckpointUpdate(checkpoint, agentId, workspaceId);
      },
      this.executionPolicyService
    );
    this.runtime = new AgentRuntime({ capabilityBridge: this.capabilityBridge });
    this.credentialStore = credentialStore || new SecureCredentialStore();
    this.providerOAuthService = new ProviderAccountOAuthService(
      this.credentialStore,
      this.windowService,
      this.configService
    );
  }

  public async initialize(): Promise<void> {
    this.credentialStore.ensureLoaded?.();
  }
  public async start(): Promise<void> { }
  public async stop(): Promise<void> {
    this.providerOAuthService.cancelActiveFlow('Application shutting down.');
    this.runtime.cancelAll?.();
    await this.capabilityBridge.dispose();
  }
  public async dispose(): Promise<void> {
    this.providerOAuthService.cancelActiveFlow('Service disposed.');
    this.runtime.cancelAll?.();
    await this.capabilityBridge.dispose();
  }
  public getActiveSessionCount(): number {
    return this.runtime.getActiveSessionCount();
  }

  public async health(): Promise<boolean> {
    return true;
  }

  private isProductionMode(): boolean {
    return Boolean(
      process.env.IS_PACKAGED === 'true' ||
      process.env.NODE_ENV === 'production' ||
      this.configService?.getConfig().isPackaged
    );
  }

  private getGatewayUrl(): string {
    const envUrl = process.env.AGENT_GATEWAY_URL || process.env.GATEWAY_URL;
    if (envUrl && envUrl.trim().length > 0) {
      return envUrl.trim().replace(/\/+$/, '');
    }
    const configuredUrl = this.configService?.getConfig().gatewayUrl;
    if (configuredUrl && configuredUrl.trim().length > 0) {
      return configuredUrl.trim().replace(/\/+$/, '');
    }
    if (!this.isProductionMode()) {
      return 'http://localhost:8080';
    }
    throw new Error(
      'Gateway URL is not configured. Configure your production HTTPS Gateway URL in Server Settings before starting the agent.'
    );
  }

  private getOptionalAgentHostSecret(): string | undefined {
    const fromEnv = process.env.AGENT_HOST_SECRET;
    if (fromEnv && fromEnv.trim().length > 0) {
      return fromEnv.trim();
    }
    return undefined;
  }

  private getEnvInternalPublicKey(): string | undefined {
    const pubKey = process.env.INTERNAL_PUBLIC_KEY;
    if (!pubKey || pubKey.trim().length === 0) {
      return undefined;
    }
    return pubKey.replace(/\\n/g, '\n').trim();
  }

  private async fetchGatewayPublicKey(gatewayUrl: string, accessToken: string): Promise<string> {
    let res: Response;
    try {
      res = await fetch(`${gatewayUrl}/api/v1/agent/delegation-key`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });
    } catch (networkErr: unknown) {
      const reason = networkErr instanceof Error ? networkErr.message : String(networkErr);
      throw new Error(
        `Failed to connect to Gateway at ${gatewayUrl}: ${reason}. Ensure the Gateway service is running.`
      );
    }

    if (!res.ok) {
      let detail = '';
      try {
        const errBody = (await res.json()) as { error?: string };
        if (errBody?.error) detail = `: ${errBody.error}`;
      } catch {
        // Ignore JSON parse failures
      }
      throw new Error(`Failed to retrieve delegation verification key (${res.status})${detail}`);
    }

    const body = (await res.json()) as { publicKey?: unknown };
    const pem =
      typeof body?.publicKey === 'string' ? body.publicKey.replace(/\\n/g, '\n').trim() : '';
    if (!pem) {
      throw new Error('Gateway returned an invalid delegation verification key');
    }

    this.cachedPublicKeys.set(gatewayUrl, pem);
    return pem;
  }

  /**
   * Exchanges the renderer's access token for an ephemeral, execution-bound
   * agent delegation at the Gateway (the sole trusted delegation issuer), then
   * cryptographically verifies it against the Gateway's ES256 public key and
   * execution binding. Packaged desktop clients authenticate solely with the
   * signed-in user's session JWT and resolve the public verification key from
   * Gateway (or INTERNAL_PUBLIC_KEY when explicitly pinned), without requiring
   * server-side AGENT_HOST_SECRET on end-user machines. Only metadata (never
   * the raw bearer token) is returned for the session context.
   */
  private async authorizeAgentExecution(
    workspaceId: string,
    accessToken: string,
    orgId?: string,
    model?: string,
    credentialSource?: 'subscription' | 'byok' | 'local'
  ): Promise<DelegationContext> {
    const gatewayUrl = this.getGatewayUrl();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    };
    const hostSecret = this.getOptionalAgentHostSecret();
    if (hostSecret) {
      headers['X-Agent-Host-Token'] = hostSecret;
    }

    let exchangeResponse: Response;
    try {
      exchangeResponse = await fetch(`${gatewayUrl}/api/v1/agent/delegations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspaceId, orgId, model, credentialSource }),
      });
    } catch (networkErr: unknown) {
      const reason = networkErr instanceof Error ? networkErr.message : String(networkErr);
      throw new Error(
        `Failed to connect to Gateway at ${gatewayUrl}: ${reason}. Ensure the Gateway service is running.`
      );
    }

    if (!exchangeResponse.ok) {
      let detail = '';
      try {
        const errBody = (await exchangeResponse.json()) as { error?: string };
        if (errBody?.error) detail = `: ${errBody.error}`;
      } catch {
        // Ignore JSON parse failures
      }
      throw new Error(`Delegation exchange failed (${exchangeResponse.status})${detail}`);
    }

    const exchanged = (await exchangeResponse.json()) as {
      delegation?: string;
      executionId?: string;
    };
    if (!exchanged?.delegation || !exchanged?.executionId) {
      throw new Error('Delegation exchange response is missing delegation or executionId');
    }

    let internalPublicKey = this.getEnvInternalPublicKey();
    let usedCachedKey = false;
    if (!internalPublicKey) {
      const cached = this.cachedPublicKeys.get(gatewayUrl);
      if (cached) {
        internalPublicKey = cached;
        usedCachedKey = true;
      } else {
        internalPublicKey = await this.fetchGatewayPublicKey(gatewayUrl, accessToken);
      }
    }

    // Verify before the runtime may start. The raw delegation token exists
    // only in this function's local scope and is never stored or forwarded.
    try {
      return await verifyDelegationWithPublicKey(
        exchanged.delegation,
        internalPublicKey,
        exchanged.executionId
      );
    } catch (verifyErr) {
      if (usedCachedKey) {
        this.cachedPublicKeys.delete(gatewayUrl);
        const refreshedKey = await this.fetchGatewayPublicKey(gatewayUrl, accessToken);
        if (refreshedKey !== internalPublicKey) {
          return await verifyDelegationWithPublicKey(
            exchanged.delegation,
            refreshedKey,
            exchanged.executionId
          );
        }
      }
      throw verifyErr;
    }
  }

  public registerHandlers(): Array<{
    channel: string;
    handler: (payload: any, ctx: IpcContext) => Promise<any>;
  }> {
    return [
      {
        channel: Channels.Agent.GetProviderConfigRequest,
        handler: async (_payload: void, ctx: IpcContext) => {
          const config = this.credentialStore.getProviderConfig();
          const response: ResponseEnvelope<AgentProtocol.GetProviderConfigResponsePayload> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: config,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.SetProviderConfigRequest,
        handler: async (
          payload: AgentProtocol.SetProviderConfigRequestPayload,
          ctx: IpcContext
        ) => {
          const result = this.credentialStore.setProviderConfig(payload);
          const response: ResponseEnvelope<{
            success: boolean;
            isConfigured: boolean;
            error?: string;
          }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: result,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.TestProviderConfigRequest,
        handler: async (
          payload: AgentProtocol.TestProviderConfigRequestPayload,
          ctx: IpcContext
        ) => {
          if (!payload?.apiKey && payload?.providerType !== 'local') {
            const cred = this.credentialStore.getExecutionCredential(
              payload.providerType as CloudProviderId
            );
            if (cred.kind === 'oauth_bearer' && cred.needsRefresh && cred.refreshToken) {
              try {
                if (payload.providerType === 'openai') {
                  await this.providerOAuthService.refreshOpenAIChatGPTToken(cred.refreshToken);
                } else if (payload.providerType === 'gemini') {
                  let gatewayUrl: string | undefined;
                  try {
                    gatewayUrl = this.getGatewayUrl();
                  } catch {
                    gatewayUrl = undefined;
                  }
                  await this.providerOAuthService.refreshGoogleOAuthToken(cred.refreshToken, {
                    gatewayUrl,
                  });
                }
              } catch {
                // Status updated by refresh helper cleanly
              }
            }
          }
          const result = await this.credentialStore.testProviderConnection(payload);
          const response: ResponseEnvelope<AgentProtocol.TestProviderConfigResponsePayload> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: result,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.StartRequest,
        handler: async (payload: StartRequestPayload, ctx: IpcContext) => {
          const {
            workspaceId,
            conversationId,
            agentId,
            prompt,
            providerType,
            providerConfig,
            accessToken,
            orgId,
          } = payload;

          const {
            resolvedProviderType,
            resolvedConfig,
            sessionOptions,
            delegation,
            credentialSource,
          } = await this.prepareExecutionContext(payload);

          const effectiveAgentId = agentId || randomUUID();
          this.checkpointService.beginRun({
            checkpointId: effectiveAgentId,
            workspaceId,
            agentId: effectiveAgentId,
            objective: prompt,
          });
          this.taskRecoveryStore.saveTask({
            taskId: effectiveAgentId,
            agentId: effectiveAgentId,
            workspaceId,
            conversationId,
            objective: prompt,
            state: AgentProtocol.AgentState.Planning,
            resumable: false,
            completedToolCalls: [],
            conversationHistory: [{ role: 'user', content: prompt }],
            checkpointId: effectiveAgentId,
            iterationCount: 0,
            maxIterations:
              typeof sessionOptions?.maxIterations === 'number' ? sessionOptions.maxIterations : 25,
            continuationCount:
              typeof sessionOptions?.continuationCount === 'number'
                ? sessionOptions.continuationCount
                : 0,
            maxContinuations:
              typeof sessionOptions?.maxContinuations === 'number'
                ? sessionOptions.maxContinuations
                : 3,
            providerType: resolvedProviderType,
            model: sessionOptions?.model,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });

          let effectivePrompt = prompt;
          if (this.skillsService) {
            try {
              const skillCtx = await this.skillsService.getActiveSkillsContext(workspaceId);
              if (skillCtx.contextBlock) {
                effectivePrompt = `${skillCtx.contextBlock}\n\nUser Request:\n${prompt}`;
              }
            } catch {
              // Do not block agent run if skills directory is unreadable
            }
          }

          const createdAgentId = this.runtime.startAgent(
            workspaceId,
            conversationId,
            effectivePrompt,
            resolvedProviderType,
            resolvedConfig,
            (agentEvent) => {
              this.emitAgentEvent(
                resolvedProviderType,
                credentialSource,
                agentEvent,
                sessionOptions?.model
              );
            },
            delegation,
            effectiveAgentId,
            sessionOptions
          );

          const response: ResponseEnvelope<AgentProtocol.StartResponse> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: { agentId: createdAgentId },
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.CancelRequest,
        handler: async (payload: { agentId: string }, ctx: IpcContext) => {
          this.runtime.cancelAgent(payload.agentId);
          this.executionPolicyService.endSession(payload.agentId);

          const response: ResponseEnvelope<void> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: undefined,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ApproveToolRequest,
        handler: async (
          payload: {
            agentId: string;
            approvalId: string;
            toolCallId: string;
            approved: boolean;
            scope?: AgentProtocol.ApprovalDecisionScope;
          },
          ctx: IpcContext
        ) => {
          if (!payload?.agentId || !payload?.approvalId || !payload?.toolCallId) {
            throw new Error('agentId, approvalId, and toolCallId are required');
          }

          const pending = this.runtime.getPendingApproval(payload.agentId);
          if (
            !pending ||
            pending.approvalId !== payload.approvalId ||
            pending.toolCallId !== payload.toolCallId
          ) {
            throw new Error(
              'No matching active pending approval for this agent session (forged or stale approval rejected).'
            );
          }

          const workspacePath = await this.resolveWorkspacePathForPolicy(pending.workspaceId);
          const category = pending.riskCategory || 'terminal_execute';
          const applied = this.executionPolicyService.applyApprovalDecision({
            workspacePath,
            sessionId: payload.agentId,
            category,
            destructive: Boolean(pending.destructive),
            approved: Boolean(payload.approved),
            scope: payload.scope,
          });

          this.runtime.approveTool(
            payload.agentId,
            payload.approvalId,
            payload.toolCallId,
            applied.effectiveApproved,
            applied.appliedScope
          );

          const response: ResponseEnvelope<void> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: undefined,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.SnapshotRequest,
        handler: async (payload: { agentId: string }, ctx: IpcContext) => {
          const snapshot = this.runtime.getSnapshot(payload.agentId);

          const response: ResponseEnvelope<AgentProtocol.AgentSnapshot | null> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: snapshot,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.GetTimeoutPolicyRequest,
        handler: async () => {
          return this.timeoutSettingsStore.getPolicy();
        },
      },
      {
        channel: Channels.Agent.SetTimeoutPolicyRequest,
        handler: async (payload: Partial<AgentProtocol.AgentTimeoutPolicy>) => {
          return this.timeoutSettingsStore.setPolicy(payload || {});
        },
      },
      {
        channel: Channels.Agent.ExtendCommandTimeoutRequest,
        handler: async (payload: {
          agentId: string;
          commandId: string;
          additionalMs: number;
          reason?: string;
        }) => {
          if (!payload?.agentId || !payload?.commandId) {
            throw new Error('agentId and commandId are required to extend command timeout');
          }
          const snapshot = this.runtime.getSnapshot(payload.agentId);
          if (!snapshot) {
            return {
              granted: false,
              newTimeoutMs: 0,
              deadlineAt: 0,
              addedMs: 0,
              reason: 'Active agent session not found.',
            };
          }
          return await this.capabilityBridge.extendCommandTimeout(
            {
              agentId: payload.agentId,
              workspaceId: snapshot.workspaceId,
              signal: new AbortController().signal,
            },
            payload.commandId,
            payload.additionalMs,
            'user',
            payload.reason
          );
        },
      },
      {
        channel: Channels.Agent.CancelCommandRequest,
        handler: async (payload: { agentId: string; commandId: string }) => {
          if (!payload?.agentId || !payload?.commandId) {
            return { cancelled: false };
          }
          const snapshot = this.runtime.getSnapshot(payload.agentId);
          if (!snapshot) {
            return { cancelled: false };
          }
          const cancelled = await this.capabilityBridge.cancelCommand(
            {
              agentId: payload.agentId,
              workspaceId: snapshot.workspaceId,
              signal: new AbortController().signal,
            },
            payload.commandId
          );
          return { cancelled };
        },
      },
      {
        channel: Channels.Agent.GetSpecialistsStatusRequest,
        handler: async () => {
          return this.buildSpecialistsStatusPayload();
        },
      },
      {
        channel: Channels.Agent.DiscoverSpecialistsRequest,
        handler: async (payload?: AgentProtocol.DiscoverSpecialistsRequestPayload) => {
          const endpoint = payload?.endpoint?.trim() || this.routerEndpoint;
          this.routerEndpoint = endpoint;
          const res = await this.runtime.connectAgentRouter({
            endpoint,
            timeoutMs: payload?.timeoutMs || 15000,
          });
          this.routerConnected = res.connected;
          this.routerLastError = res.error;
          return this.buildSpecialistsStatusPayload();
        },
      },
      {
        channel: Channels.Agent.SetSpecialistEnabledRequest,
        handler: async (payload: AgentProtocol.SetSpecialistEnabledRequestPayload) => {
          if (!payload?.name) {
            throw new Error('Specialist name is required');
          }
          const ok = payload.enabled
            ? this.runtime.enableSpecialist(payload.name)
            : this.runtime.disableSpecialist(payload.name);
          const status = this.buildSpecialistsStatusPayload();
          if (!ok) {
            return {
              ...status,
              error: `Specialist '${payload.name}' is excluded or not on the approved allowlist.`,
            };
          }
          return status;
        },
      },
      {
        channel: Channels.Agent.GetEntitlementsRequest,
        handler: async (payload: { accessToken?: string }) => {
          if (!payload?.accessToken) {
            throw new Error('Access token is required to fetch account entitlements.');
          }
          const gatewayUrl = this.getGatewayUrl();
          const res = await fetch(`${gatewayUrl}/api/v1/account/entitlements`, {
            method: 'GET',
            cache: 'no-store',
            headers: {
              Authorization: `Bearer ${payload.accessToken}`,
            },
          });
          if (!res.ok) {
            const body = await res.json().catch(() => ({} as any));
            throw new Error(body?.error || `Failed to retrieve entitlements (${res.status})`);
          }
          const data = (await res.json()) as AccountEntitlements;
          this.cachedEntitlements = data;
          return data;
        },
      },
      {
        channel: Channels.Agent.ClearEntitlementsRequest,
        handler: async () => {
          this.cachedEntitlements = null;
          return { cleared: true };
        },
      },
      {
        channel: Channels.Agent.GetProviderConnectionsRequest,
        handler: async (_payload: void, ctx: IpcContext) => {
          const connections = this.credentialStore.getProviderConnections();
          const response: ResponseEnvelope<ProviderConnectionInfo[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: connections,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.RefreshProviderModelsRequest,
        handler: async (payload: RefreshProviderModelsRequestPayload | undefined, ctx: IpcContext) => {
          const targetProvider = payload?.providerType;
          const refreshTargets = targetProvider
            ? ([targetProvider] as const)
            : (['gemini', 'openai', 'anthropic'] as const);
          for (const pt of refreshTargets) {
            if (pt === 'anthropic') continue;
            const cred = this.credentialStore.getExecutionCredential(pt);
            if (cred.kind === 'oauth_bearer' && cred.needsRefresh && cred.refreshToken) {
              try {
                if (pt === 'openai') {
                  await this.providerOAuthService.refreshOpenAIChatGPTToken(cred.refreshToken);
                } else if (pt === 'gemini') {
                  let gwUrl = payload?.gatewayUrl;
                  if (!gwUrl) {
                    try {
                      gwUrl = this.getGatewayUrl();
                    } catch {
                      gwUrl = undefined;
                    }
                  }
                  await this.providerOAuthService.refreshGoogleOAuthToken(cred.refreshToken, {
                    gatewayUrl: gwUrl,
                    gatewayAccessToken: payload?.gatewayAccessToken,
                  });
                }
              } catch {
                // Status updated by refresh helper cleanly
              }
            }
          }
          const connections = await this.credentialStore.refreshProviderModels(targetProvider);
          const response: ResponseEnvelope<ProviderConnectionInfo[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: connections,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ConnectProviderRequest,
        handler: async (payload: ConnectProviderRequestPayload, ctx: IpcContext) => {
          const connection = await this.credentialStore.connectProvider(payload);
          const response: ResponseEnvelope<ProviderConnectionInfo> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: connection,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ConnectProviderOAuthRequest,
        handler: async (payload: ProviderOAuthConnectOptions, ctx: IpcContext) => {
          const connection = await this.providerOAuthService.connectProviderWithOAuth(payload);
          const response: ResponseEnvelope<ProviderConnectionInfo> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: connection,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.CancelProviderOAuthRequest,
        handler: async (_payload: void, ctx: IpcContext) => {
          const result = this.providerOAuthService.cancelActiveFlow();
          const response: ResponseEnvelope<{ cancelled: boolean }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: result,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.DisconnectProviderRequest,
        handler: async (payload: DisconnectProviderRequestPayload, ctx: IpcContext) => {
          const connections = this.credentialStore.disconnectProvider(
            payload.providerType,
            payload.accountIdentity
          );
          const response: ResponseEnvelope<ProviderConnectionInfo[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: connections,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.SwitchProviderAccountRequest,
        handler: async (
          payload: { providerType: 'gemini' | 'openai' | 'anthropic'; accountIdentity: string },
          ctx: IpcContext
        ) => {
          const connections = this.credentialStore.switchProviderAccount(
            payload.providerType,
            payload.accountIdentity
          );
          const response: ResponseEnvelope<ProviderConnectionInfo[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: connections,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.SetActiveUserRequest,
        handler: async (payload: { userId?: string | null }, ctx: IpcContext) => {
          this.credentialStore.setActiveUserId(payload?.userId);
          const connections = this.credentialStore.getProviderConnections();
          const response: ResponseEnvelope<ProviderConnectionInfo[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: connections,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.StartOrchestrationRequest,
        handler: async (
          payload: StartRequestPayload & { limits?: Partial<AgentProtocol.OrchestrationLimits> },
          ctx: IpcContext
        ) => {
          const {
            resolvedProviderType,
            resolvedConfig,
            sessionOptions,
            delegation,
            credentialSource,
          } = await this.prepareExecutionContext(payload);

          const agentId = payload.agentId || randomUUID();
          const runId = randomUUID();
          this.checkpointService.beginRun({
            checkpointId: runId,
            workspaceId: payload.workspaceId,
            agentId,
            runId,
            objective: payload.prompt,
          });
          this.checkpointService.registerAgentAlias(agentId, runId);
          const provider = ProviderFactory.createProvider(resolvedProviderType, resolvedConfig);
          const orchestrator = createWorkspaceOrchestrator({
            checkpointDir: this.getCheckpointDir(),
            router: this.sharedRouter,
            sessionCtx: {
              workspaceId: payload.workspaceId,
              delegation,
              providerType: resolvedProviderType,
              providerConfig: resolvedConfig,
              provider,
              toolRegistry: this.runtime.getToolRegistry(),
              capabilityBridge: this.capabilityBridge,
              sessionOptions,
              routingContext: {
                providerType: resolvedProviderType,
                isLocalOnly: resolvedProviderType === 'local',
                mcpConnected: this.routerConnected,
                specialistRegistry: this.runtime.getSpecialistRegistry(),
              },
              onSessionCreated: (s) => {
                this.checkpointService.registerAgentAlias(s.id, runId);
                this.runtime.registerSession(s);
              },
              onSessionFinished: (id) => this.runtime.unregisterSession(id),
              emitEvent: (agentEvent) => {
                this.emitAgentEvent(
                  resolvedProviderType,
                  credentialSource,
                  agentEvent,
                  sessionOptions?.model
                );
              },
            },
          });

          this.orchestrators.set(runId, orchestrator);
          orchestrator
            .startRun({
              runId,
              agentId,
              workspaceId: payload.workspaceId,
              conversationId: payload.conversationId,
              objective: payload.prompt,
              routingContext: {
                providerType: resolvedProviderType,
                isLocalOnly: resolvedProviderType === 'local',
                mcpConnected: this.routerConnected,
                specialistRegistry: this.runtime.getSpecialistRegistry(),
              },
              limits: payload.limits,
            })
            .catch((err) => {
              console.error(`Orchestration run ${runId} failed:`, err);
            });

          const response: ResponseEnvelope<{ agentId: string; runId: string }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: { agentId, runId },
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ResumeOrchestrationRequest,
        handler: async (
          payload: StartRequestPayload & { runId: string },
          ctx: IpcContext
        ) => {
          if (!payload?.runId) {
            throw new Error('runId is required to resume orchestration');
          }
          const store = new ExecutionCheckpointStore(this.getCheckpointDir());
          const existing = store.loadRun(payload.runId);
          if (!existing) {
            throw new Error(`Orchestration run '${payload.runId}' not found`);
          }
          if (existing.phase === 'completed') {
            throw new Error(`Orchestration run '${payload.runId}' is already completed.`);
          }
          if (!existing.resumable) {
            throw new Error(
              `Orchestration run '${payload.runId}' is not safely resumable (phase: ${existing.phase}).`
            );
          }
          if (!fs.existsSync(existing.workspaceId)) {
            throw new Error(
              `Cannot resume orchestration '${payload.runId}': workspace '${existing.workspaceId}' no longer exists.`
            );
          }
          if (this.executionPolicyService.isPolicyStoreCorrupt()) {
            throw new Error(
              'Execution policy store is corrupted (fail-closed). Reset workspace trust policy before resuming.'
            );
          }

          // Expire stale session grants for old parent & child agent sessions before resuming
          this.executionPolicyService.endSession(existing.agentId);
          for (const sub of existing.subtasks) {
            if (sub.assignedAgentId) {
              this.executionPolicyService.endSession(sub.assignedAgentId);
            }
          }

          const {
            resolvedProviderType,
            resolvedConfig,
            sessionOptions,
            delegation,
            credentialSource,
          } = await this.prepareExecutionContext({
            ...payload,
            workspaceId: payload.workspaceId || existing.workspaceId,
            prompt: payload.prompt || existing.objective,
          });

          const agentId = payload.agentId || existing.agentId || randomUUID();
          this.checkpointService.beginRun({
            checkpointId: payload.runId,
            workspaceId: existing.workspaceId,
            agentId,
            runId: payload.runId,
            objective: payload.prompt || existing.objective,
          });
          this.checkpointService.registerAgentAlias(agentId, payload.runId);
          const provider = ProviderFactory.createProvider(resolvedProviderType, resolvedConfig);
          const orchestrator = createWorkspaceOrchestrator({
            checkpointDir: this.getCheckpointDir(),
            router: this.sharedRouter,
            sessionCtx: {
              workspaceId: existing.workspaceId,
              delegation,
              providerType: resolvedProviderType,
              providerConfig: resolvedConfig,
              provider,
              toolRegistry: this.runtime.getToolRegistry(),
              capabilityBridge: this.capabilityBridge,
              sessionOptions,
              routingContext: {
                providerType: resolvedProviderType,
                isLocalOnly: resolvedProviderType === 'local',
                mcpConnected: this.routerConnected,
                specialistRegistry: this.runtime.getSpecialistRegistry(),
              },
              onSessionCreated: (s) => {
                this.checkpointService.registerAgentAlias(s.id, payload.runId);
                this.runtime.registerSession(s);
              },
              onSessionFinished: (id) => this.runtime.unregisterSession(id),
              emitEvent: (agentEvent) => {
                this.emitAgentEvent(
                  resolvedProviderType,
                  credentialSource,
                  agentEvent,
                  sessionOptions?.model
                );
              },
            },
          });

          this.orchestrators.set(payload.runId, orchestrator);
          orchestrator
            .resumeRun(
              payload.runId,
              {
                providerType: resolvedProviderType,
                isLocalOnly: resolvedProviderType === 'local',
                mcpConnected: this.routerConnected,
                specialistRegistry: this.runtime.getSpecialistRegistry(),
              },
              agentId
            )
            .catch((err) => {
              console.error(`Orchestration resume ${payload.runId} failed:`, err);
            });

          const response: ResponseEnvelope<{ agentId: string; runId: string }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: { agentId, runId: payload.runId },
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.GetOrchestrationRunRequest,
        handler: async (payload: { runId: string }, ctx: IpcContext) => {
          const active = this.orchestrators.get(payload.runId)?.getRun(payload.runId);
          const run = active || new ExecutionCheckpointStore(this.getCheckpointDir()).loadRun(payload.runId);
          const response: ResponseEnvelope<AgentProtocol.OrchestrationRunState | null> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: run,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ListOrchestrationRunsRequest,
        handler: async (payload: { workspaceId?: string }, ctx: IpcContext) => {
          const runs = new ExecutionCheckpointStore(this.getCheckpointDir()).listRuns(payload?.workspaceId);
          const response: ResponseEnvelope<AgentProtocol.OrchestrationRunState[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: runs,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.CancelOrchestrationRequest,
        handler: async (payload: { runId: string; pauseForResume?: boolean }, ctx: IpcContext) => {
          const orchestrator = this.orchestrators.get(payload.runId);
          const cancelled = orchestrator
            ? orchestrator.cancelRun(payload.runId, Boolean(payload.pauseForResume))
            : false;
          const response: ResponseEnvelope<{ cancelled: boolean }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: { cancelled },
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.RetryOrchestrationSubtaskRequest,
        handler: async (
          payload: StartRequestPayload & { runId: string; subtaskId: string },
          ctx: IpcContext
        ) => {
          if (!payload?.runId || !payload?.subtaskId) {
            throw new Error('runId and subtaskId are required to retry an orchestration subtask');
          }
          const store = new ExecutionCheckpointStore(this.getCheckpointDir());
          const existing = store.loadRun(payload.runId);
          if (!existing) {
            throw new Error(`Orchestration run '${payload.runId}' not found`);
          }
          if (existing.phase === 'completed') {
            throw new Error(`Orchestration run '${payload.runId}' is already completed.`);
          }
          if (!fs.existsSync(existing.workspaceId)) {
            throw new Error(
              `Cannot retry subtask '${payload.subtaskId}': workspace '${existing.workspaceId}' no longer exists.`
            );
          }
          if (this.executionPolicyService.isPolicyStoreCorrupt()) {
            throw new Error(
              'Execution policy store is corrupted (fail-closed). Reset workspace trust policy before retrying.'
            );
          }
          const targetSub = existing.subtasks.find((s) => s.id === payload.subtaskId);
          if (!targetSub) {
            throw new Error(`Subtask '${payload.subtaskId}' not found in run '${payload.runId}'`);
          }
          if (targetSub.status === 'completed') {
            throw new Error(`Subtask '${payload.subtaskId}' is already completed and cannot be rerun.`);
          }
          if (targetSub.status === 'failed' && targetSub.retryableFailure === false) {
            throw new Error(
              `Subtask '${payload.subtaskId}' failed with a non-retryable error (${targetSub.failureCategory || 'policy/auth'}).`
            );
          }

          // Expire stale session grants for parent and target child before retry
          this.executionPolicyService.endSession(existing.agentId);
          if (targetSub.assignedAgentId) {
            this.executionPolicyService.endSession(targetSub.assignedAgentId);
          }

          const {
            resolvedProviderType,
            resolvedConfig,
            sessionOptions,
            delegation,
            credentialSource,
          } = await this.prepareExecutionContext({
            ...payload,
            workspaceId: payload.workspaceId || existing.workspaceId,
            prompt: payload.prompt || existing.objective,
          });

          const agentId = payload.agentId || existing.agentId || randomUUID();
          this.checkpointService.registerAgentAlias(agentId, payload.runId);
          const provider = ProviderFactory.createProvider(resolvedProviderType, resolvedConfig);
          const orchestrator = createWorkspaceOrchestrator({
            checkpointDir: this.getCheckpointDir(),
            router: this.sharedRouter,
            sessionCtx: {
              workspaceId: existing.workspaceId,
              delegation,
              providerType: resolvedProviderType,
              providerConfig: resolvedConfig,
              provider,
              toolRegistry: this.runtime.getToolRegistry(),
              capabilityBridge: this.capabilityBridge,
              sessionOptions,
              routingContext: {
                providerType: resolvedProviderType,
                isLocalOnly: resolvedProviderType === 'local',
                mcpConnected: this.routerConnected,
                specialistRegistry: this.runtime.getSpecialistRegistry(),
              },
              onSessionCreated: (s) => {
                this.checkpointService.registerAgentAlias(s.id, payload.runId);
                this.runtime.registerSession(s);
              },
              onSessionFinished: (id) => this.runtime.unregisterSession(id),
              emitEvent: (agentEvent) => {
                this.emitAgentEvent(
                  resolvedProviderType,
                  credentialSource,
                  agentEvent,
                  sessionOptions?.model
                );
              },
            },
          });

          this.orchestrators.set(payload.runId, orchestrator);
          orchestrator
            .retrySubtask(
              payload.runId,
              payload.subtaskId,
              {
                providerType: resolvedProviderType,
                isLocalOnly: resolvedProviderType === 'local',
                mcpConnected: this.routerConnected,
                specialistRegistry: this.runtime.getSpecialistRegistry(),
              },
              agentId
            )
            .catch((err) => {
              console.error(
                `Orchestration subtask retry ${payload.runId}/${payload.subtaskId} failed:`,
                err
              );
            });

          const response: ResponseEnvelope<{
            agentId: string;
            runId: string;
            subtaskId: string;
          }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: { agentId, runId: payload.runId, subtaskId: payload.subtaskId },
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ListRunCheckpointsRequest,
        handler: async (payload: { workspaceId?: string } | undefined, ctx: IpcContext) => {
          const checkpoints = this.checkpointService.listCheckpoints(payload?.workspaceId);
          const response: ResponseEnvelope<AgentProtocol.AgentRunCheckpoint[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: checkpoints,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.GetRunCheckpointRequest,
        handler: async (payload: { checkpointId: string }, ctx: IpcContext) => {
          if (!payload?.checkpointId || typeof payload.checkpointId !== 'string') {
            throw new Error('checkpointId is required');
          }
          const checkpoint = this.checkpointService.getCheckpoint(payload.checkpointId);
          const response: ResponseEnvelope<AgentProtocol.AgentRunCheckpoint | null> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: checkpoint,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.RevertCheckpointRequest,
        handler: async (
          payload: { checkpointId: string; workspaceId: string; filePath?: string },
          ctx: IpcContext
        ) => {
          if (!payload?.checkpointId || !payload?.workspaceId) {
            throw new Error('checkpointId and workspaceId are required to revert checkpoint');
          }
          let workspaceRoot: string | undefined;
          if (typeof (this.workspaceService as any)?.workspaceInfo === 'function') {
            try {
              const info = await (this.workspaceService as any).workspaceInfo(payload.workspaceId);
              if (info?.path && !info.isFile) {
                workspaceRoot = info.path;
              }
            } catch {
              // Fall back to registered workspace write handler if workspaceInfo unavailable in test mocks
            }
          }
          const writeHandler = this.workspaceService
            .registerHandlers()
            .find((h) => h.channel === Channels.Workspace.WriteFile)?.handler;
          const updated = await this.checkpointService.revertCheckpoint({
            checkpointId: payload.checkpointId,
            workspaceId: payload.workspaceId,
            workspaceRoot,
            filePath: payload.filePath,
            restoreExistingFile: writeHandler
              ? async (relPath, content) => {
                  await writeHandler(
                    {
                      workspaceId: payload.workspaceId,
                      path: relPath,
                      content,
                    },
                    ctx
                  );
                }
              : undefined,
          });
          this.broadcastCheckpointUpdate(updated, updated.agentId, updated.workspaceId);
          const response: ResponseEnvelope<AgentProtocol.AgentRunCheckpoint> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: updated,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.AcceptCheckpointRequest,
        handler: async (
          payload: { checkpointId: string; workspaceId: string; filePath?: string },
          ctx: IpcContext
        ) => {
          if (!payload?.checkpointId || !payload?.workspaceId) {
            throw new Error('checkpointId and workspaceId are required to accept checkpoint');
          }
          const updated = this.checkpointService.acceptCheckpoint({
            checkpointId: payload.checkpointId,
            workspaceId: payload.workspaceId,
            filePath: payload.filePath,
          });
          this.broadcastCheckpointUpdate(updated, updated.agentId, updated.workspaceId);
          const response: ResponseEnvelope<AgentProtocol.AgentRunCheckpoint> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: updated,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.GetWorkspacePolicyRequest,
        handler: async (
          payload: { workspaceId: string; sessionId?: string },
          ctx: IpcContext
        ) => {
          if (!payload?.workspaceId || typeof payload.workspaceId !== 'string') {
            throw new Error('workspaceId is required');
          }
          const workspacePath = await this.resolveWorkspacePathForPolicy(payload.workspaceId);
          const sessionId = await this.validatePolicySession(workspacePath, payload.sessionId);
          const policy = this.executionPolicyService.getWorkspacePolicy(
            workspacePath,
            sessionId
          );
          const response: ResponseEnvelope<AgentProtocol.WorkspaceTrustPolicyRecord> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: policy,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.SetWorkspaceTrustRequest,
        handler: async (
          payload: { workspaceId: string; trustState: AgentProtocol.WorkspaceTrustState },
          ctx: IpcContext
        ) => {
          if (!payload?.workspaceId || typeof payload.workspaceId !== 'string') {
            throw new Error('workspaceId is required');
          }
          const workspacePath = await this.resolveWorkspacePathForPolicy(payload.workspaceId);
          const updated = this.executionPolicyService.setWorkspaceTrust(
            workspacePath,
            payload.trustState
          );
          this.executionPolicyService.recordAuditEvent({
            workspaceId: workspacePath,
            toolName: 'workspace_trust_update',
            category: 'file_read',
            riskLevel: 'low',
            resourceSummary: `Workspace trust set to ${updated.trustState}`,
            workspaceTrust: updated.trustState,
            decision: 'allow',
            approvalSource: 'explicit_user_decision',
            outcome: 'executed',
          });
          const response: ResponseEnvelope<AgentProtocol.WorkspaceTrustPolicyRecord> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: updated,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.SetWorkspaceIsolationModeRequest,
        handler: async (
          payload: { workspaceId: string; isolationMode: AgentProtocol.WorkspaceIsolationMode },
          ctx: IpcContext
        ) => {
          if (!payload?.workspaceId || typeof payload.workspaceId !== 'string') {
            throw new Error('workspaceId is required');
          }
          const workspacePath = await this.resolveWorkspacePathForPolicy(payload.workspaceId);
          const updated = this.executionPolicyService.setWorkspaceIsolationMode(
            workspacePath,
            payload.isolationMode
          );
          const response: ResponseEnvelope<AgentProtocol.WorkspaceTrustPolicyRecord> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: updated,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.SetToolPermissionRequest,
        handler: async (
          payload: {
            workspaceId: string;
            category: AgentProtocol.ToolPermissionCategory;
            rule: AgentProtocol.ToolPermissionRule;
            sessionId?: string;
          },
          ctx: IpcContext
        ) => {
          if (!payload?.workspaceId || !payload?.category || !payload?.rule) {
            throw new Error('workspaceId, category, and rule are required');
          }
          const workspacePath = await this.resolveWorkspacePathForPolicy(payload.workspaceId);
          const sessionId = await this.validatePolicySession(workspacePath, payload.sessionId);
          const updated = this.executionPolicyService.setToolPermission(
            workspacePath,
            payload.category,
            payload.rule,
            sessionId
          );
          this.executionPolicyService.recordAuditEvent({
            workspaceId: workspacePath,
            sessionId,
            toolName: 'permission_policy_update',
            category: payload.category,
            riskLevel: payload.category === 'file_delete' ? 'high' : 'medium',
            resourceSummary: `${payload.category} permission set to ${payload.rule}`,
            workspaceTrust: updated.trustState,
            decision: payload.rule === 'deny' ? 'deny' : payload.rule === 'ask' ? 'ask' : 'allow',
            approvalSource: 'explicit_user_decision',
            approvalScope: payload.rule,
            outcome: payload.rule === 'deny' ? 'denied' : 'executed',
          });
          const response: ResponseEnvelope<AgentProtocol.WorkspaceTrustPolicyRecord> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: updated,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.RevokeWorkspacePermissionsRequest,
        handler: async (
          payload: { workspaceId: string; revokeTrust?: boolean; sessionId?: string },
          ctx: IpcContext
        ) => {
          if (!payload?.workspaceId || typeof payload.workspaceId !== 'string') {
            throw new Error('workspaceId is required');
          }
          const workspacePath = await this.resolveWorkspacePathForPolicy(payload.workspaceId);
          const sessionId = await this.validatePolicySession(workspacePath, payload.sessionId);
          const updated = this.executionPolicyService.revokeWorkspacePermissions(workspacePath, {
            revokeTrust: Boolean(payload.revokeTrust),
            sessionId,
          });
          this.executionPolicyService.recordAuditEvent({
            workspaceId: workspacePath,
            sessionId,
            toolName: 'permission_grants_revoked',
            category: 'file_write',
            riskLevel: 'medium',
            resourceSummary: payload.revokeTrust ? 'Workspace trust and grants revoked' : 'Permission grants revoked',
            workspaceTrust: updated.trustState,
            decision: 'deny',
            approvalSource: 'explicit_user_revocation',
            outcome: 'denied',
          });
          const response: ResponseEnvelope<AgentProtocol.WorkspaceTrustPolicyRecord> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: updated,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ListExecutionAuditRequest,
        handler: async (
          payload: AgentProtocol.ExecutionAuditQuery | undefined,
          ctx: IpcContext
        ) => {
          const query = payload ? { ...payload } : {};
          if (query.workspaceId) {
            query.workspaceId = await this.resolveWorkspacePathForPolicy(query.workspaceId);
          }
          const entries = this.executionPolicyService.listAuditEvents(query);
          const response: ResponseEnvelope<AgentProtocol.ExecutionAuditEntry[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: entries,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ListRecoverableTasksRequest,
        handler: async (payload: { workspaceId?: string } | undefined, ctx: IpcContext) => {
          const workspacePath = payload?.workspaceId
            ? await this.resolveWorkspacePathForPolicy(payload.workspaceId)
            : undefined;
          const tasks = this.taskRecoveryStore.listTasks(workspacePath);
          const response: ResponseEnvelope<AgentProtocol.AgentTaskRecoveryRecord[]> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: tasks,
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.DismissRecoverableTaskRequest,
        handler: async (payload: { taskId: string }, ctx: IpcContext) => {
          if (!payload?.taskId || typeof payload.taskId !== 'string') {
            throw new Error('taskId is required');
          }
          const dismissed = this.taskRecoveryStore.dismissTask(payload.taskId);
          const response: ResponseEnvelope<{ dismissed: boolean }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: { dismissed },
          };
          return response;
        },
      },
      {
        channel: Channels.Agent.ResumeTaskRequest,
        handler: async (
          payload: {
            taskId: string;
            accessToken?: string;
            orgId?: string;
            maxIterations?: number;
          },
          ctx: IpcContext
        ) => {
          if (!payload?.taskId || typeof payload.taskId !== 'string') {
            throw new Error('taskId is required to resume a task');
          }
          const record = this.taskRecoveryStore.getTask(payload.taskId);
          if (!record) {
            throw new Error(`Recoverable task '${payload.taskId}' was not found.`);
          }
          if (!record.resumable) {
            throw new Error(
              `Task '${payload.taskId}' is not safely resumable (state: ${record.state}, stopReason: ${record.stopReason || 'none'}).`
            );
          }
          if (record.continuationCount >= record.maxContinuations) {
            throw new Error(
              `Task '${payload.taskId}' has reached its maximum continuation budget (${record.maxContinuations}).`
            );
          }

          // Revalidate workspace identity, trust/policy integrity, and expire stale session grants
          const workspacePath = await this.resolveWorkspacePathForPolicy(record.workspaceId);
          const resolvedWs = resolveCanonicalWorkspace(workspacePath);
          if (!resolvedWs.pathValid) {
            throw new Error(
              resolvedWs.warning ||
                `Cannot resume task: workspace '${record.workspaceId}' is missing or invalid.`
            );
          }
          if (this.executionPolicyService.isPolicyStoreCorrupt()) {
            throw new Error(
              'Cannot resume task: stored execution policy is malformed; failing closed.'
            );
          }
          this.executionPolicyService.endSession(record.agentId);

          const nextContinuation = record.continuationCount + 1;
          const completedSteps = (record.plan?.steps || []).filter(
            (s) => s.status === 'completed' || s.status === 'skipped'
          );
          const remainingSteps = (record.plan?.steps || []).filter(
            (s) => s.status !== 'completed' && s.status !== 'skipped'
          );
          const completedToolsSummary =
            record.completedToolCalls.length > 0
              ? record.completedToolCalls
                  .filter((t) => t.outcome === 'executed')
                  .slice(-15)
                  .map((t) => `- ${t.toolName} (${t.toolCallId}): ${t.resourceSummary}`)
                  .join('\n')
              : 'None recorded.';

          const resumePrompt = [
            `Resume interrupted task (continuation ${nextContinuation}/${record.maxContinuations}).`,
            `Original user objective: ${record.objective}`,
            completedSteps.length > 0
              ? `Completed plan steps (DO NOT restart or duplicate):\n${completedSteps
                  .map((s) => `- [completed] ${s.id}: ${s.description}`)
                  .join('\n')}`
              : '',
            remainingSteps.length > 0
              ? `Remaining unfinished steps:\n${remainingSteps
                  .map((s) => `- [${s.status}] ${s.id}: ${s.description}`)
                  .join('\n')}`
              : 'Inspect current workspace state and finish any remaining unverified work.',
            `Already-completed tool operations (DO NOT blindly replay):\n${completedToolsSummary}`,
          ]
            .filter(Boolean)
            .join('\n\n');

          const {
            resolvedProviderType,
            resolvedConfig,
            sessionOptions,
            delegation,
            credentialSource,
          } = await this.prepareExecutionContext({
            workspaceId: record.workspaceId,
            conversationId: record.conversationId,
            prompt: resumePrompt,
            providerType: record.providerType,
            model: record.model,
            accessToken: payload.accessToken,
            orgId: payload.orgId,
            options: {
              maxIterations: payload.maxIterations || record.maxIterations || 25,
              continuationCount: nextContinuation,
              maxContinuations: record.maxContinuations,
              initialPlan: record.plan,
              completedToolCalls: record.completedToolCalls,
              priorMessages: record.conversationHistory,
            },
          });

          const newAgentId = randomUUID();
          if (record.checkpointId) {
            this.checkpointService.registerAgentAlias(newAgentId, record.checkpointId);
          } else {
            this.checkpointService.beginRun({
              checkpointId: newAgentId,
              workspaceId: record.workspaceId,
              agentId: newAgentId,
              objective: record.objective,
            });
          }

          // Mark superseded task record as non-resumable and create the active resumed task record
          this.taskRecoveryStore.saveTask({
            ...record,
            resumable: false,
            recoveryReason: `Resumed as session ${newAgentId} (continuation ${nextContinuation}/${record.maxContinuations}).`,
          });

          this.taskRecoveryStore.saveTask({
            taskId: newAgentId,
            agentId: newAgentId,
            workspaceId: record.workspaceId,
            conversationId: record.conversationId,
            objective: record.objective,
            state: AgentProtocol.AgentState.Planning,
            resumable: false,
            plan: record.plan,
            completedToolCalls: record.completedToolCalls,
            conversationHistory: record.conversationHistory,
            checkpointId: record.checkpointId || newAgentId,
            iterationCount: 0,
            maxIterations: sessionOptions.maxIterations || 25,
            continuationCount: nextContinuation,
            maxContinuations: record.maxContinuations,
            providerType: resolvedProviderType,
            model: sessionOptions.model,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });

          const createdAgentId = this.runtime.startAgent(
            record.workspaceId,
            record.conversationId,
            resumePrompt,
            resolvedProviderType,
            resolvedConfig,
            (agentEvent) => {
              this.emitAgentEvent(
                resolvedProviderType,
                credentialSource,
                agentEvent,
                sessionOptions?.model
              );
            },
            delegation,
            newAgentId,
            sessionOptions
          );

          const response: ResponseEnvelope<{ agentId: string; taskId: string }> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: { agentId: createdAgentId, taskId: createdAgentId },
          };
          return response;
        },
      },
    ];
  }

  private getTaskRecoveryDir(): string {
    try {
      return path.join(app.getPath('userData'), 'agent-task-recovery');
    } catch {
      return path.join(os.tmpdir(), 'ag-task-recovery');
    }
  }

  private getPolicyDir(): string {
    try {
      return app.getPath('userData');
    } catch {
      return path.join(os.tmpdir(), 'ag-execution-policy');
    }
  }

  private async resolveWorkspacePathForPolicy(workspaceId: string): Promise<string> {
    if (typeof (this.workspaceService as any)?.workspaceInfo === 'function') {
      try {
        const info = await (this.workspaceService as any).workspaceInfo(workspaceId);
        if (info?.path && typeof info.path === 'string') {
          return info.path;
        }
      } catch {
        // Fall through to workspaceId
      }
    }
    return workspaceId;
  }

  private async validatePolicySession(
    workspacePath: string,
    sessionId?: string
  ): Promise<string | undefined> {
    if (sessionId === undefined) return undefined;
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
      throw new Error('Invalid agent session for permission policy request.');
    }
    const snapshot = this.runtime.getSnapshot(sessionId);
    if (!snapshot?.workspaceId) {
      throw new Error('Session-scoped permissions require a live agent session.');
    }
    const sessionWorkspacePath = await this.resolveWorkspacePathForPolicy(snapshot.workspaceId);
    const requestedPolicy = this.executionPolicyService.getWorkspacePolicy(workspacePath);
    const sessionPolicy = this.executionPolicyService.getWorkspacePolicy(sessionWorkspacePath);
    if (
      !requestedPolicy.pathValid ||
      !sessionPolicy.pathValid ||
      requestedPolicy.canonicalWorkspaceId !== sessionPolicy.canonicalWorkspaceId
    ) {
      throw new Error('Agent session does not belong to the requested canonical workspace.');
    }
    return sessionId;
  }

  private getCheckpointDir(): string {
    try {
      return path.join(app.getPath('userData'), 'agent-checkpoints');
    } catch {
      return path.join(os.tmpdir(), 'ag-agent-checkpoints');
    }
  }

  private getRunCheckpointDir(): string {
    try {
      return path.join(app.getPath('userData'), 'agent-run-checkpoints');
    } catch {
      return path.join(os.tmpdir(), 'ag-run-checkpoints');
    }
  }

  private broadcastCheckpointUpdate(
    checkpoint: AgentProtocol.AgentRunCheckpoint,
    agentId: string,
    workspaceId: string
  ): void {
    const event: AgentProtocol.AgentEventEnvelope = {
      eventId: randomUUID(),
      agentId,
      workspaceId,
      sequence: Date.now(),
      timestamp: Date.now(),
      type: AgentProtocol.AgentEventType.CheckpointUpdated,
      payload: {
        type: AgentProtocol.AgentEventType.CheckpointUpdated,
        agentId,
        checkpoint,
      },
    };
    this.windowService.broadcast(Channels.Agent.OnEvent, event);
  }

  private emitAgentEvent(
    providerType: AgentProtocol.SupportedProviderType,
    credentialSource: 'subscription' | 'byok' | 'local',
    agentEvent: AgentProtocol.AgentEventEnvelope,
    modelId?: string
  ): void {
    if (providerType !== 'local' && credentialSource !== 'local') {
      const payload = agentEvent.payload as any;
      const errText =
        payload?.type === AgentProtocol.AgentEventType.StateChanged &&
          payload?.state === AgentProtocol.AgentState.Failed
          ? String(payload?.reason || '')
          : payload?.type === AgentProtocol.AgentEventType.StreamEvent && payload?.event?.type === 'error'
            ? String(payload?.event?.error?.message || payload?.event?.message || '')
            : '';

      if (errText) {
        if (/429|rate[_ ]?limit|usage_limit|insufficient_quota|quota|402|RESOURCE_EXHAUSTED/i.test(errText)) {
          const metricMatch = errText.match(/metric=([^\s\]]+)/i);
          const resetMatch = errText.match(/resetAt=([^\s\]]+)/i);
          const targetModel = modelId || this.credentialStore.getModel(providerType);
          this.credentialStore.markModelQuotaExhausted(
            providerType as CloudProviderId,
            targetModel,
            {
              reason: `${providerType} quota limit reached (${errText.slice(0, 140)}).${
                credentialSource === 'subscription'
                  ? ' Gravitron did NOT fall back to paid API billing.'
                  : ''
              }`,
              metric: metricMatch?.[1],
              resetAt: resetMatch?.[1],
              markProviderLimit: credentialSource === 'subscription',
            }
          );
        } else if (
          credentialSource === 'subscription' &&
          /401|unauthorized|invalid_token|token expired/i.test(errText)
        ) {
          this.credentialStore.markProviderRuntimeStatus(
            providerType as CloudProviderId,
            'auth_expired',
            `${providerType} subscription authorization expired: ${errText.slice(0, 180)}`,
            `Reconnect your ${providerType} account in Settings -> AI & Agents.`
          );
        }
      }
    }
    this.windowService.broadcast(Channels.Agent.OnEvent, agentEvent);

    const resolvedCheckpointId = this.checkpointService.resolveCheckpointId(agentEvent.agentId);
    const isChildSession = resolvedCheckpointId !== agentEvent.agentId;
    if (agentEvent.type === AgentProtocol.AgentEventType.PlanUpdated) {
      const planPayload = agentEvent.payload as AgentProtocol.PlanUpdatedEvent;
      if (planPayload?.plan) {
        const existingTask = this.taskRecoveryStore.getTask(agentEvent.agentId);
        if (!isChildSession || existingTask) {
          const updated = this.checkpointService.updatePlan(
            resolvedCheckpointId,
            agentEvent.workspaceId,
            planPayload.plan
          );
          this.broadcastCheckpointUpdate(updated, updated.agentId, agentEvent.workspaceId);
        }
        if (existingTask) {
          this.taskRecoveryStore.saveTask({
            ...existingTask,
            plan: planPayload.plan,
          });
        }
      }
    } else if (agentEvent.type === AgentProtocol.AgentEventType.StateChanged) {
      const statePayload = agentEvent.payload as AgentProtocol.StateChangedEvent;
      if (
        statePayload.state === AgentProtocol.AgentState.Completed ||
        statePayload.state === AgentProtocol.AgentState.Failed ||
        statePayload.state === AgentProtocol.AgentState.Cancelled
      ) {
        this.executionPolicyService.endSession(agentEvent.agentId);
      }
      const existingTask = this.taskRecoveryStore.getTask(agentEvent.agentId);
      if (existingTask) {
        const snap = this.runtime.getSnapshot(agentEvent.agentId);
        const history = (snap?.displayMessages || [])
          .filter(
            (m) =>
              (m.role === 'user' || m.role === 'assistant') &&
              typeof m.content === 'string' &&
              m.content.trim().length > 0
          )
          .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));
        this.taskRecoveryStore.saveTask({
          ...existingTask,
          state: statePayload.state,
          stopReason: statePayload.stopReason ?? existingTask.stopReason,
          resumable:
            statePayload.resumable !== undefined
              ? statePayload.resumable
              : statePayload.state === AgentProtocol.AgentState.Cancelled,
          recoveryReason: statePayload.reason || existingTask.recoveryReason,
          plan: snap?.plan || existingTask.plan,
          completedToolCalls: snap?.completedToolCalls || existingTask.completedToolCalls,
          conversationHistory: history.length > 0 ? history : existingTask.conversationHistory,
          iterationCount: statePayload.iterationCount ?? existingTask.iterationCount,
          maxIterations: statePayload.maxIterations ?? existingTask.maxIterations,
          continuationCount: statePayload.continuationCount ?? existingTask.continuationCount,
          maxContinuations: statePayload.maxContinuations ?? existingTask.maxContinuations,
        });
      }
      if (!isChildSession || existingTask) {
        if (statePayload.state === AgentProtocol.AgentState.Completed) {
          const snapshot = this.runtime.getSnapshot(agentEvent.agentId);
          const lastAssistant = snapshot?.displayMessages
            ?.filter((m) => m.role === 'assistant' && m.content?.trim())
            .slice(-1)[0]?.content;
          const finalized = this.checkpointService.finalizeRun(
            resolvedCheckpointId,
            agentEvent.workspaceId,
            'completed',
            lastAssistant || statePayload.reason
          );
          if (finalized) {
            this.broadcastCheckpointUpdate(finalized, agentEvent.agentId, agentEvent.workspaceId);
          }
          if (this.hooksService) {
            void this.hooksService
              .dispatchEvent({
                event: 'on_task_complete',
                workspacePath: agentEvent.workspaceId,
                detail: lastAssistant || statePayload.reason || 'Task completed',
              })
              .catch(() => {});
          }
        } else if (statePayload.state === AgentProtocol.AgentState.Failed) {
          const finalized = this.checkpointService.finalizeRun(
            resolvedCheckpointId,
            agentEvent.workspaceId,
            'failed',
            statePayload.reason
          );
          if (finalized) {
            this.broadcastCheckpointUpdate(finalized, agentEvent.agentId, agentEvent.workspaceId);
          }
          if (this.hooksService) {
            void this.hooksService
              .dispatchEvent({
                event: 'on_task_error',
                workspacePath: agentEvent.workspaceId,
                detail: statePayload.reason || 'Task failed',
              })
              .catch(() => {});
          }
        } else if (statePayload.state === AgentProtocol.AgentState.Cancelled) {
          const finalized = this.checkpointService.finalizeRun(
            resolvedCheckpointId,
            agentEvent.workspaceId,
            'cancelled',
            statePayload.reason
          );
          if (finalized) {
            this.broadcastCheckpointUpdate(finalized, agentEvent.agentId, agentEvent.workspaceId);
          }
        }
      }
    } else if (agentEvent.type === AgentProtocol.AgentEventType.OrchestrationUpdated) {
      const orchPayload = agentEvent.payload as AgentProtocol.OrchestrationUpdatedEvent;
      const run = orchPayload?.run;
      if (run) {
        const mappedStatus =
          run.phase === 'completed'
            ? 'completed'
            : run.phase === 'partially_completed' || run.phase === 'failed'
              ? 'failed'
              : run.phase === 'cancelled'
                ? 'cancelled'
                : null;
        if (mappedStatus) {
          const finalized = this.checkpointService.finalizeRun(
            run.runId,
            run.workspaceId,
            mappedStatus,
            run.aggregatedSummary || run.verification?.summary || run.error
          );
          if (finalized) {
            this.broadcastCheckpointUpdate(finalized, run.agentId, run.workspaceId);
          }
        }
        // Keep AgentTaskRecoveryStore synchronized with multi-agent parent runs
        const completedCount = run.subtasks.filter((s) => s.status === 'completed').length;
        const failedCount = run.subtasks.filter((s) => s.status === 'failed').length;
        const pendingCount = run.subtasks.length - completedCount - failedCount;
        const mappedState: AgentProtocol.AgentState =
          run.phase === 'completed'
            ? AgentProtocol.AgentState.Completed
            : run.phase === 'failed' || run.phase === 'partially_completed'
              ? AgentProtocol.AgentState.Failed
              : run.phase === 'cancelled' || run.phase === 'paused'
                ? AgentProtocol.AgentState.Cancelled
                : AgentProtocol.AgentState.ExecutingTool;
        const mappedStopReason: AgentProtocol.AgentStopReason | undefined =
          run.phase === 'completed'
            ? 'completed'
            : run.phase === 'partially_completed'
              ? 'partial_completed'
              : run.phase === 'failed'
                ? 'tool_failure'
                : run.phase === 'cancelled' || run.phase === 'paused'
                  ? 'cancelled'
                  : undefined;
        this.taskRecoveryStore.saveTask({
          taskId: run.runId,
          agentId: run.agentId,
          workspaceId: run.workspaceId,
          conversationId: run.conversationId || run.runId,
          objective: run.objective,
          state: mappedState,
          stopReason: mappedStopReason,
          resumable: run.resumable,
          recoveryReason: run.interruptionReason || run.error || run.aggregatedSummary,
          plan: {
            steps: run.subtasks.map((s) => ({
              id: s.id,
              description: `[${s.role}] ${s.title}`,
              status:
                s.status === 'completed'
                  ? 'completed'
                  : s.status === 'failed'
                    ? 'failed'
                    : s.status === 'running' || s.status === 'queued'
                      ? 'in_progress'
                      : s.status === 'skipped' || s.status === 'cancelled'
                        ? 'skipped'
                        : 'pending',
            })),
          },
          completedToolCalls: run.subtasks.flatMap((s) => s.completedToolCalls || []).slice(-30),
          conversationHistory: [],
          checkpointId: run.checkpointId || run.runId,
          iterationCount: completedCount,
          maxIterations: Math.max(1, run.subtasks.length),
          continuationCount: run.replanCount,
          maxContinuations: 3,
          providerType,
          model: modelId,
          orchestrationRunId: run.runId,
          isOrchestrationParent: true,
          childSummary: {
            total: run.subtasks.length,
            completed: completedCount,
            failed: failedCount,
            pending: pendingCount,
          },
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
        });
      }
    }
  }

  private async prepareExecutionContext(payload: StartRequestPayload): Promise<{
    resolvedProviderType: AgentProtocol.SupportedProviderType;
    resolvedConfig: any;
    sessionOptions: any;
    delegation: DelegationContext;
    credentialSource: 'subscription' | 'byok' | 'local';
  }> {
    const { workspaceId, prompt, providerType, providerConfig, accessToken, orgId } = payload;

    if (!workspaceId || !prompt) {
      throw new Error('workspaceId and prompt are required to start an agent');
    }

    const resolvedProviderType: AgentProtocol.SupportedProviderType =
      providerType || this.credentialStore.getActiveProvider();

    if (resolvedProviderType !== 'local' && (!accessToken || typeof accessToken !== 'string')) {
      throw new Error('A renderer access token is required to authorize agent execution');
    }

    const resolvedConfig = { ...(providerConfig || {}) };
    let credentialSource: 'subscription' | 'byok' | 'local' = 'byok';
    let modelToUse =
      payload.model ||
      resolvedConfig.model ||
      this.credentialStore.getModel(resolvedProviderType);

    if (resolvedProviderType === 'local') {
      credentialSource = 'local';
      if (!this.modelManagerService) {
        throw new Error('Local model runtime manager is unavailable.');
      }
      const targetLocalModelId =
        payload.model ||
        resolvedConfig.model ||
        (await this.modelManagerService.getCatalogSnapshot()).defaultModelId;
      if (!targetLocalModelId) {
        throw new Error('No local model selected or installed. Install a local model first.');
      }
      const rt = await this.modelManagerService.loadModel(targetLocalModelId);
      const activeEndpoint = this.modelManagerService.getRuntimeManager().getActiveEndpoint();
      if (!activeEndpoint || rt.status !== 'running') {
        throw new Error(rt.error || 'Failed to start local inference runtime.');
      }
      resolvedConfig.baseURL = activeEndpoint.baseURL;
      resolvedConfig.apiKey = activeEndpoint.apiKey;
      modelToUse = targetLocalModelId;
    } else {
      if (!resolvedConfig.apiKey && !resolvedConfig.oauthAccessToken) {
        const cred = this.credentialStore.getExecutionCredential(resolvedProviderType);
        if (cred.kind === 'blocked') {
          throw new Error(
            cred.recoveryHint ? `${cred.error} ${cred.recoveryHint}` : cred.error
          );
        }
        if (cred.kind === 'oauth_bearer') {
          credentialSource = 'subscription';
          let bearerToken = cred.token;
          if (cred.needsRefresh && cred.refreshToken) {
            if (resolvedProviderType === 'openai') {
              const refreshed = await this.providerOAuthService.refreshOpenAIChatGPTToken(
                cred.refreshToken
              );
              bearerToken = refreshed.accessToken;
            } else if (resolvedProviderType === 'gemini') {
              const refreshed = await this.providerOAuthService.refreshGoogleOAuthToken(
                cred.refreshToken,
                {
                  gatewayUrl: this.getGatewayUrl(),
                  gatewayAccessToken: accessToken,
                }
              );
              bearerToken = refreshed.accessToken;
            }
          }
          if (resolvedProviderType === 'gemini') {
            resolvedConfig.oauthAccessToken = bearerToken;
            resolvedConfig.authMode = cred.executionAuthMode || 'oauth_bearer';
            if (cred.projectId && !resolvedConfig.projectId) {
              resolvedConfig.projectId = cred.projectId;
            }
          } else {
            resolvedConfig.apiKey = bearerToken;
          }
          if (cred.baseURL && !resolvedConfig.baseURL) {
            resolvedConfig.baseURL = cred.baseURL;
          }
        } else {
          resolvedConfig.apiKey = cred.token;
          credentialSource = 'byok';
          if (cred.baseURL && !resolvedConfig.baseURL) {
            resolvedConfig.baseURL = cred.baseURL;
          }
        }
      }

      if (!resolvedConfig.baseURL) {
        const storedBaseURL = this.credentialStore.getBaseURL(resolvedProviderType);
        if (storedBaseURL) {
          resolvedConfig.baseURL = storedBaseURL;
        }
      }

      if (!resolvedConfig.apiKey && !resolvedConfig.oauthAccessToken) {
        // Explicit inline override was not supplied; enforce verified model availability & quota checks
      }
      const modelCheck = this.credentialStore.validateModelExecution(resolvedProviderType, modelToUse);
      if (!modelCheck.allowed) {
        throw new Error(
          modelCheck.reason ||
            `Model '${modelToUse}' is restricted or unavailable for ${resolvedProviderType}.`
        );
      }
    }

    const sessionOptions = {
      model: modelToUse,
      ...(payload.options || {}),
    };

    let delegation: DelegationContext;
    try {
      delegation = await this.authorizeAgentExecution(
        workspaceId,
        accessToken || '',
        orgId,
        modelToUse,
        credentialSource
      );
    } catch (authErr: any) {
      const msg = String(authErr?.message || '');
      const isOfflineLocalAllowed =
        /Failed to connect to Gateway|Gateway URL is not configured|INTERNAL_PUBLIC_KEY is not configured|fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i.test(
          msg
        );
      if (resolvedProviderType === 'local' && (isOfflineLocalAllowed || !accessToken)) {
        let sub = 'offline-local-user';
        let org = orgId || 'offline-local-org';
        try {
          const payloadPart = (accessToken || '').split('.')[1];
          if (payloadPart) {
            const decoded = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
            if (decoded?.sub) sub = String(decoded.sub);
            if (decoded?.org_id) org = String(decoded.org_id);
          }
        } catch {
          // fallback offline local identity
        }
        delegation = {
          executionId: randomUUID(),
          userId: sub,
          orgId: org,
          scope: 'agent:execute',
          jti: randomUUID(),
        };
      } else {
        throw authErr;
      }
    }

    return {
      resolvedProviderType,
      resolvedConfig,
      sessionOptions,
      delegation,
      credentialSource,
    };
  }

  private buildSpecialistsStatusPayload(): AgentProtocol.SpecialistsStatusResponsePayload {
    const fallbackDescriptions: Record<string, string> = {
      softwareengineeringexpert:
        'Architecture design, refactoring strategy, and deep code quality analysis.',
      sandboxcodingagent:
        'Isolated sandbox execution for algorithmic verification (no local workspace access).',
      taskplanner: 'Structured decomposition of multi-component implementation tasks.',
      constructivecritic: 'Independent architectural and trade-off critique of plans.',
      researchagent: 'External technical documentation and API research.',
      browsernavigationagent: 'Remote web documentation inspection and browser navigation.',
      reasoningdelegationhigh: 'Deep multi-step analytical reasoning under uncertainty.',
      wait_for_task: 'Coordination helper for asynchronous specialist tasks.',
      discover_agents: 'Discover capabilities advertised by the AgentRouter network.',
    };

    const registry = this.runtime.getSpecialistRegistry?.();
    const discoveredNames = registry ? registry.getDiscoveredToolNames() : [];
    const registeredNames = new Set(registry ? registry.getRegisteredToolNames() : []);

    const specialists: AgentProtocol.SpecialistStatus[] = Array.from(
      SpecialistRegistry.APPROVED_SPECIALISTS
    ).map((name) => {
      const def = registry?.getToolDefinition(name);
      return {
        name,
        description:
          def?.description || fallbackDescriptions[name] || `AgentRouter specialist: ${name}`,
        riskLevel: SpecialistRegistry.RISK_LEVEL_MAP[name] || 'read',
        approved: true,
        discovered: Boolean(def),
        registered: registeredNames.has(name),
        enabled: registry ? registry.isAvailable(name) : true,
      };
    });

    return {
      connected: this.routerConnected,
      endpoint: this.routerEndpoint,
      discoveredCount: discoveredNames.length,
      approvedCount: specialists.length,
      registeredCount: registeredNames.size,
      specialists,
      error: this.routerLastError,
    };
  }
}
