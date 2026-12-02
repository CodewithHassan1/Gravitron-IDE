import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';
import { ProtocolVersion, Channels } from '@ag/protocol';

let specialistRegistryInstance: any;

const runtimeMock = {
  startAgent: vi.fn().mockReturnValue('agent-abc'),
  cancelAgent: vi.fn(),
  approveTool: vi.fn(),
  getSnapshot: vi.fn().mockReturnValue(null),
  getSpecialistRegistry: vi.fn(() => specialistRegistryInstance),
  enableSpecialist: vi.fn((name: string) => specialistRegistryInstance.enableSpecialist(name)),
  disableSpecialist: vi.fn((name: string) => specialistRegistryInstance.disableSpecialist(name)),
  connectAgentRouter: vi.fn().mockResolvedValue({
    connected: true,
    toolsDiscovered: 1,
    tools: ['softwareengineeringexpert'],
    approvedTools: ['softwareengineeringexpert'],
    registeredTools: ['softwareengineeringexpert'],
  }),
};

vi.mock('@ag/worker-ai', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, any>;
  specialistRegistryInstance = new actual.SpecialistRegistry();
  return {
    ...actual,
    AgentRuntime: vi.fn().mockImplementation(() => runtimeMock),
  };
});

const MOCK_WINDOW: any = { broadcast: vi.fn() };
const MOCK_WORKSPACE: any = {
  registerHandlers: vi.fn().mockReturnValue([
    { channel: Channels.Workspace.ReadFile, handler: vi.fn().mockResolvedValue('') },
    { channel: Channels.Workspace.WriteFile, handler: vi.fn().mockResolvedValue(undefined) },
  ]),
};
const MOCK_EXECUTION: any = {};
const MOCK_INTELLIGENCE: any = {};

let delegationToken = '';
let gatewayPublicPem = '';
let exchangeRequest: any = null;

