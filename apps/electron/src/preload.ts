import { contextBridge, ipcRenderer } from 'electron';
import {
  Channels,
  TerminalProtocol,
  RequestEnvelope,
  ProtocolVersion,
  unwrapIpcResponse,
} from '@ag/protocol';

console.log('[FORENSIC:PRELOAD:INIT] preload.ts is executing!');

window.addEventListener('error', (event) => {
  console.log(
    `[BROWSER CONSOLE] UNCAUGHT ERROR: ${event.message} at ${event.filename}:${event.lineno}:${event.colno}`
  );
  if (event.error && event.error.stack) {
    console.log(`[BROWSER CONSOLE] STACK: ${event.error.stack}`);
  }
});

let cachedAppConfig: { gatewayUrl: string | null; isPackaged: boolean; source: string } | null =
  null;
try {
  cachedAppConfig = ipcRenderer.sendSync(Channels.App.GetConfigSync);
} catch {
  // Safe fallback if synchronous IPC is unavailable
}

contextBridge.exposeInMainWorld('agApi', {
  terminal: {
    create: async (config: TerminalProtocol.TerminalCreateRequestOptions) => {
      const envelope: RequestEnvelope<TerminalProtocol.TerminalCreateRequestOptions> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: config,
      };
      const response = await ipcRenderer.invoke(Channels.Terminal.CreateRequest, envelope);
      return unwrapIpcResponse<any>(response).sessionId; // Extract ID from response payload
    },
    resize: (sessionId: string, cols: number, rows: number) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { sessionId, cols, rows },
      };
      return ipcRenderer.invoke(Channels.Terminal.ResizeRequest, envelope);
    },
    kill: (sessionId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: sessionId,
      };
      return ipcRenderer.invoke(Channels.Terminal.DestroyRequest, envelope);
    },
    list: async () => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: {},
      };
      const response = await ipcRenderer.invoke(Channels.Terminal.ListSessionsRequest, envelope);
      return unwrapIpcResponse<any>(response).sessions;
    },
    getProfiles: async () => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: {},
      };
      const response = await ipcRenderer.invoke(Channels.Terminal.GetProfilesRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    attach: async (sessionId: string) => {
      const envelope: RequestEnvelope<string> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: sessionId,
      };
      const response = await ipcRenderer.invoke(Channels.Terminal.AttachSessionRequest, envelope);
      const payload = unwrapIpcResponse<any>(response);
      return {
        history:
          payload.history instanceof Buffer ? new Uint8Array(payload.history) : payload.history,
        send: (data: Uint8Array) => {
          const envelope: RequestEnvelope<any> = {
            version: ProtocolVersion.V1,
            requestId: crypto.randomUUID(),
            payload: { sessionId, data },
          };
          ipcRenderer.invoke(Channels.Terminal.WriteRequest, envelope);
        },
        subscribe: (callback: (event: TerminalProtocol.TerminalEvent) => void) => {
          const handler = (_event: any, payload: any) => {
            if (payload?.sessionId === sessionId) {
              if (payload.type === 'data') {
                const data =
                  payload.data instanceof Buffer ? new Uint8Array(payload.data) : payload.data;
                callback({ ...payload, data } as TerminalProtocol.TerminalEvent);
              } else {
                callback(payload as TerminalProtocol.TerminalEvent);
              }
            }
          };
          ipcRenderer.on(Channels.Terminal.OnEvent, handler);
          return {
            dispose: () => {
              ipcRenderer.removeListener(Channels.Terminal.OnEvent, handler);
            },
          };
        },
        detach: () => {
          const envelope: RequestEnvelope<string> = {
            version: ProtocolVersion.V1,
            requestId: crypto.randomUUID(),
            payload: sessionId,
          };
          ipcRenderer.invoke(Channels.Terminal.DetachSessionRequest, envelope);
        },
        dispose: () => {
          // just an alias for kill
          const envelope: RequestEnvelope<any> = {
            version: ProtocolVersion.V1,
            requestId: crypto.randomUUID(),
            payload: sessionId,
          };
          ipcRenderer.invoke(Channels.Terminal.DestroyRequest, envelope);
        },
      };
    },
    detach: (sessionId: string) => {
      const envelope: RequestEnvelope<string> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: sessionId,
      };
      return ipcRenderer.invoke(Channels.Terminal.DetachSessionRequest, envelope);
    },
  },
  workspace: {
    openFile: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      return ipcRenderer.invoke(Channels.Workspace.OpenFileRequest, envelope);
    },
    search: async (workspaceId: string, query: string, options?: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, query, options },
      };
      return ipcRenderer.invoke(Channels.Workspace.SearchRequest, envelope);
    },
    runTypeScriptDiagnostics: async (workspaceId: string) => {
      const envelope: RequestEnvelope<{ workspaceId: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId },
      };
      const response = await ipcRenderer.invoke(
        Channels.Workspace.RunTypeScriptDiagnosticsRequest,
        envelope
      );
      return unwrapIpcResponse<any>(response);
    },
    tsDefinition: async (
      workspaceId: string,
      filePath: string,
      line: number,
      column: number,
      bufferOverrides?: Record<string, string>
    ) => {
      const response = await ipcRenderer.invoke(Channels.Workspace.TsDefinitionRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, filePath, line, column, bufferOverrides },
      });
      return unwrapIpcResponse<any>(response);
    },
    tsReferences: async (
      workspaceId: string,
      filePath: string,
      line: number,
      column: number,
      bufferOverrides?: Record<string, string>
    ) => {
      const response = await ipcRenderer.invoke(Channels.Workspace.TsReferencesRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, filePath, line, column, bufferOverrides },
      });
      return unwrapIpcResponse<any>(response);
    },
    tsRenamePreview: async (
      workspaceId: string,
      filePath: string,
      line: number,
      column: number,
      newName: string,
      bufferOverrides?: Record<string, string>
    ) => {
      const response = await ipcRenderer.invoke(Channels.Workspace.TsRenamePreviewRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, filePath, line, column, newName, bufferOverrides },
      });
      return unwrapIpcResponse<any>(response);
    },
    tsRenameApply: async (
      workspaceId: string,
      edits: Array<{ filePath: string; start: number; length: number; oldText: string; newText: string }>
    ) => {
      const response = await ipcRenderer.invoke(Channels.Workspace.TsRenameApplyRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, edits },
      });
      return unwrapIpcResponse<any>(response);
    },
    open: (path: string) => {
      const envelope: RequestEnvelope<string> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: path,
      };
      return ipcRenderer.invoke(Channels.Workspace.Open, envelope);
    },
    close: (workspaceId: string) => {
      const envelope: RequestEnvelope<string> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: workspaceId,
      };
      return ipcRenderer.invoke(Channels.Workspace.Close, envelope);
    },
    selectAndOpen: async () => {
      console.log('[FORENSIC:PRELOAD:OPEN] Sending open request');
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Workspace.SelectFolderRequest, envelope);
      console.log('[FORENSIC:PRELOAD:OPEN] response received from ipcRenderer.invoke:', response);
      return response;
    },
    getDefaultWorkspace: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      return ipcRenderer.invoke(Channels.Workspace.GetDefaultWorkspaceRequest, envelope);
    },
    readDirectory: async (workspaceId: string, path: string) => {
      console.log('[FORENSIC:PRELOAD:READDIR] workspaceId:', workspaceId, 'path:', path);
      const envelope: RequestEnvelope<{ workspaceId: string; path: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, path },
      };
      const response = await ipcRenderer.invoke(Channels.Workspace.ReadDirectory, envelope);
      console.log('[FORENSIC:PRELOAD:READDIR] response received:', response);
      return response;
    },
    readFile: (workspaceId: string, path: string) => {
      const envelope: RequestEnvelope<{ workspaceId: string; path: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, path },
      };
      return ipcRenderer.invoke(Channels.Workspace.ReadFile, envelope);
    },
    writeFile: (
      workspaceId: string,
      path: string,
      content: string | Uint8Array,
      mutationId?: string
    ) => {
      const envelope: RequestEnvelope<{
        workspaceId: string;
        path: string;
        content: string | Uint8Array;
        mutationId?: string;
      }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, path, content, mutationId },
      };
      return ipcRenderer.invoke(Channels.Workspace.WriteFile, envelope);
    },
    createFile: (workspaceId: string, path: string, mutationId?: string) => {
      const envelope: RequestEnvelope<{ workspaceId: string; path: string; mutationId?: string }> =
        {
          version: ProtocolVersion.V1,
          requestId: crypto.randomUUID(),
          payload: { workspaceId, path, mutationId },
        };
      return ipcRenderer.invoke(Channels.Workspace.CreateFile, envelope);
    },
    createFolder: (workspaceId: string, path: string, mutationId?: string) => {
      const envelope: RequestEnvelope<{ workspaceId: string; path: string; mutationId?: string }> =
        {
          version: ProtocolVersion.V1,
          requestId: crypto.randomUUID(),
          payload: { workspaceId, path, mutationId },
        };
      return ipcRenderer.invoke(Channels.Workspace.CreateFolder, envelope);
    },
    deleteFile: (workspaceId: string, path: string, mutationId?: string) => {
      const envelope: RequestEnvelope<{ workspaceId: string; path: string; mutationId?: string }> =
        {
          version: ProtocolVersion.V1,
          requestId: crypto.randomUUID(),
          payload: { workspaceId, path, mutationId },
        };
      return ipcRenderer.invoke(Channels.Workspace.DeleteFile, envelope);
    },
    deleteFolder: (workspaceId: string, path: string, mutationId?: string) => {
      const envelope: RequestEnvelope<{ workspaceId: string; path: string; mutationId?: string }> =
        {
          version: ProtocolVersion.V1,
          requestId: crypto.randomUUID(),
          payload: { workspaceId, path, mutationId },
        };
      return ipcRenderer.invoke(Channels.Workspace.DeleteFolder, envelope);
    },
    renameFile: (workspaceId: string, path: string, newPath: string, mutationId?: string) => {
      const envelope: RequestEnvelope<{
        workspaceId: string;
        path: string;
        newPath: string;
        mutationId?: string;
      }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, path, newPath, mutationId },
      };
      return ipcRenderer.invoke(Channels.Workspace.RenameFile, envelope);
    },
    renameFolder: (workspaceId: string, path: string, newPath: string, mutationId?: string) => {
      const envelope: RequestEnvelope<{
        workspaceId: string;
        path: string;
        newPath: string;
        mutationId?: string;
      }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, path, newPath, mutationId },
      };
      return ipcRenderer.invoke(Channels.Workspace.RenameFolder, envelope);
    },
    moveFile: (workspaceId: string, path: string, newPath: string, mutationId?: string) => {
      const envelope: RequestEnvelope<{
        workspaceId: string;
        path: string;
        newPath: string;
        mutationId?: string;
      }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, path, newPath, mutationId },
      };
      return ipcRenderer.invoke(Channels.Workspace.MoveFile, envelope);
    },
    copy: (workspaceId: string, path: string, newPath: string, mutationId?: string) => {
      const envelope: RequestEnvelope<{
        workspaceId: string;
        path: string;
        newPath: string;
        mutationId?: string;
      }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, path, newPath, mutationId },
      };
      return ipcRenderer.invoke(Channels.Workspace.Copy, envelope);
    },

    subscribe: (callback: (event: any) => void) => {
      const handler = (_event: any, payload: any) => {
        callback(payload);
      };
      ipcRenderer.on(Channels.Workspace.OnEvent, handler);
      return {
        dispose: () => {
          ipcRenderer.removeListener(Channels.Workspace.OnEvent, handler);
        },
      };
    },
  },
  agent: {
    getProviderConfig: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.GetProviderConfigRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    setProviderConfig: async (config: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: config,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.SetProviderConfigRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    testProviderConfig: async (config: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: config,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.TestProviderConfigRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    start: async (
      workspaceId: string,
      conversationId: string,
      prompt: string,
      providerType?: any,
      providerConfig?: any,
      accessToken?: string,
      model?: string,
      options?: any
    ) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: {
          workspaceId,
          conversationId,
          prompt,
          providerType,
          providerConfig,
          accessToken,
          model,
          options,
        },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.StartRequest, envelope);
      return unwrapIpcResponse<any>(response).agentId;
    },
    cancel: (agentId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { agentId },
      };
      return ipcRenderer.invoke(Channels.Agent.CancelRequest, envelope);
    },
    snapshot: async (agentId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { agentId },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.SnapshotRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    approveTool: (
      agentId: string,
      approvalId: string,
      toolCallId: string,
      approved: boolean,
      scope?: string
    ) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { agentId, approvalId, toolCallId, approved, scope },
      };
      return ipcRenderer.invoke(Channels.Agent.ApproveToolRequest, envelope);
    },
    getTimeoutPolicy: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.GetTimeoutPolicyRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    setTimeoutPolicy: async (policy: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: policy,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.SetTimeoutPolicyRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    extendCommandTimeout: async (
      agentId: string,
      commandId: string,
      additionalMs: number,
      reason?: string
    ) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { agentId, commandId, additionalMs, reason },
      };
      const response = await ipcRenderer.invoke(
        Channels.Agent.ExtendCommandTimeoutRequest,
        envelope
      );
      return unwrapIpcResponse<any>(response);
    },
    cancelCommand: async (agentId: string, commandId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { agentId, commandId },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.CancelCommandRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    getSpecialistsStatus: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.GetSpecialistsStatusRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    discoverSpecialists: async (options?: { endpoint?: string; timeoutMs?: number }) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: options || {},
      };
      const response = await ipcRenderer.invoke(Channels.Agent.DiscoverSpecialistsRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    setSpecialistEnabled: async (name: string, enabled: boolean) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { name, enabled },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.SetSpecialistEnabledRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    getEntitlements: async (accessToken: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { accessToken },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.GetEntitlementsRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    clearEntitlements: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.ClearEntitlementsRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    getProviderConnections: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.GetProviderConnectionsRequest, envelope);
      return unwrapIpcResponse<any[]>(response);
    },
    refreshProviderModels: async (payload?: {
      providerType?: string;
      gatewayUrl?: string;
      gatewayAccessToken?: string;
    }) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.RefreshProviderModelsRequest, envelope);
      return unwrapIpcResponse<any[]>(response);
    },
    connectProvider: async (payload: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.ConnectProviderRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    connectProviderOAuth: async (payload: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.ConnectProviderOAuthRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    cancelProviderOAuth: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.CancelProviderOAuthRequest, envelope);
      return unwrapIpcResponse<{ cancelled: boolean }>(response);
    },
    disconnectProvider: async (providerType: string, accountIdentity?: string) => {
      const envelope: RequestEnvelope<{ providerType: string; accountIdentity?: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { providerType, accountIdentity },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.DisconnectProviderRequest, envelope);
      return unwrapIpcResponse<any[]>(response);
    },
    switchProviderAccount: async (providerType: string, accountIdentity: string) => {
      const envelope: RequestEnvelope<{ providerType: string; accountIdentity: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { providerType, accountIdentity },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.SwitchProviderAccountRequest, envelope);
      return unwrapIpcResponse<any[]>(response);
    },
    setActiveUser: async (userId?: string | null) => {
      const envelope: RequestEnvelope<{ userId?: string | null }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { userId },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.SetActiveUserRequest, envelope);
      return unwrapIpcResponse<any[]>(response);
    },
    startOrchestration: async (payload: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.StartOrchestrationRequest, envelope);
      return unwrapIpcResponse<{ agentId: string; runId: string }>(response);
    },
    resumeOrchestration: async (payload: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.ResumeOrchestrationRequest, envelope);
      return unwrapIpcResponse<{ agentId: string; runId: string }>(response);
    },
    getOrchestrationRun: async (runId: string) => {
      const envelope: RequestEnvelope<{ runId: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { runId },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.GetOrchestrationRunRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    listOrchestrationRuns: async (workspaceId?: string) => {
      const envelope: RequestEnvelope<{ workspaceId?: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.ListOrchestrationRunsRequest, envelope);
      return unwrapIpcResponse<any[]>(response);
    },
    cancelOrchestration: async (runId: string, pauseForResume = false) => {
      const envelope: RequestEnvelope<{ runId: string; pauseForResume?: boolean }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { runId, pauseForResume },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.CancelOrchestrationRequest, envelope);
      return unwrapIpcResponse<{ cancelled: boolean }>(response);
    },
    retryOrchestrationSubtask: async (payload: {
      runId: string;
      subtaskId: string;
      workspaceId?: string;
      accessToken?: string;
      orgId?: string;
      providerType?: string;
      providerConfig?: any;
    }) => {
      const envelope: RequestEnvelope<typeof payload> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(
        Channels.Agent.RetryOrchestrationSubtaskRequest,
        envelope
      );
      return unwrapIpcResponse<{ agentId: string; runId: string; subtaskId: string }>(response);
    },
    listRunCheckpoints: async (workspaceId?: string) => {
      const envelope: RequestEnvelope<{ workspaceId?: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.ListRunCheckpointsRequest, envelope);
      return unwrapIpcResponse<any[]>(response);
    },
    getRunCheckpoint: async (checkpointId: string) => {
      const envelope: RequestEnvelope<{ checkpointId: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { checkpointId },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.GetRunCheckpointRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    revertCheckpoint: async (payload: { checkpointId: string; workspaceId: string; filePath?: string }) => {
      const envelope: RequestEnvelope<{ checkpointId: string; workspaceId: string; filePath?: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.RevertCheckpointRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    acceptCheckpoint: async (payload: { checkpointId: string; workspaceId: string; filePath?: string }) => {
      const envelope: RequestEnvelope<{ checkpointId: string; workspaceId: string; filePath?: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.AcceptCheckpointRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    getWorkspacePolicy: async (workspaceId: string, sessionId?: string) => {
      const envelope: RequestEnvelope<{ workspaceId: string; sessionId?: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, sessionId },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.GetWorkspacePolicyRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    setWorkspaceTrust: async (workspaceId: string, trustState: 'untrusted' | 'trusted' | 'restricted') => {
      const envelope: RequestEnvelope<{
        workspaceId: string;
        trustState: 'untrusted' | 'trusted' | 'restricted';
      }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, trustState },
      };
      const response = await ipcRenderer.invoke(Channels.Agent.SetWorkspaceTrustRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    setWorkspaceIsolationMode: async (
      workspaceId: string,
      isolationMode: 'local_host_unsandboxed' | 'docker_isolated'
    ) => {
      const envelope: RequestEnvelope<{
        workspaceId: string;
        isolationMode: 'local_host_unsandboxed' | 'docker_isolated';
      }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId, isolationMode },
      };
      const response = await ipcRenderer.invoke(
        Channels.Agent.SetWorkspaceIsolationModeRequest,
        envelope
      );
      return unwrapIpcResponse<any>(response);
    },
    setToolPermission: async (payload: {
      workspaceId: string;
      category: string;
      rule: string;
      sessionId?: string;
    }) => {
      const envelope: RequestEnvelope<typeof payload> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.SetToolPermissionRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    revokeWorkspacePermissions: async (payload: {
      workspaceId: string;
      revokeTrust?: boolean;
      sessionId?: string;
    }) => {
      const envelope: RequestEnvelope<typeof payload> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(
        Channels.Agent.RevokeWorkspacePermissionsRequest,
        envelope
      );
      return unwrapIpcResponse<any>(response);
    },
    listExecutionAudit: async (query?: {
      workspaceId?: string;
      agentId?: string;
      sessionId?: string;
      toolName?: string;
      decision?: string;
      outcome?: string;
      limit?: number;
    }) => {
      const envelope: RequestEnvelope<typeof query> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: query,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.ListExecutionAuditRequest, envelope);
      return unwrapIpcResponse<any[]>(response);
    },
    listRecoverableTasks: async (workspaceId?: string) => {
      const envelope: RequestEnvelope<{ workspaceId?: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspaceId },
      };
      const response = await ipcRenderer.invoke(
        Channels.Agent.ListRecoverableTasksRequest,
        envelope
      );
      return unwrapIpcResponse<any[]>(response);
    },
    resumeTask: async (payload: {
      taskId: string;
      accessToken?: string;
      orgId?: string;
      maxIterations?: number;
    }) => {
      const envelope: RequestEnvelope<typeof payload> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      };
      const response = await ipcRenderer.invoke(Channels.Agent.ResumeTaskRequest, envelope);
      return unwrapIpcResponse<{ agentId: string; taskId: string }>(response);
    },
    dismissRecoverableTask: async (taskId: string) => {
      const envelope: RequestEnvelope<{ taskId: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { taskId },
      };
      const response = await ipcRenderer.invoke(
        Channels.Agent.DismissRecoverableTaskRequest,
        envelope
      );
      return unwrapIpcResponse<{ dismissed: boolean }>(response);
    },
    subscribe: (callback: (event: any) => void) => {
      const handler = (_event: any, payload: any) => {
        callback(payload);
      };
      ipcRenderer.on(Channels.Agent.OnEvent, handler);
      return {
        dispose: () => {
          ipcRenderer.removeListener(Channels.Agent.OnEvent, handler);
        },
      };
    },
  },
  models: {
    getCatalogSnapshot: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Models.GetCatalogSnapshotRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    getHardwareProfile: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Models.GetHardwareProfileRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    setStorageDir: async (storageDir: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { storageDir },
      };
      const response = await ipcRenderer.invoke(Channels.Models.SetStorageDirRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    selectStorageFolder: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Models.SelectStorageFolderRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    installModel: async (modelId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { modelId },
      };
      const response = await ipcRenderer.invoke(Channels.Models.InstallModelRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    pauseDownload: async (modelId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { modelId },
      };
      const response = await ipcRenderer.invoke(Channels.Models.PauseDownloadRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    resumeDownload: async (modelId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { modelId },
      };
      const response = await ipcRenderer.invoke(Channels.Models.ResumeDownloadRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    cancelDownload: async (modelId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { modelId },
      };
      const response = await ipcRenderer.invoke(Channels.Models.CancelDownloadRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    removeModel: async (modelId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { modelId },
      };
      const response = await ipcRenderer.invoke(Channels.Models.RemoveModelRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    verifyModel: async (modelId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { modelId },
      };
      const response = await ipcRenderer.invoke(Channels.Models.VerifyModelRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    selectDefaultModel: async (modelId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { modelId },
      };
      const response = await ipcRenderer.invoke(Channels.Models.SelectDefaultModelRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    loadModel: async (modelId: string) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { modelId },
      };
      const response = await ipcRenderer.invoke(Channels.Models.LoadModelRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    unloadModel: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Models.UnloadModelRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    getRuntimeStatus: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Models.GetRuntimeStatusRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    completeSetup: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Models.CompleteSetupRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    onDownloadProgress: (callback: (info: any) => void) => {
      const handler = (_event: any, payload: any) => callback(payload);
      ipcRenderer.on(Channels.Models.OnDownloadProgress, handler);
      return { dispose: () => ipcRenderer.removeListener(Channels.Models.OnDownloadProgress, handler) };
    },
    onRuntimeStatus: (callback: (status: any) => void) => {
      const handler = (_event: any, payload: any) => callback(payload);
      ipcRenderer.on(Channels.Models.OnRuntimeStatus, handler);
      return { dispose: () => ipcRenderer.removeListener(Channels.Models.OnRuntimeStatus, handler) };
    },
  },
  git: {
    status: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.StatusRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    diff: async (workspacePath: string, filePath: string, staged = false) => {
      const response = await ipcRenderer.invoke(Channels.Git.DiffRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, filePath, staged },
      });
      return unwrapIpcResponse<string>(response);
    },
    stage: async (workspacePath: string, paths: string[]) => {
      const response = await ipcRenderer.invoke(Channels.Git.StageRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, paths },
      });
      return unwrapIpcResponse<any>(response);
    },
    unstage: async (workspacePath: string, paths: string[]) => {
      const response = await ipcRenderer.invoke(Channels.Git.UnstageRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, paths },
      });
      return unwrapIpcResponse<any>(response);
    },
    discard: async (workspacePath: string, paths: string[]) => {
      const response = await ipcRenderer.invoke(Channels.Git.DiscardRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, paths },
      });
      return unwrapIpcResponse<any>(response);
    },
    commit: async (workspacePath: string, message: string, amend = false) => {
      const response = await ipcRenderer.invoke(Channels.Git.CommitRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, message, amend },
      });
      return unwrapIpcResponse<any>(response);
    },
    log: async (workspacePath: string, limit = 30) => {
      const response = await ipcRenderer.invoke(Channels.Git.LogRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, limit },
      });
      return unwrapIpcResponse<any[]>(response);
    },
    branches: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.BranchesRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any[]>(response);
    },
    createBranch: async (workspacePath: string, name: string, checkout = true) => {
      const response = await ipcRenderer.invoke(Channels.Git.CreateBranchRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, name, checkout },
      });
      return unwrapIpcResponse<any>(response);
    },
    switchBranch: async (workspacePath: string, name: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.SwitchBranchRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, name },
      });
      return unwrapIpcResponse<any>(response);
    },
    deleteBranch: async (workspacePath: string, name: string, force = false) => {
      const response = await ipcRenderer.invoke(Channels.Git.DeleteBranchRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, name, force },
      });
      return unwrapIpcResponse<any>(response);
    },
    fetch: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.FetchRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    pull: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.PullRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    push: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.PushRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    remotes: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.RemotesRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any[]>(response);
    },
    stashList: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.StashListRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any[]>(response);
    },
    stashPush: async (workspacePath: string, message?: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.StashPushRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, message },
      });
      return unwrapIpcResponse<any>(response);
    },
    stashPop: async (workspacePath: string, index = 0) => {
      const response = await ipcRenderer.invoke(Channels.Git.StashPopRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, index },
      });
      return unwrapIpcResponse<any>(response);
    },
    listWorktrees: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.WorktreeListRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    addWorktree: async (workspacePath: string, branchName?: string, targetDir?: string) => {
      const response = await ipcRenderer.invoke(Channels.Git.WorktreeAddRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, branchName, targetDir },
      });
      return unwrapIpcResponse<any>(response);
    },
    removeWorktree: async (workspacePath: string, worktreePath: string, force = false) => {
      const response = await ipcRenderer.invoke(Channels.Git.WorktreeRemoveRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath, worktreePath, force },
      });
      return unwrapIpcResponse<any>(response);
    },
  },
  tasks: {
    discover: async (workspacePath: string) => {
      const response = await ipcRenderer.invoke(Channels.Tasks.DiscoverRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any[]>(response);
    },
    run: async (payload: {
      workspacePath: string;
      taskId?: string;
      label?: string;
      command: string;
      args?: string[];
    }) => {
      const response = await ipcRenderer.invoke(Channels.Tasks.RunRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      });
      return unwrapIpcResponse<{ executionId: string }>(response);
    },
    cancel: async (executionId: string) => {
      const response = await ipcRenderer.invoke(Channels.Tasks.CancelRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { executionId },
      });
      return unwrapIpcResponse<any>(response);
    },
    onEvent: (callback: (event: any) => void) => {
      const handler = (_event: any, payload: any) => callback(payload);
      ipcRenderer.on(Channels.Tasks.OnEvent, handler);
      return { dispose: () => ipcRenderer.removeListener(Channels.Tasks.OnEvent, handler) };
    },
  },
  extensions: {
    marketplaceSearch: async (payload: { query?: string; category?: string; sortBy?: string; offset?: number; size?: number; refresh?: boolean }) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.MarketplaceSearchRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      });
      return unwrapIpcResponse<any>(response);
    },
    marketplaceDetail: async (namespace: string, name: string) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.MarketplaceDetailRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { namespace, name },
      });
      return unwrapIpcResponse<any>(response);
    },
    list: async () => {
      const response = await ipcRenderer.invoke(Channels.Extensions.ListRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    installFromFolder: async (folderPath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.InstallFolderRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { folderPath },
      });
      return unwrapIpcResponse<any>(response);
    },
    setEnabled: async (id: string, enabled: boolean) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.SetEnabledRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, enabled },
      });
      return unwrapIpcResponse<any>(response);
    },
    uninstall: async (id: string) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.UninstallRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id },
      });
      return unwrapIpcResponse<any>(response);
    },
    activate: async (id: string, workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.ActivateRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    deactivate: async (id: string) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.DeactivateRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id },
      });
      return unwrapIpcResponse<any>(response);
    },
    executeCommand: async (id: string, command: string, args?: unknown[]) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.ExecuteCommandRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, command, args },
      });
      return unwrapIpcResponse<any>(response);
    },
    getHostStatus: async () => {
      const response = await ipcRenderer.invoke(Channels.Extensions.GetHostStatusRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    setNetworkPermission: async (id: string, approved: boolean, allowedDomains?: string[]) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.SetNetworkPermissionRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, approved, allowedDomains },
      });
      return unwrapIpcResponse<any>(response);
    },
    getAuditLog: async (limit?: number) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.GetAuditLogRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { limit },
      });
      return unwrapIpcResponse<any>(response);
    },
    getNetworkPolicy: async () => {
      const response = await ipcRenderer.invoke(Channels.Extensions.GetNetworkPolicyRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: {},
      });
      return unwrapIpcResponse<any>(response);
    },
    setNetworkPolicy: async (payload: { allowRules?: string[]; denyRules?: string[] }) => {
      const response = await ipcRenderer.invoke(Channels.Extensions.SetNetworkPolicyRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      });
      return unwrapIpcResponse<any>(response);
    },
  },
  skills: {
    list: async (workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Skills.ListRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    setEnabled: async (id: string, enabled: boolean, workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Skills.SetEnabledRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, enabled, workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    getActiveContext: async (workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Skills.GetActiveContextRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    saveCustom: async (payload: {
      name: string;
      description: string;
      instructions: string;
      slug?: string;
      workspacePath?: string;
    }) => {
      const response = await ipcRenderer.invoke(Channels.Skills.SaveCustomRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      });
      return unwrapIpcResponse<any>(response);
    },
    deleteCustom: async (id: string, workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Skills.DeleteCustomRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    importMarkdown: async (markdown: string, workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Skills.ImportSkillRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { markdown, workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
  },
  hooks: {
    list: async (workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Hooks.ListRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    setEnabled: async (id: string, enabled: boolean, workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Hooks.SetEnabledRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, enabled, workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    getAuditLog: async (limit?: number) => {
      const response = await ipcRenderer.invoke(Channels.Hooks.GetAuditLogRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { limit },
      });
      return unwrapIpcResponse<any>(response);
    },
    saveHook: async (payload: {
      id?: string;
      name: string;
      event: string;
      action?: 'audit_note' | 'command';
      command?: string;
      workspacePath?: string;
    }) => {
      const response = await ipcRenderer.invoke(Channels.Hooks.SaveHookRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      });
      return unwrapIpcResponse<any>(response);
    },
    deleteHook: async (id: string, workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Hooks.DeleteHookRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
    testHook: async (id: string, workspacePath?: string) => {
      const response = await ipcRenderer.invoke(Channels.Hooks.TestHookRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { id, workspacePath },
      });
      return unwrapIpcResponse<any>(response);
    },
  },
  debug: {
    launch: async (payload: { workspacePath: string; entryFile: string; args?: string[]; stopOnEntry?: boolean }) => {
      const response = await ipcRenderer.invoke(Channels.Debug.LaunchRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload,
      });
      return unwrapIpcResponse<any>(response);
    },
    attach: async (port: number, host = '127.0.0.1') => {
      const response = await ipcRenderer.invoke(Channels.Debug.AttachRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { port, host },
      });
      return unwrapIpcResponse<any>(response);
    },
    stop: async () => {
      const response = await ipcRenderer.invoke(Channels.Debug.StopRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    continue: async () => {
      const response = await ipcRenderer.invoke(Channels.Debug.ContinueRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    pause: async () => {
      const response = await ipcRenderer.invoke(Channels.Debug.PauseRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    stepOver: async () => {
      const response = await ipcRenderer.invoke(Channels.Debug.StepOverRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    stepInto: async () => {
      const response = await ipcRenderer.invoke(Channels.Debug.StepIntoRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    stepOut: async () => {
      const response = await ipcRenderer.invoke(Channels.Debug.StepOutRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    setBreakpoints: async (filePath: string, lines: number[]) => {
      const response = await ipcRenderer.invoke(Channels.Debug.SetBreakpointsRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { filePath, lines },
      });
      return unwrapIpcResponse<any>(response);
    },
    evaluate: async (expression: string, callFrameId?: string) => {
      const response = await ipcRenderer.invoke(Channels.Debug.EvaluateRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { expression, callFrameId },
      });
      return unwrapIpcResponse<any>(response);
    },
    getVariables: async (objectId: string) => {
      const response = await ipcRenderer.invoke(Channels.Debug.GetVariablesRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { objectId },
      });
      return unwrapIpcResponse<any[]>(response);
    },
    onEvent: (callback: (event: any) => void) => {
      const handler = (_event: any, payload: any) => callback(payload);
      ipcRenderer.on(Channels.Debug.OnEvent, handler);
      return { dispose: () => ipcRenderer.removeListener(Channels.Debug.OnEvent, handler) };
    },
  },
  app: {
    quit: () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      return ipcRenderer.invoke(Channels.App.QuitRequest, envelope);
    },
  },
  getGatewayUrl: () => {
    if (cachedAppConfig?.gatewayUrl !== undefined) {
      return cachedAppConfig.gatewayUrl || '';
    }
    return process.env.GATEWAY_URL || process.env.NEXT_PUBLIC_GATEWAY_URL || '';
  },
  isPackaged: () => {
    if (cachedAppConfig?.isPackaged !== undefined) {
      return cachedAppConfig.isPackaged;
    }
    if (typeof window !== 'undefined' && window.location.protocol === 'app:') {
      return true;
    }
    return process.env.IS_PACKAGED === 'true';
  },
  config: {
    get: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const res = await ipcRenderer.invoke(Channels.App.GetConfigRequest, envelope);
      if (res?.payload) {
        cachedAppConfig = res.payload;
      }
      return res?.payload;
    },
    setGatewayUrl: async (url: string) => {
      const envelope: RequestEnvelope<{ url: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { url },
      };
      const res = await ipcRenderer.invoke(Channels.App.SetGatewayUrlRequest, envelope);
      if (res?.errorName) {
        throw new Error(res.message || 'Failed to update Gateway URL');
      }
      if (res?.payload?.success && res.payload.gatewayUrl) {
        cachedAppConfig = {
          gatewayUrl: res.payload.gatewayUrl,
          isPackaged:
            cachedAppConfig?.isPackaged ??
            (typeof window !== 'undefined' && window.location.protocol === 'app:'),
          source: 'runtime',
        };
      }
      return res?.payload;
    },
    clearGatewayUrl: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const res = await ipcRenderer.invoke(Channels.App.ClearGatewayUrlRequest, envelope);
      const isPkg =
        cachedAppConfig?.isPackaged ??
        (typeof window !== 'undefined' && window.location.protocol === 'app:');
      cachedAppConfig = {
        gatewayUrl: isPkg ? null : 'http://localhost:8080',
        isPackaged: isPkg,
        source: isPkg ? 'none' : 'default_dev',
      };
      return res?.payload;
    },
  },
  window: {
    create: () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      return ipcRenderer.invoke(Channels.Window.CreateRequest, envelope);
    },
    close: () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      return ipcRenderer.invoke(Channels.Window.CloseRequest, envelope);
    },
    openExternal: (url: string) => {
      const envelope: RequestEnvelope<string> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: url,
      };
      return ipcRenderer.invoke(Channels.Window.OpenExternalRequest, envelope);
    },
    setApplicationMenu: (menuTree: any) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: menuTree,
      };
      return ipcRenderer.invoke(Channels.Window.SetApplicationMenu, envelope);
    },
    updateMenuState: (updates: any[]) => {
      const envelope: RequestEnvelope<any[]> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: updates,
      };
      return ipcRenderer.invoke(Channels.Window.UpdateMenuState, envelope);
    },
    onMenuCommand: (callback: (commandId: string) => void) => {
      const handler = (_event: any, payload: any) => {
        callback(payload); // payload is the commandId string
      };
      ipcRenderer.on(Channels.Window.OnMenuCommand, handler);
      return {
        dispose: () => {
          ipcRenderer.removeListener(Channels.Window.OnMenuCommand, handler);
        },
      };
    },
  },
  auth: {
    startGoogleOAuth: async (payload?: { gatewayUrl?: string; timeoutMs?: number; linkConfirmed?: boolean }) => {
      const envelope: RequestEnvelope<any> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: payload || {},
      };
      const response = await ipcRenderer.invoke(Channels.Auth.StartGoogleOAuthRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    cancelGoogleOAuth: async () => {
      const envelope: RequestEnvelope<void> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      };
      const response = await ipcRenderer.invoke(Channels.Auth.CancelGoogleOAuthRequest, envelope);
      return unwrapIpcResponse<{ cancelled: boolean }>(response);
    },
    exchangeHandoffTicket: async (ticket: string, gatewayUrl?: string) => {
      const envelope: RequestEnvelope<{ ticket: string; gatewayUrl?: string }> = {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { ticket, gatewayUrl },
      };
      const response = await ipcRenderer.invoke(Channels.Auth.ExchangeHandoffTicketRequest, envelope);
      return unwrapIpcResponse<any>(response);
    },
    onDeepLink: (callback: (url: string) => void) => {
      const handler = (_event: any, payload: string) => {
        callback(payload);
      };
      ipcRenderer.on('ag:deep-link', handler);
      return {
        dispose: () => {
          ipcRenderer.removeListener('ag:deep-link', handler);
        },
      };
    },
  },
  update: {
    getState: async () => {
      const response = await ipcRenderer.invoke(Channels.Update.GetStateRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    checkForUpdates: async (manual = true) => {
      const response = await ipcRenderer.invoke(Channels.Update.CheckForUpdatesRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { manual },
      });
      return unwrapIpcResponse<any>(response);
    },
    downloadUpdate: async () => {
      const response = await ipcRenderer.invoke(Channels.Update.DownloadUpdateRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    cancelDownload: async () => {
      const response = await ipcRenderer.invoke(Channels.Update.CancelDownloadRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: undefined,
      });
      return unwrapIpcResponse<any>(response);
    },
    installAndRestart: async (force = false) => {
      const response = await ipcRenderer.invoke(Channels.Update.InstallAndRestartRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { force },
      });
      return unwrapIpcResponse<any>(response);
    },
    dismissUpdate: async (rememberVersion = true) => {
      const response = await ipcRenderer.invoke(Channels.Update.DismissUpdateRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: { rememberVersion },
      });
      return unwrapIpcResponse<any>(response);
    },
    setPreferences: async (prefs: { autoCheckEnabled?: boolean; channel?: 'stable' | 'beta' }) => {
      const response = await ipcRenderer.invoke(Channels.Update.SetPreferencesRequest, {
        version: ProtocolVersion.V1,
        requestId: crypto.randomUUID(),
        payload: prefs,
      });
      return unwrapIpcResponse<any>(response);
    },
    onStateChanged: (callback: (state: any) => void) => {
      const handler = (_event: any, payload: any) => callback(payload);
      ipcRenderer.on(Channels.Update.OnStateChanged, handler);
      return {
        dispose: () => {
          ipcRenderer.removeListener(Channels.Update.OnStateChanged, handler);
        },
      };
    },
  },
});
