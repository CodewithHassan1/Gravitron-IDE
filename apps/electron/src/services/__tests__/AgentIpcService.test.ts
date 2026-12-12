import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';
import { ProtocolVersion, Channels } from '@ag/protocol';

let specialistRegistryInstance: any;

const runtimeMock = {
  startAgent: vi.fn().mockReturnValue('agent-abc'),
  cancelAgent: vi.fn(),
  approveTool: vi.fn(),
  getPendingApproval: vi.fn().mockReturnValue(null),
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

  it('lists, accepts, reverts, and validates run checkpoint IPC handlers cleanly', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ipc-cp-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const cpDir = path.join(tmpRoot, 'cp');
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'src', 'index.ts'), 'export const n = 1;\n', 'utf8');

    try {
      const wsService: any = {
        workspaceInfo: vi.fn().mockResolvedValue({ path: wsDir, isFile: false }),
        registerHandlers: vi.fn().mockReturnValue([
          {
            channel: Channels.Workspace.ReadFile,
            handler: async ({ path: rel }: { path: string }) =>
              fs.readFileSync(path.join(wsDir, rel), 'utf8'),
          },
          {
            channel: Channels.Workspace.WriteFile,
            handler: async ({ path: rel, content }: { path: string; content: string }) => {
              fs.writeFileSync(path.join(wsDir, rel), content, 'utf8');
            },
          },
        ]),
      };

      const { AgentIpcService } = await import('../AgentIpcService');
      const service = new AgentIpcService(
        MOCK_WINDOW,
        wsService,
        MOCK_EXECUTION,
        MOCK_INTELLIGENCE,
        undefined,
        undefined,
        undefined,
        undefined,
        cpDir
      );
      const handlers = service.registerHandlers();
      const startHandler = handlers.find((h) => h.channel === Channels.Agent.StartRequest)!;
      const listCpHandler = handlers.find((h) => h.channel === Channels.Agent.ListRunCheckpointsRequest)!;
      const acceptCpHandler = handlers.find((h) => h.channel === Channels.Agent.AcceptCheckpointRequest)!;
      const revertCpHandler = handlers.find((h) => h.channel === Channels.Agent.RevertCheckpointRequest)!;

      // Seed checkpoint via start + bridge writeFile
      await startHandler.handler(
        {
          workspaceId: wsDir,
          conversationId: 'c-cp-1',
          agentId: 'agent-cp-1',
          prompt: 'edit index.ts',
          providerType: 'anthropic',
          providerConfig: {},
          accessToken: 'valid.user.jwt',
        },
        { requestId: 'req-cp-start' } as any
      );
      await (service as any).capabilityBridge.writeFile(
        { agentId: 'agent-cp-1', workspaceId: wsDir, signal: new AbortController().signal },
        'src/index.ts',
        'export const n = 2;\n'
      );

      const listRes = await listCpHandler.handler({ workspaceId: wsDir }, { requestId: 'req-cp-list' } as any);
      expect(listRes.payload).toHaveLength(1);
      expect(listRes.payload[0].changes[0].path).toBe('src/index.ts');
      expect(listRes.payload[0].changes[0].addedLines).toBe(1);

      const acceptRes = await acceptCpHandler.handler(
        { checkpointId: 'agent-cp-1', workspaceId: wsDir, filePath: 'src/index.ts' },
        { requestId: 'req-cp-accept' } as any
      );
      expect(acceptRes.payload.status).toBe('accepted');
      expect(acceptRes.payload.changes[0].accepted).toBe(true);

      // Accepted checkpoint refuses automatic rollback cleanly
      await expect(
        revertCpHandler.handler(
          { checkpointId: 'agent-cp-1', workspaceId: wsDir },
          { requestId: 'req-cp-rev-accepted' } as any
        )
      ).rejects.toThrow(/already been accepted/i);

      // Missing required params must reject
      await expect(
        revertCpHandler.handler({ checkpointId: '', workspaceId: '' }, { requestId: 'req-bad' } as any)
      ).rejects.toThrow(/required/i);

      // Start an unaccepted checkpoint and verify RevertCheckpointRequest restores original contents
      await startHandler.handler(
        {
          workspaceId: wsDir,
          conversationId: 'c-cp-2',
          agentId: 'agent-cp-2',
          prompt: 'edit index.ts for revert',
          providerType: 'anthropic',
          providerConfig: {},
          accessToken: 'valid.user.jwt',
        },
        { requestId: 'req-cp-start-2' } as any
      );
      await (service as any).capabilityBridge.writeFile(
        { agentId: 'agent-cp-2', workspaceId: wsDir, signal: new AbortController().signal },
        'src/index.ts',
        'export const n = 999;\n'
      );
      const revertRes = await revertCpHandler.handler(
        { checkpointId: 'agent-cp-2', workspaceId: wsDir },
        { requestId: 'req-cp-rev' } as any
      );
      expect(revertRes.payload.status).toBe('reverted');
      expect(fs.readFileSync(path.join(wsDir, 'src', 'index.ts'), 'utf8')).toBe('export const n = 2;\n');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces workspace trust, tool permissions, forged approval rejection, and read-only audit IPC', async () => {
    vi.resetModules();
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ipc-policy-test-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const cpDir = path.join(tmpRoot, 'checkpoints');
    const policyDir = path.join(tmpRoot, 'policy');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'demo.txt'), 'hello', 'utf8');

    try {
      const { AgentIpcService } = await import('../AgentIpcService');
      const { ExecutionPolicyService } = await import('../security/ExecutionPolicyService');
      const policySvc = new ExecutionPolicyService(policyDir);
      const service = new AgentIpcService(
        MOCK_WINDOW,
        MOCK_WORKSPACE,
        MOCK_EXECUTION,
        MOCK_INTELLIGENCE,
        undefined,
        undefined,
        undefined,
        undefined,
        cpDir,
        policySvc
      );

      const handlers = service.registerHandlers();
      const getPol = handlers.find((h) => h.channel === Channels.Agent.GetWorkspacePolicyRequest)!;
      const setTrust = handlers.find((h) => h.channel === Channels.Agent.SetWorkspaceTrustRequest)!;
      const setPerm = handlers.find((h) => h.channel === Channels.Agent.SetToolPermissionRequest)!;
      const revoke = handlers.find((h) => h.channel === Channels.Agent.RevokeWorkspacePermissionsRequest)!;
      const listAudit = handlers.find((h) => h.channel === Channels.Agent.ListExecutionAuditRequest)!;
      const approveTool = handlers.find((h) => h.channel === Channels.Agent.ApproveToolRequest)!;

      // Verify no renderer edit/delete audit channel exists
      expect(handlers.some((h) => /delete.*audit|edit.*audit|clear.*audit/i.test(h.channel))).toBe(false);

      // Default trust is untrusted
      const initial = await getPol.handler({ workspaceId: wsDir }, { requestId: 'p-1' } as any);
      expect(initial.payload.trustState).toBe('untrusted');
      await expect(
        getPol.handler({ workspaceId: wsDir, sessionId: 'renderer-forged-session' }, { requestId: 'p-1a' } as any)
      ).rejects.toThrow(/live agent session/i);

      // Cannot grant allow_workspace while untrusted
      await expect(
        setPerm.handler(
          { workspaceId: wsDir, category: 'file_write', rule: 'allow_workspace' },
          { requestId: 'p-2' } as any
        )
      ).rejects.toThrow(/Trust the workspace first/i);

      // Trust workspace and grant file_write
      const trusted = await setTrust.handler(
        { workspaceId: wsDir, trustState: 'trusted' },
        { requestId: 'p-3' } as any
      );
      expect(trusted.payload.trustState).toBe('trusted');

      await expect(
        setPerm.handler(
          { workspaceId: wsDir, category: 'file_read', rule: 'allow_session', sessionId: 'renderer-forged-session' },
          { requestId: 'p-3a' } as any
        )
      ).rejects.toThrow(/live agent session/i);

      const granted = await setPerm.handler(
        { workspaceId: wsDir, category: 'file_write', rule: 'allow_workspace' },
        { requestId: 'p-4' } as any
      );
      expect(granted.payload.permissions.file_write).toBe('allow_workspace');
      const audit = await listAudit.handler({ workspaceId: wsDir }, { requestId: 'p-4a' } as any);
      expect(audit.payload.some((entry: any) => entry.toolName === 'workspace_trust_update')).toBe(true);
      expect(audit.payload.some((entry: any) => entry.toolName === 'permission_policy_update')).toBe(true);

      // Forged ApproveToolRequest with no matching pending approval must reject
      await expect(
        approveTool.handler(
          {
            agentId: 'nonexistent-agent',
            approvalId: 'forged-approval',
            toolCallId: 'forged-call',
            approved: true,
            scope: 'workspace',
          },
          { requestId: 'p-5' } as any
        )
      ).rejects.toThrow(/No matching active pending approval/i);

      // Restricted workspace blocks writeFile at AgentCapabilityBridgeImpl layer
      await setTrust.handler(
        { workspaceId: wsDir, trustState: 'restricted' },
        { requestId: 'p-6' } as any
      );
      await expect(
        (service as any).capabilityBridge.writeFile(
          { agentId: 'a-1', workspaceId: wsDir, signal: new AbortController().signal },
          'demo.txt',
          'blocked'
        )
      ).rejects.toThrow(/POLICY_DENIED/i);

      // Record an audit event and read it via ListExecutionAuditRequest
      policySvc.recordAuditEvent({
        workspaceId: wsDir,
        agentId: 'a-1',
        toolName: 'write_file',
        category: 'file_write',
        riskLevel: 'medium',
        resourceSummary: 'write_file(demo.txt)',
        workspaceTrust: 'restricted',
        decision: 'deny',
        approvalSource: 'trust_restriction',
        outcome: 'blocked_policy',
      });
      const auditRes = await listAudit.handler(
        { workspaceId: wsDir, decision: 'deny' },
        { requestId: 'p-7' } as any
      );
      expect(auditRes.payload).toHaveLength(1);
      expect(auditRes.payload[0].outcome).toBe('blocked_policy');

      // Revoke trust & grants
      const revoked = await revoke.handler(
        { workspaceId: wsDir, revokeTrust: true },
        { requestId: 'p-8' } as any
      );
      expect(revoked.payload.trustState).toBe('untrusted');
      expect(revoked.payload.permissions).toEqual({});
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('revalidates workspace, expires stale session grants, and resumes/dismisses recoverable tasks safely', async () => {
    vi.resetModules();
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ipc-recovery-test-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const cpDir = path.join(tmpRoot, 'checkpoints');
    const policyDir = path.join(tmpRoot, 'policy');
    const recDir = path.join(tmpRoot, 'recovery');
    fs.mkdirSync(wsDir, { recursive: true });

    try {
      const { AgentIpcService } = await import('../AgentIpcService');
      const { ExecutionPolicyService } = await import('../security/ExecutionPolicyService');
      const policySvc = new ExecutionPolicyService(policyDir);
      const service = new AgentIpcService(
        MOCK_WINDOW,
        MOCK_WORKSPACE,
        MOCK_EXECUTION,
        MOCK_INTELLIGENCE,
        undefined,
        undefined,
        undefined,
        undefined,
        cpDir,
        policySvc,
        recDir
      );

      // Trust workspace and grant a session-scoped permission on the old agent session to verify resume expires it
      policySvc.setWorkspaceTrust(wsDir, 'trusted');
      policySvc.setToolPermission(wsDir, 'file_write', 'allow_session', 'old-agent-1');
      expect(policySvc.getWorkspacePolicy(wsDir, 'old-agent-1').sessionGrants?.file_write).toBe(
        'allow_session'
      );

      // Seed a recoverable task in the store
      const store = (service as any).taskRecoveryStore;
      store.saveTask({
        taskId: 'old-agent-1',
        agentId: 'old-agent-1',
        workspaceId: wsDir,
        canonicalWorkspaceId: fs.realpathSync.native(wsDir),
        conversationId: 'conv-rec-1',
        objective: 'Build feature X and run tests',
        state: 'Failed',
        stopReason: 'iteration_limit',
        resumable: true,
        errorMessage: 'Iteration limit reached (10/10)',
        plan: {
          steps: [
            { id: '1', description: 'Read files', status: 'completed' },
            { id: '2', description: 'Write tests', status: 'pending' },
          ],
          currentStepIndex: 1,
        },
        completedToolCalls: [
          {
            toolCallId: 'tc-1',
            toolName: 'read_file',
            outcome: 'executed',
            resourceSummary: 'read_file(src/app.ts)',
            timestamp: Date.now(),
          },
        ],
        iterationCount: 10,
        maxIterations: 10,
        continuationCount: 0,
        maxContinuations: 3,
        providerType: 'anthropic',
        model: 'claude-3-5-sonnet',
        createdAt: Date.now() - 5000,
        updatedAt: Date.now(),
      });

      const handlers = service.registerHandlers();
      const listRec = handlers.find((h) => h.channel === Channels.Agent.ListRecoverableTasksRequest)!;
      const resumeRec = handlers.find((h) => h.channel === Channels.Agent.ResumeTaskRequest)!;
      const dismissRec = handlers.find((h) => h.channel === Channels.Agent.DismissRecoverableTaskRequest)!;

      // List returns the seeded recoverable task
      const listed = await listRec.handler({ workspaceId: wsDir }, { requestId: 'rec-1' } as any);
      expect(listed.payload).toHaveLength(1);
      expect(listed.payload[0].taskId).toBe('old-agent-1');

      // Resume expires stale session grants and launches a new session preserving objective & completed steps
      runtimeMock.startAgent.mockClear();
      const resumed = await resumeRec.handler(
        {
          taskId: 'old-agent-1',
          workspaceId: wsDir,
          accessToken: 'valid.user.jwt',
        },
        { requestId: 'rec-2' } as any
      );
      expect(resumed.payload.agentId).toBe('agent-abc');
      expect(policySvc.getWorkspacePolicy(wsDir, 'old-agent-1').sessionGrants?.file_write).toBeUndefined();
      expect(runtimeMock.startAgent).toHaveBeenCalledTimes(1);
      const passedPrompt = runtimeMock.startAgent.mock.calls[0][2] as string;
      expect(passedPrompt).toContain('Build feature X and run tests');
      expect(passedPrompt).toContain('Read files');
      expect(passedPrompt).toContain('Write tests');

      // Non-resumable task is rejected
      store.saveTask({
        taskId: 'done-agent-1',
        agentId: 'done-agent-1',
        workspaceId: wsDir,
        canonicalWorkspaceId: fs.realpathSync.native(wsDir),
        conversationId: 'conv-rec-2',
        objective: 'Already done',
        state: 'Completed',
        stopReason: 'completed',
        resumable: false,
        completedToolCalls: [],
        iterationCount: 2,
        maxIterations: 25,
        continuationCount: 0,
        maxContinuations: 3,
        providerType: 'anthropic',
        createdAt: Date.now() - 1000,
        updatedAt: Date.now(),
      });
      await expect(
        resumeRec.handler(
          { taskId: 'done-agent-1', workspaceId: wsDir, accessToken: 'valid.user.jwt' },
          { requestId: 'rec-3' } as any
        )
      ).rejects.toThrow(/not safely resumable/i);

      // Dismiss removes task from listing
      await dismissRec.handler({ taskId: 'old-agent-1' }, { requestId: 'rec-4' } as any);
      const afterDismiss = await listRec.handler({ workspaceId: wsDir }, { requestId: 'rec-5' } as any);
      expect(afterDismiss.payload.some((t: any) => t.taskId === 'old-agent-1')).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('derives parent/child audit correlation and enforces security revalidation on orchestration resume/retry', async () => {
    vi.resetModules();
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ipc-p5-test-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const cpDir = path.join(tmpRoot, 'checkpoints');
    const policyDir = path.join(tmpRoot, 'policy');
    const recDir = path.join(tmpRoot, 'recovery');
    fs.mkdirSync(wsDir, { recursive: true });

    try {
      const { AgentIpcService } = await import('../AgentIpcService');
      const { ExecutionPolicyService } = await import('../security/ExecutionPolicyService');
      const { ExecutionCheckpointStore } = await import('@ag/worker-ai');
      const policySvc = new ExecutionPolicyService(policyDir);
      const service = new AgentIpcService(
        MOCK_WINDOW,
        MOCK_WORKSPACE,
        MOCK_EXECUTION,
        MOCK_INTELLIGENCE,
        undefined,
        undefined,
        undefined,
        undefined,
        cpDir,
        policySvc,
        recDir
      );

      // Audit record for delegated child agentId derives parentTaskId & childTaskId
      const auditEntry = policySvc.recordAuditEvent({
        workspaceId: wsDir,
        agentId: 'parent-run-9::subtask-2::abc123',
        runId: 'parent-run-9',
        toolName: 'write_file',
        category: 'file_write',
        riskLevel: 'medium',
        resourceSummary: 'write_file(app.ts)',
        workspaceTrust: 'trusted',
        decision: 'allow',
        approvalSource: 'workspace_grant',
        outcome: 'executed',
      });
      expect(auditEntry.parentTaskId).toBe('parent-run-9');
      expect(auditEntry.childTaskId).toBe('subtask-2');

      // Seed a completed orchestration run & a non-retryable failed subtask in the orchestrator store
      const orchStore = new ExecutionCheckpointStore((service as any).getCheckpointDir());
      orchStore.saveRun({
        runId: 'orch-done-1',
        agentId: 'p-done',
        workspaceId: wsDir,
        objective: 'Already done',
        phase: 'completed',
        subtasks: [
          {
            id: 's1',
            title: 'Done',
            description: 'Done',
            role: 'researcher',
            dependsOn: [],
            status: 'completed',
            attempt: 1,
            maxAttempts: 2,
          },
        ],
        messages: [],
        limits: {
          maxConcurrency: 2,
          maxDepth: 3,
          maxSubtasks: 8,
          maxRetriesPerSubtask: 1,
          maxTokenBudget: 100000,
          subtaskTimeoutMs: 60000,
        },
        tokensUsed: 0,
        replanCount: 0,
        resumable: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const handlers = service.registerHandlers();
      const resumeOrch = handlers.find((h) => h.channel === Channels.Agent.ResumeOrchestrationRequest)!;
      const retrySub = handlers.find((h) => h.channel === Channels.Agent.RetryOrchestrationSubtaskRequest)!;

      // Completed orchestration cannot be resumed or retried
      await expect(
        resumeOrch.handler(
          { runId: 'orch-done-1', workspaceId: wsDir, accessToken: 'valid.user.jwt' } as any,
          { requestId: 'p5-1' } as any
        )
      ).rejects.toThrow(/already completed/i);

      await expect(
        retrySub.handler(
          { runId: 'orch-done-1', subtaskId: 's1', workspaceId: wsDir, accessToken: 'valid.user.jwt' } as any,
          { requestId: 'p5-2' } as any
        )
      ).rejects.toThrow(/already completed/i);

      // Clean up seeded file from userData checkpoint dir
      orchStore.deleteRun('orch-done-1');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