async function mintDelegation(execId: string): Promise<string> {
  const pair = await generateKeyPair('ES256', { extractable: true });
  gatewayPublicPem = await exportSPKI(pair.publicKey);
  return new SignJWT({
    purpose: 'agent_delegation',
    user_id: 'user-bob',
    org_id: 'org_alpha',
    execution_id: execId,
    scope: 'agent:execute',
  })
    .setProtectedHeader({ alg: 'ES256' })
    .setIssuedAt()
    .setExpirationTime('15m')
    .setIssuer('ag-internal-gateway')
    .setAudience('worker-ai')
    .setJti('jti-exch-1')
    .sign(pair.privateKey);
}

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.AGENT_GATEWAY_URL = 'http://localhost:3100';
  process.env.AGENT_HOST_SECRET = 'host-secret-for-test';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-suite-key';

  delegationToken = await mintDelegation('exec-elect-1');
  process.env.INTERNAL_PUBLIC_KEY = gatewayPublicPem;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.endsWith('/api/v1/agent/delegations')) {
        exchangeRequest = { init, body: JSON.parse(init.body || '{}') };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            delegation: delegationToken,
            executionId: 'exec-elect-1',
            userId: 'user-bob',
            orgId: 'org_alpha',
            scope: 'agent:execute',
          }),
        } as any;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    })
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('PHASE 8.3 Electron Main Process Delegation Exchange', () => {
  it('exchanges the renderer access token for a verified delegation and passes only metadata to the runtime', async () => {
    vi.resetModules();
    const { AgentIpcService } = await import('../AgentIpcService');
    const service = new AgentIpcService(
      MOCK_WINDOW,
      MOCK_WORKSPACE,
      MOCK_EXECUTION,
      MOCK_INTELLIGENCE
    );

    const startHandler = service
      .registerHandlers()
      .find((h) => h.channel === Channels.Agent.StartRequest)!;
    const ctx: any = { requestId: 'req-1' };

    const response = await startHandler.handler(
      {
        workspaceId: 'ws-1',
        conversationId: 'conv-1',
        prompt: 'summarize',
        providerType: 'anthropic',
        providerConfig: {},
        accessToken: 'renderer.access.token.xyz',
      },
      ctx
    );

    // The ephemeral delegation was obtained from the Gateway using the
    // renderer's own access token plus the execution-host secret.
    expect(exchangeRequest.init.headers['Authorization']).toBe('Bearer renderer.access.token.xyz');
    expect(exchangeRequest.init.headers['X-Agent-Host-Token']).toBe('host-secret-for-test');

    // The runtime started bound to the verified execution identity. ONLY
    // metadata reached the runtime - never a bearer credential.
    expect(runtimeMock.startAgent).toHaveBeenCalledTimes(1);
    const delegationArg = runtimeMock.startAgent.mock.calls[0][6];
    expect(delegationArg).toEqual({
      executionId: 'exec-elect-1',
      userId: 'user-bob',
      orgId: 'org_alpha',
      scope: 'agent:execute',
      jti: 'jti-exch-1',
    });

    // The renderer receives ONLY the agent id - never a raw delegation token.
    expect(response).toEqual({
      version: ProtocolVersion.V1,
      requestId: 'req-1',
      payload: { agentId: 'agent-abc' },
    });
    expect(JSON.stringify(response)).not.toContain('delegation');
    expect(JSON.stringify(response)).not.toContain('jti-exch-1');
  });

  it('fails closed when the renderer supplies no access token', async () => {
    vi.resetModules();
    const { AgentIpcService } = await import('../AgentIpcService');
    const service = new AgentIpcService(
      MOCK_WINDOW,
      MOCK_WORKSPACE,
      MOCK_EXECUTION,
      MOCK_INTELLIGENCE
    );

    const startHandler = service
      .registerHandlers()
      .find((h) => h.channel === Channels.Agent.StartRequest)!;
    await expect(
      startHandler.handler(
        {
          workspaceId: 'ws-1',
          conversationId: 'c',
          prompt: 'p',
          providerType: 'x',
          providerConfig: {},
          accessToken: '',
        },
        { requestId: 'req-2' } as any
      )
    ).rejects.toThrow('renderer access token is required');
  });

  it('handles GetProviderConfigRequest and SetProviderConfigRequest securely', async () => {
    vi.resetModules();
    const { AgentIpcService } = await import('../AgentIpcService');
    const service = new AgentIpcService(
      MOCK_WINDOW,
      MOCK_WORKSPACE,
      MOCK_EXECUTION,
      MOCK_INTELLIGENCE
    );

    const getHandler = service
      .registerHandlers()
      .find((h) => h.channel === Channels.Agent.GetProviderConfigRequest)!;
    const setHandler = service
      .registerHandlers()
      .find((h) => h.channel === Channels.Agent.SetProviderConfigRequest)!;

    // Initially active provider is gemini, and anthropic has its env key configured from beforeAll
    const initialConfig = await getHandler.handler(undefined, { requestId: 'req-get-1' } as any);
    expect(initialConfig.payload.activeProvider).toBe('gemini');
    expect(initialConfig.payload.providers.find((p: any) => p.type === 'anthropic').isConfigured).toBe(true);

    // Set OpenAI provider credentials via IPC
    const setRes = await setHandler.handler(
      {
        providerType: 'openai',
        apiKey: 'sk-new-openai-key',
        model: 'gpt-4o',
      },
      { requestId: 'req-set-1' } as any
    );
    expect(setRes.payload.success).toBe(true);
    expect(setRes.payload.isConfigured).toBe(true);

    // Verify updated config without revealing the key
    const updatedConfig = await getHandler.handler(undefined, { requestId: 'req-get-2' } as any);
    expect(updatedConfig.payload.activeProvider).toBe('openai');
    const openai = updatedConfig.payload.providers.find((p: any) => p.type === 'openai');
    expect(openai.isConfigured).toBe(true);
    expect(JSON.stringify(updatedConfig)).not.toContain('sk-new-openai-key');
  });

  it('fails with subscription-first error when unconfigured provider has no active subscription or API key', async () => {
    vi.resetModules();
    delete process.env.OPENAI_API_KEY;
    const { AgentIpcService } = await import('../AgentIpcService');
    const service = new AgentIpcService(
      MOCK_WINDOW,
      MOCK_WORKSPACE,
      MOCK_EXECUTION,
      MOCK_INTELLIGENCE
    );

    const startHandler = service
      .registerHandlers()
      .find((h) => h.channel === Channels.Agent.StartRequest)!;

    await expect(
      startHandler.handler(
        {
          workspaceId: 'ws-1',
          conversationId: 'c-openai',
          prompt: 'test prompt',
          providerType: 'openai',
          providerConfig: {},
          accessToken: 'valid.token',
        },
        { requestId: 'req-openai-1' } as any
      )
    ).rejects.toThrow('OpenAI is not connected. Connect an eligible subscription or API key');
  });

  it('exposes AgentRouter specialist status, discovery, and allowlist-enforced enable/disable via IPC', async () => {
    vi.resetModules();
    const { AgentIpcService } = await import('../AgentIpcService');
    const service = new AgentIpcService(
      MOCK_WINDOW,
      MOCK_WORKSPACE,
      MOCK_EXECUTION,
      MOCK_INTELLIGENCE
    );

    const handlers = service.registerHandlers();
    const statusHandler = handlers.find(
      (h) => h.channel === Channels.Agent.GetSpecialistsStatusRequest
    )!;
    const toggleHandler = handlers.find(
      (h) => h.channel === Channels.Agent.SetSpecialistEnabledRequest
    )!;
    const discoverHandler = handlers.find(
      (h) => h.channel === Channels.Agent.DiscoverSpecialistsRequest
    )!;

    const initial = await statusHandler.handler(undefined, { requestId: 'spec-1' } as any);
    expect(initial.approvedCount).toBeGreaterThanOrEqual(7);
    expect(initial.specialists.some((s: any) => s.name === 'softwareengineeringexpert')).toBe(true);
    expect(initial.specialists.some((s: any) => s.name === 'exploitagent')).toBe(false);

    const discovered = await discoverHandler.handler({}, { requestId: 'spec-2' } as any);
    expect(discovered.connected).toBe(true);

    const toggled = await toggleHandler.handler(
      { name: 'softwareengineeringexpert', enabled: false },
      { requestId: 'spec-3' } as any
    );
    expect(
      toggled.specialists.find((s: any) => s.name === 'softwareengineeringexpert').enabled
    ).toBe(false);

    // Excluded specialists cannot be enabled
    const blocked = await toggleHandler.handler(
      { name: 'exploitagent', enabled: true },
      { requestId: 'spec-4' } as any
    );
    expect(blocked.error).toContain('excluded or not on the approved allowlist');
  });

  it('fails closed in packaged production mode only when Gateway URL is missing, and succeeds with user JWT without AGENT_HOST_SECRET or INTERNAL_PUBLIC_KEY', async () => {
    const prevPackaged = process.env.IS_PACKAGED;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAgentGateway = process.env.AGENT_GATEWAY_URL;
    const prevGateway = process.env.GATEWAY_URL;
    const prevSecret = process.env.AGENT_HOST_SECRET;
    const prevPublicKey = process.env.INTERNAL_PUBLIC_KEY;
    const originalFetch = globalThis.fetch;

    try {
      process.env.IS_PACKAGED = 'true';
      process.env.NODE_ENV = 'production';
      delete process.env.AGENT_GATEWAY_URL;
      delete process.env.GATEWAY_URL;
      delete process.env.AGENT_HOST_SECRET;
      delete process.env.INTERNAL_PUBLIC_KEY;

      let gatewayConfigUrl: string | null = null;
      const mockConfigService = {
        getConfig: () => ({
          gatewayUrl: gatewayConfigUrl,
          isPackaged: true,
          source: 'config-file',
        }),
      };

      vi.resetModules();
      const { AgentIpcService } = await import('../AgentIpcService');
      const service = new AgentIpcService(
        MOCK_WINDOW,
        MOCK_WORKSPACE,
        MOCK_EXECUTION,
        MOCK_INTELLIGENCE,
        undefined,
        undefined,
        mockConfigService as any
      );

      const startHandler = service
        .registerHandlers()
        .find((h) => h.channel === Channels.Agent.StartRequest)!;

      // Without Gateway URL configured anywhere, packaged mode still fails closed.
      await expect(
        startHandler.handler(
          {
            workspaceId: 'ws-prod-1',
            conversationId: 'c-prod-1',
            prompt: 'test',
            providerType: 'anthropic',
            providerConfig: {},
            accessToken: 'valid.user.jwt',
          },
          { requestId: 'req-prod-fail-1' } as any
        )
      ).rejects.toThrow('Gateway URL is not configured');

      // With Server Settings gatewayUrl configured and NO AGENT_HOST_SECRET /
      // INTERNAL_PUBLIC_KEY env vars, packaged Windows clients authenticate with
      // the user's JWT and fetch/cache the Gateway verification public key.
      gatewayConfigUrl = 'https://gateway.example.com/';
      const primaryPair = await generateKeyPair('ES256', { extractable: true });
      const primaryPublicPem = await exportSPKI(primaryPair.publicKey);
      const rotatedPair = await generateKeyPair('ES256', { extractable: true });
      const rotatedPublicPem = await exportSPKI(rotatedPair.publicKey);
      let useRotatedKey = false;
      let keyFetchCount = 0;
      const prodRequests: Array<{ url: string; headers: Record<string, string> }> = [];

      const signWithPair = async (
        pair: Awaited<ReturnType<typeof generateKeyPair>>,
        executionId: string,
        jti: string
      ) =>
        new SignJWT({
          purpose: 'agent_delegation',
          execution_id: executionId,
          user_id: 'user-bob',
          org_id: 'org_alpha',
          scope: 'agent:execute',
        })
          .setProtectedHeader({ alg: 'ES256' })
          .setIssuedAt()
          .setExpirationTime('15m')
          .setIssuer('ag-internal-gateway')
          .setAudience('worker-ai')
          .setJti(jti)
          .sign(pair.privateKey);

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: any, init?: any) => {
          const url = typeof input === 'string' ? input : (input as Request).url;
          const headers = (init?.headers || {}) as Record<string, string>;
          prodRequests.push({ url, headers });

          if (url === 'https://gateway.example.com/api/v1/agent/delegations') {
            const activePair = useRotatedKey ? rotatedPair : primaryPair;
            const executionId = useRotatedKey ? 'exec-prod-rotated' : 'exec-prod-1';
            const jti = useRotatedKey ? 'jti-prod-rot' : 'jti-prod-1';
            const token = await signWithPair(activePair, executionId, jti);

            return {
              ok: true,
              status: 200,
              json: async () => ({
                delegation: token,
                executionId,
                userId: 'user-bob',
                orgId: 'org_alpha',
                scope: 'agent:execute',
              }),
            } as any;
          }

          if (url === 'https://gateway.example.com/api/v1/agent/delegation-key') {
            keyFetchCount += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                publicKey: useRotatedKey ? rotatedPublicPem : primaryPublicPem,
                algorithm: 'ES256',
                issuer: 'ag-internal-gateway',
                audience: 'worker-ai',
              }),
            } as any;
          }

          throw new Error(`Unexpected fetch: ${url}`);
        })
      );

      runtimeMock.startAgent.mockClear();

      const res1 = await startHandler.handler(
        {
          workspaceId: 'ws-prod-1',
          conversationId: 'c-prod-1',
          prompt: 'first packaged run',
          providerType: 'anthropic',
          providerConfig: {},
          accessToken: 'valid.user.jwt',
        },
        { requestId: 'req-prod-ok-1' } as any
      );
      expect(res1.payload).toEqual({ agentId: 'agent-abc' });
      expect(prodRequests[0].url).toBe('https://gateway.example.com/api/v1/agent/delegations');
      expect(prodRequests[0].headers['Authorization']).toBe('Bearer valid.user.jwt');
      expect(prodRequests[0].headers['X-Agent-Host-Token']).toBeUndefined();
      expect(keyFetchCount).toBe(1);
      expect(runtimeMock.startAgent.mock.calls[0][6]).toMatchObject({
        executionId: 'exec-prod-1',
        userId: 'user-bob',
        orgId: 'org_alpha',
        scope: 'agent:execute',
      });

      // Second call reuses the cached Gateway public key without re-fetching it.
      await startHandler.handler(
        {
          workspaceId: 'ws-prod-1',
          conversationId: 'c-prod-2',
          prompt: 'second packaged run',
          providerType: 'anthropic',
          providerConfig: {},
          accessToken: 'valid.user.jwt',
        },
        { requestId: 'req-prod-ok-2' } as any
      );
      expect(keyFetchCount).toBe(1);

      // If Gateway rotates its signing key while cached, Electron refreshes the key once and succeeds.
      useRotatedKey = true;
      const res3 = await startHandler.handler(
        {
          workspaceId: 'ws-prod-1',
          conversationId: 'c-prod-3',
          prompt: 'rotated key run',
          providerType: 'anthropic',
          providerConfig: {},
          accessToken: 'valid.user.jwt',
        },
        { requestId: 'req-prod-ok-3' } as any
      );
      expect(res3.payload).toEqual({ agentId: 'agent-abc' });
      expect(keyFetchCount).toBe(2);
      expect(runtimeMock.startAgent.mock.calls[2][6]).toMatchObject({
        executionId: 'exec-prod-rotated',
        jti: 'jti-prod-rot',
      });
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      if (prevPackaged !== undefined) process.env.IS_PACKAGED = prevPackaged;
      else delete process.env.IS_PACKAGED;
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
      else delete process.env.NODE_ENV;
      if (prevAgentGateway !== undefined) process.env.AGENT_GATEWAY_URL = prevAgentGateway;
      else delete process.env.AGENT_GATEWAY_URL;
      if (prevGateway !== undefined) process.env.GATEWAY_URL = prevGateway;
      else delete process.env.GATEWAY_URL;
      if (prevSecret !== undefined) process.env.AGENT_HOST_SECRET = prevSecret;
      else delete process.env.AGENT_HOST_SECRET;
      if (prevPublicKey !== undefined) process.env.INTERNAL_PUBLIC_KEY = prevPublicKey;
      else delete process.env.INTERNAL_PUBLIC_KEY;
    }
  });
});
