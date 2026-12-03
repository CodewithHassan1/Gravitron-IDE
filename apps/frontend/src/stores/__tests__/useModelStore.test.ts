import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../auth';
import { useModelStore } from '../useModelStore';

describe('useModelStore live provider model discovery and OAuth token forwarding', () => {
  const hadWindow = typeof (globalThis as any).window !== 'undefined';
  const originalWindow = (globalThis as any).window;
  const originalAgApi = originalWindow?.agApi;

  beforeEach(() => {
    vi.restoreAllMocks();
    if (!hadWindow) {
      vi.stubGlobal('window', {});
    }
    useModelStore.setState({
      providerConnections: [],
      providerConnectionsLoading: false,
      entitlements: null,
      entitlementsError: null,
    });
    useAuthStore.setState({
      status: 'AUTHENTICATED',
      accessToken: 'jwt-session-abc',
      user: { id: 'user-42', email: 'dev@example.com', displayName: 'Dev' } as any,
    });
  });

  it('forwards gatewayAccessToken on connectProviderOAuth and refreshes live models', async () => {
    const connectProviderOAuthMock = vi.fn().mockResolvedValue({
      providerType: 'gemini',
      displayName: 'Google Gemini',
      status: 'connected',
      authMethod: 'google_ai_oauth',
      accessLayer: 'official_third_party_subscription',
      supportedAuthMethods: ['google_ai_oauth', 'google_cloud_adc', 'api_key'],
      availableModels: ['gemini-2.5-flash'],
      policyNote: 'note',
    });

    const getProviderConnectionsMock = vi.fn().mockResolvedValue([
      {
        providerType: 'gemini',
        displayName: 'Google Gemini',
        status: 'connected',
        authMethod: 'google_ai_oauth',
        accessLayer: 'official_third_party_subscription',
        supportedAuthMethods: ['google_ai_oauth', 'google_cloud_adc', 'api_key'],
        availableModels: ['gemini-2.5-flash'],
        policyNote: 'note',
      },
    ]);

    const refreshProviderModelsMock = vi.fn().mockResolvedValue([
      {
        providerType: 'gemini',
        displayName: 'Google Gemini',
        status: 'connected',
        authMethod: 'google_ai_oauth',
        accessLayer: 'official_third_party_subscription',
        supportedAuthMethods: ['google_ai_oauth', 'google_cloud_adc', 'api_key'],
        availableModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
        policyNote: 'note',
      },
    ]);

    (window as any).agApi = {
      agent: {
        start: vi.fn(),
        onEvent: vi.fn(),
        connectProviderOAuth: connectProviderOAuthMock,
        getProviderConnections: getProviderConnectionsMock,
        refreshProviderModels: refreshProviderModelsMock,
        setActiveUser: getProviderConnectionsMock,
        getEntitlements: vi.fn(),
        clearEntitlements: vi.fn(),
      },
    };

    try {
      await useModelStore.getState().connectProviderOAuth({
        providerType: 'gemini',
        authMethod: 'google_ai_oauth',
      });

      expect(connectProviderOAuthMock).toHaveBeenCalledWith(
        expect.objectContaining({
          providerType: 'gemini',
          authMethod: 'google_ai_oauth',
          gatewayAccessToken: 'jwt-session-abc',
        })
      );

      const refreshed = await useModelStore.getState().refreshProviderModels('gemini');
      expect(refreshProviderModelsMock).toHaveBeenCalledWith({
        providerType: 'gemini',
        gatewayAccessToken: 'jwt-session-abc',
      });
      expect(refreshed[0].availableModels).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
      expect(useModelStore.getState().providerConnections[0].availableModels).toEqual([
        'gemini-2.5-flash',
        'gemini-2.5-pro',
      ]);
    } finally {
      if (!hadWindow) {
        vi.unstubAllGlobals();
      } else {
        (window as any).agApi = originalAgApi;
      }
    }
  });
});
