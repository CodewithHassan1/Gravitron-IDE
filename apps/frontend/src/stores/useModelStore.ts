import { create } from 'zustand';
import type {
  AccountEntitlements,
  ConnectProviderRequestPayload,
  CloudProviderId,
  DownloadProgressInfo,
  LocalModelsSnapshot,
  LocalRuntimeStatus,
  ProviderConnectionInfo,
} from '@ag/protocol';
import { AgentManager } from '../services/ai/AgentManager';
import { modelManager } from '../services/models/ModelManager';
import { useAuthStore } from './auth';

const agentManager = new AgentManager();

interface ModelStoreState {
  entitlements: AccountEntitlements | null;
  entitlementsLoading: boolean;
  entitlementsError: string | null;
  localSnapshot: LocalModelsSnapshot | null;
  localLoading: boolean;
  localError: string | null;
  providerConnections: ProviderConnectionInfo[];
  providerConnectionsLoading: boolean;
  isMarketplaceOpen: boolean;
  isSetupWizardOpen: boolean;
  setMarketplaceOpen: (open: boolean) => void;
  setSetupWizardOpen: (open: boolean) => void;
  fetchEntitlements: (accessToken: string | null) => Promise<AccountEntitlements | null>;
  clearEntitlements: () => Promise<void>;
  refreshProviderConnections: () => Promise<ProviderConnectionInfo[]>;
  refreshProviderModels: (providerType?: CloudProviderId) => Promise<ProviderConnectionInfo[]>;
  connectProvider: (payload: ConnectProviderRequestPayload) => Promise<ProviderConnectionInfo | null>;
  connectProviderOAuth: (payload: {
    providerType: CloudProviderId;
    authMethod?: ConnectProviderRequestPayload['authMethod'];
    projectId?: string;
    gatewayUrl?: string;
    gatewayAccessToken?: string;
    partnerHint?: ConnectProviderRequestPayload['partnerHint'];
    planHint?: string;
  }) => Promise<ProviderConnectionInfo | null>;
  cancelProviderOAuth: () => Promise<void>;
  disconnectProvider: (providerType: CloudProviderId, accountIdentity?: string) => Promise<ProviderConnectionInfo[]>;
  switchProviderAccount: (providerType: CloudProviderId, accountIdentity: string) => Promise<ProviderConnectionInfo[]>;
  syncActiveUser: (userId?: string | null) => Promise<void>;
  refreshLocalModels: () => Promise<LocalModelsSnapshot | null>;
  applyDownloadProgress: (info: DownloadProgressInfo) => void;
  applyRuntimeStatus: (status: LocalRuntimeStatus) => void;
}

export const useModelStore = create<ModelStoreState>((set, get) => ({
  entitlements: null,
  entitlementsLoading: false,
  entitlementsError: null,
  localSnapshot: null,
  localLoading: false,
  localError: null,
  providerConnections: [],
  providerConnectionsLoading: false,
  isMarketplaceOpen: false,
  isSetupWizardOpen: false,

  setMarketplaceOpen: (open) => set({ isMarketplaceOpen: open }),
  setSetupWizardOpen: (open) => set({ isSetupWizardOpen: open }),

  fetchEntitlements: async (accessToken) => {
    if (!accessToken || !agentManager.isAvailable()) {
      set({ entitlements: null, entitlementsError: null });
      return null;
    }
    set({ entitlementsLoading: true, entitlementsError: null });
    try {
      const data = await agentManager.getEntitlements(accessToken);
      set({ entitlements: data, entitlementsLoading: false });
      return data;
    } catch (err: any) {
      set({
        entitlementsLoading: false,
        entitlementsError: err?.message || 'Unable to load account subscription entitlements.',
      });
      return null;
    }
  },

  clearEntitlements: async () => {
    set({ entitlements: null, entitlementsError: null });
    if (agentManager.isAvailable()) {
      await agentManager.clearEntitlements().catch(() => {});
    }
  },

  refreshProviderConnections: async () => {
    if (!agentManager.isAvailable()) return [];
    set({ providerConnectionsLoading: true });
    try {
      const conns = await agentManager.getProviderConnections();
      set({ providerConnections: conns || [], providerConnectionsLoading: false });
      return conns || [];
    } catch {
      set({ providerConnectionsLoading: false });
      return [];
    }
  },

  refreshProviderModels: async (providerType) => {
    if (!agentManager.isAvailable()) return [];
    set({ providerConnectionsLoading: true });
    try {
      const accessToken = useAuthStore.getState().accessToken || undefined;
      const conns = await agentManager.refreshProviderModels({
        providerType,
        gatewayAccessToken: accessToken,
      });
      set({ providerConnections: conns || [], providerConnectionsLoading: false });
      return conns || [];
    } catch {
      set({ providerConnectionsLoading: false });
      return get().providerConnections;
    }
  },

  connectProvider: async (payload) => {
    if (!agentManager.isAvailable()) return null;
    const updated = await agentManager.connectProvider(payload);
    await get().refreshProviderConnections();
    return updated;
  },

  connectProviderOAuth: async (payload) => {
    if (!agentManager.isAvailable()) return null;
    const accessToken = payload.gatewayAccessToken || useAuthStore.getState().accessToken || undefined;
    const updated = await agentManager.connectProviderOAuth({
      ...payload,
      gatewayAccessToken: accessToken,
    });
    await get().refreshProviderConnections();
    return updated;
  },

  cancelProviderOAuth: async () => {
    if (!agentManager.isAvailable()) return;
    await agentManager.cancelProviderOAuth();
  },

  disconnectProvider: async (providerType, accountIdentity) => {
    if (!agentManager.isAvailable()) return [];
    const conns = await agentManager.disconnectProvider(providerType, accountIdentity);
    set({ providerConnections: conns || [] });
    return conns || [];
  },

  switchProviderAccount: async (providerType, accountIdentity) => {
    if (!agentManager.isAvailable()) return [];
    const conns = await agentManager.switchProviderAccount(providerType, accountIdentity);
    set({ providerConnections: conns || [] });
    return conns || [];
  },

  syncActiveUser: async (userId) => {
    if (!agentManager.isAvailable()) return;
    const conns = await agentManager.setActiveUser(userId);
    set({ providerConnections: conns || [] });
    if ((conns || []).some((c) => c.status === 'connected')) {
      void get().refreshProviderModels();
    }
  },

  refreshLocalModels: async () => {
    if (!modelManager.isAvailable()) return null;
    set({ localLoading: true, localError: null });
    try {
      const snapshot = await modelManager.getCatalogSnapshot();
      set({ localSnapshot: snapshot, localLoading: false });
      return snapshot;
    } catch (err: any) {
      set({
        localLoading: false,
        localError: err?.message || 'Failed to inspect local models.',
      });
      return null;
    }
  },

  applyDownloadProgress: (info) => {
    const snap = get().localSnapshot;
    if (!snap) return;
    const updatedModels = snap.models.map((m) =>
      m.entry.id === info.modelId
        ? {
            ...m,
            installState: info.state,
            downloadProgress: info,
          }
        : m
    );
    set({ localSnapshot: { ...snap, models: updatedModels } });
    if (info.state === 'installed' || info.state === 'not_installed') {
      void get().refreshLocalModels();
    }
  },

  applyRuntimeStatus: (status) => {
    const snap = get().localSnapshot;
    if (!snap) return;
    const updatedModels = snap.models.map((m) => ({
      ...m,
      isLoaded: status.status === 'running' && status.loadedModelId === m.entry.id,
    }));
    set({ localSnapshot: { ...snap, runtime: status, models: updatedModels } });
  },
}));

if (typeof window !== 'undefined') {
  useAuthStore.subscribe((state, prevState) => {
    const store = useModelStore.getState();
    if (
      state.status === 'AUTHENTICATED' &&
      state.accessToken &&
      (state.accessToken !== prevState.accessToken || prevState.status !== 'AUTHENTICATED')
    ) {
      void store
        .syncActiveUser(state.user?.id || null)
        .then(() => useModelStore.getState().clearEntitlements())
        .then(() => useModelStore.getState().fetchEntitlements(state.accessToken));
    } else if (
      (state.status === 'UNAUTHENTICATED' || state.status === 'SESSION_EXPIRED') &&
      prevState.status !== state.status
    ) {
      void store.clearEntitlements();
    }
  });
}
