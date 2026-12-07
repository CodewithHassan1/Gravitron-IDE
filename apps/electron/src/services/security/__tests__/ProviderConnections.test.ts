import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { ProviderAccountOAuthService } from '../ProviderAccountOAuthService';
import {
GOOGLE_AI_ENTITLEMENT_MATRIX,
resolveGoogleSubscriptionEntitlement,
} from '../ProviderSubscriptionMatrix';
import { SecureCredentialStore } from '../SecureCredentialStore';

describe('Provider Connections, Isolation & Real Endpoint Validation', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cred-conn-'));
    server = http.createServer((req, res) => {
      const url = req.url || '';
      if (url.startsWith('/v1beta/models')) {
        if (url.includes('valid-gemini')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [
                { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
              ],
            })
          );
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'API key not valid' } }));
        return;
      }

      if (url === '/models' && req.headers.authorization) {
        if (req.headers.authorization === 'Bearer valid-openai') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              data: [{ id: 'gpt-4o' }, { id: 'o3-mini' }, { id: 'text-embedding-3-small' }],
            })
          );
          return;
        }
        res.writeHead(429);
        res.end('Rate limit');
        return;
      }

      if (url === '/v1/models' && req.headers['x-api-key']) {
        if (req.headers['x-api-key'] === 'valid-anthropic') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'claude-3-7-sonnet-20250219' }] }));
          return;
        }
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates Gemini, OpenAI, and Anthropic connections, discovers models, and handles disconnect', async () => {
    const store = new SecureCredentialStore(path.join(tmpDir, 'creds.json'));

    const gem = await store.connectProvider({
      providerType: 'gemini',
      authMethod: 'api_key',
      apiKey: 'valid-gemini-key',
      baseURL: baseUrl,
    });
    expect(gem.status).toBe('connected');
    expect(gem.availableModels).toEqual(['gemini-2.5-flash']);

    const oai = await store.connectProvider({
      providerType: 'openai',
      authMethod: 'api_key',
      apiKey: 'valid-openai',
      baseURL: baseUrl,
    });
    expect(oai.status).toBe('connected');
    expect(oai.availableModels).toEqual(['gpt-4o', 'o3-mini']);

    const ant = await store.connectProvider({
      providerType: 'anthropic',
      authMethod: 'api_key',
      apiKey: 'valid-anthropic',
      baseURL: baseUrl,
    });
    expect(ant.status).toBe('connected');
    expect(ant.availableModels).toEqual(['claude-3-7-sonnet-20250219']);

    // Disconnect OpenAI and verify credentials & models are removed
    const afterDisconnect = store.disconnectProvider('openai');
    const oaiAfter = afterDisconnect.find((c) => c.providerType === 'openai')!;
    expect(oaiAfter.status).toBe('not_connected');
    expect(oaiAfter.availableModels).toEqual([]);
    expect(store.getApiKey('openai')).toBeUndefined();
  });

  it('classifies invalid credentials (401), auth expired (403), rate limit (429), and unsupported ChatGPT OAuth', async () => {
    const store = new SecureCredentialStore(path.join(tmpDir, 'creds-err.json'));

    const badGem = await store.connectProvider({
      providerType: 'gemini',
      authMethod: 'api_key',
      apiKey: 'bad-key',
      baseURL: baseUrl,
    });
    expect(badGem.status).toBe('invalid_credentials');

    const rateOai = await store.connectProvider({
      providerType: 'openai',
      authMethod: 'api_key',
      apiKey: 'rate-limited',
      baseURL: baseUrl,
    });
    expect(rateOai.status).toBe('usage_limit_reached');

    const forbiddenAnt = await store.connectProvider({
      providerType: 'anthropic',
      authMethod: 'api_key',
      apiKey: 'forbidden-key',
      baseURL: baseUrl,
    });
    expect(forbiddenAnt.status).toBe('auth_expired');

    const chatgpt = await store.connectProvider({
      providerType: 'openai',
      authMethod: 'chatgpt_oauth',
    });
    expect(chatgpt.status).toBe('unsupported_subscription_auth');
    expect(chatgpt.chatgptPlanEligibility).toBe('unavailable_pending_approval');
  });

  it('isolates credentials per Gravitron user when setActiveUserId switches accounts', async () => {
    const userDir = fs.mkdtempSync(path.join(tmpDir, 'isolated-'));
    // Temporarily test via custom baseDir-less constructor? Use two stores or check setActiveUserId on default path if mocked,
    // or verify setProviderConfig + setActiveUserId clears in-memory state across user switch.
    const store = new SecureCredentialStore(path.join(userDir, 'creds.json'));
    store.setActiveUserId('user-alpha');
    store.setProviderConfig({ providerType: 'openai', apiKey: 'sk-alpha-12345678' });
    expect(store.getApiKey('openai')).toBe('sk-alpha-12345678');

    store.setActiveUserId('user-beta');
    expect(store.getApiKey('openai')).toBeUndefined();
  });

  it('recognizes Jio partner Google AI Pro parity, expiry, and Workspace Code Assist matrix cleanly', () => {
    expect(GOOGLE_AI_ENTITLEMENT_MATRIX.length).toBeGreaterThanOrEqual(6);

    const activeJio = resolveGoogleSubscriptionEntitlement({
      rawPlan: 'jio_google_ai_pro',
      origin: 'partner_jio',
      active: true,
      expiresAt: '2099-01-01T00:00:00Z',
    });
    expect(activeJio.tierId).toBe('google_ai_pro');
    expect(activeJio.tierDisplayName).toBe('Google AI Pro');
    expect(activeJio.origin).toBe('partner_jio');
    expect(activeJio.originLabel).toBe('Jio Partner Bundle');
    expect(activeJio.active).toBe(true);
    expect(activeJio.thirdPartyExecutionPermitted).toBe(false);
    expect(activeJio.executionRoute).toBe('consumer_subscription');

    const expiredJio = resolveGoogleSubscriptionEntitlement({
      rawPlan: 'google_ai_pro',
      origin: 'partner_jio',
      expiresAt: '2020-01-01T00:00:00Z',
    });
    expect(expiredJio.tierDisplayName).toBe('Google AI Pro');
    expect(expiredJio.active).toBe(false);

    const workspaceCodeAssist = resolveGoogleSubscriptionEntitlement({
      rawPlan: 'gemini_code_assist',
      origin: 'workspace_org',
      active: true,
      hasProjectLicense: true,
    });
    expect(workspaceCodeAssist.thirdPartyExecutionPermitted).toBe(true);
    expect(workspaceCodeAssist.executionRoute).toBe('official_third_party_subscription');

    const proTrial = resolveGoogleSubscriptionEntitlement({
      rawPlan: 'google_ai_pro_trial',
      origin: 'direct',
      active: true,
    });
    expect(proTrial.tierId).toBe('google_ai_pro_trial');
    expect(proTrial.tierDisplayName).toBe('Google AI Pro (Trial)');
    expect(proTrial.thirdPartyExecutionPermitted).toBe(false);
  });

  it('executes full PKCE loopback Sign in with ChatGPT OAuth, refreshes tokens, and blocks silent API fallback on 429', async () => {
    const crypto = await import('crypto');
    let lastCodeChallenge = '';
    let refreshCount = 0;

    let oidcBaseUrl = '';
    const oidcServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', oidcBaseUrl);
      if (reqUrl.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            authorization_endpoint: `${oidcBaseUrl}/oauth/authorize`,
            token_endpoint: `${oidcBaseUrl}/oauth/token`,
            userinfo_endpoint: `${oidcBaseUrl}/oauth/userinfo`,
          })
        );
        return;
      }

      if (reqUrl.pathname === '/oauth/token') {
        try {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const bodyParams = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          const grantType = bodyParams.get('grant_type');
          const clientId = bodyParams.get('client_id');
          const resource = bodyParams.get('resource');

          if (grantType === 'authorization_code') {
            const verifier = bodyParams.get('code_verifier') || '';
            const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
            expect(computed).toBe(lastCodeChallenge);
            const code = bodyParams.get('code') || '';

            if (clientId === 'google-test-client') {
              const fakeIdClaims = Buffer.from(
                JSON.stringify({ email: 'jio.user@gmail.com' })
              ).toString('base64url');
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  access_token: `google-oauth-${code}`,
                  refresh_token: 'google-refresh-1',
                  expires_in: 3600,
                  id_token: `hdr.${fakeIdClaims}.sig`,
                })
              );
              return;
            }

            expect(resource).toBe('https://api.openai.com/v1');
            const planFromCode = code === 'free-code' ? 'free' : 'plus';
            const fakeIdClaims = Buffer.from(
              JSON.stringify({
                email: 'subscriber@example.com',
                'https://api.openai.com/auth': { chatgpt_plan_type: planFromCode },
              })
            ).toString('base64url');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'valid-openai',
                refresh_token: 'chatgpt-refresh-1',
                expires_in: 3600,
                id_token: `hdr.${fakeIdClaims}.sig`,
              })
            );
            return;
          }

          if (grantType === 'refresh_token') {
            expect(resource).toBe('https://api.openai.com/v1');
            refreshCount += 1;
            expect(bodyParams.get('refresh_token')).toBe('chatgpt-refresh-1');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'valid-openai-refreshed',
                refresh_token: 'chatgpt-refresh-2',
                expires_in: 3600,
              })
            );
            return;
          }
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message || 'mock error' }));
          return;
        }
      }

      if (reqUrl.pathname === '/oauth/userinfo') {
        const auth = req.headers.authorization || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (auth.includes('google-jio')) {
          res.end(
            JSON.stringify({
              email: 'jio.user@gmail.com',
              plan_type: 'google_ai_pro',
              subscription_origin: 'partner_jio',
            })
          );
          return;
        }
        if (auth.includes('google-ca')) {
          res.end(
            JSON.stringify({
              email: 'dev@workspace.example.com',
              hd: 'workspace.example.com',
              plan_type: 'gemini_code_assist',
              subscription_origin: 'workspace_org',
            })
          );
          return;
        }
        res.end(JSON.stringify({ email: 'subscriber@example.com' }));
        return;
      }

      if (reqUrl.pathname === '/v1beta/models') {
        const auth = req.headers.authorization || '';
        const projectHeader = req.headers['x-goog-user-project'];
        if (projectHeader === 'licensed-org-proj' && auth.startsWith('Bearer ')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [
                {
                  name: 'models/gemini-2.5-pro',
                  displayName: 'Gemini 2.5 Pro',
                  description: 'Official OAuth Gemini model',
                  inputTokenLimit: 1048576,
                  outputTokenLimit: 65536,
                  supportedGenerationMethods: ['generateContent', 'countTokens'],
                },
                {
                  name: 'models/text-embedding-004',
                  displayName: 'Text Embedding 004',
                  supportedGenerationMethods: ['embedContent'],
                },
              ],
            })
          );
          return;
        }
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Generative Language API not enabled' } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => oidcServer.listen(0, '127.0.0.1', resolve));
    const oidcAddr = oidcServer.address() as any;
    oidcBaseUrl = `http://127.0.0.1:${oidcAddr.port}`;

    try {
      const oauthDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-oauth-'));
      const storePath = path.join(oauthDir, 'creds.json');
      const store = new SecureCredentialStore(storePath);

      // Seed an API key first to verify ChatGPT OAuth quota exhaustion NEVER falls back to API billing
      await store.connectProvider({
        providerType: 'openai',
        authMethod: 'api_key',
        apiKey: 'valid-openai',
        baseURL: baseUrl,
      });

      const oauthService = new ProviderAccountOAuthService(store);
      const chatgptPlusConn = await oauthService.connectOpenAIChatGPT({
        providerType: 'openai',
        clientId: 'oaiapp_test_client',
        discoveryUrl: `${oidcBaseUrl}/.well-known/openid-configuration`,
        apiBaseUrl: baseUrl,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          expect(authUrl.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct');
          expect(authUrl.searchParams.get('resource')).toBe('https://api.openai.com/v1');
          lastCodeChallenge = authUrl.searchParams.get('code_challenge') || '';
          const redirectUri = authUrl.searchParams.get('redirect_uri')!;
          const state = authUrl.searchParams.get('state')!;
          await fetch(`${redirectUri}?code=plus-code&state=${encodeURIComponent(state)}`);
        },
      });

      expect(chatgptPlusConn.status).toBe('connected');
      expect(chatgptPlusConn.authMethod).toBe('chatgpt_oauth');
      expect(chatgptPlusConn.accessLayer).toBe('official_third_party_subscription');
      expect(chatgptPlusConn.subscription?.tierDisplayName).toBe('ChatGPT Plus');
      expect(chatgptPlusConn.availableModels).toEqual(['gpt-4o', 'o3-mini']);

      // Reload from disk and verify encrypted OAuth token persists and executes as subscription
      const reloadedStore = new SecureCredentialStore(storePath);
      const execCred = reloadedStore.getExecutionCredential('openai');
      expect(execCred.kind).toBe('oauth_bearer');
      if (execCred.kind === 'oauth_bearer') {
        expect(execCred.token).toBe('valid-openai');
        expect(execCred.accessLayer).toBe('official_third_party_subscription');
      }

      // Refresh token works cleanly
      const reloadedOAuthService = new ProviderAccountOAuthService(reloadedStore);
      const refreshed = await reloadedOAuthService.refreshOpenAIChatGPTToken('chatgpt-refresh-1', {
        clientId: 'oaiapp_test_client',
        discoveryUrl: `${oidcBaseUrl}/.well-known/openid-configuration`,
      });
      expect(refreshCount).toBe(1);
      expect(refreshed.accessToken).toBe('valid-openai-refreshed');

      // Simulate weekly cap hit (429): must block execution WITHOUT silently returning stored API key!
      reloadedStore.markProviderRuntimeStatus('openai', 'usage_limit_reached', 'Weekly cap hit');
      const blocked = reloadedStore.getExecutionCredential('openai');
      expect(blocked.kind).toBe('blocked');
      if (blocked.kind === 'blocked') {
        expect(blocked.status).toBe('usage_limit_reached');
      }

      // Google AI consumer Jio Pro via OAuth recognizes Google AI Pro + Jio origin from userinfo, and blocks direct execution
      const jioConn = await oauthService.connectGoogleAI({
        providerType: 'gemini',
        clientId: 'google-test-client',
        discoveryUrl: `${oidcBaseUrl}/.well-known/openid-configuration`,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          lastCodeChallenge = authUrl.searchParams.get('code_challenge') || '';
          const redirectUri = authUrl.searchParams.get('redirect_uri')!;
          const state = authUrl.searchParams.get('state')!;
          await fetch(`${redirectUri}?code=google-jio&state=${encodeURIComponent(state)}`);
        },
      });
      expect(jioConn.status).toBe('unsupported_subscription_auth');
      expect(jioConn.accountIdentity).toBe('jio.user@gmail.com');
      expect(jioConn.subscription?.tierDisplayName).toBe('Google AI Pro');
      expect(jioConn.subscription?.origin).toBe('partner_jio');
      expect(jioConn.availableModels).toEqual([]);
      expect(store.getExecutionCredential('gemini').kind).toBe('blocked');

      // Google Cloud Project OAuth verifies official /v1beta/models + x-goog-user-project -> connected (oauth_bearer)
      const oauthProjectConn = await oauthService.connectGoogleAI({
        providerType: 'gemini',
        authMethod: 'google_cloud_adc',
        projectId: 'licensed-org-proj',
        clientId: 'google-test-client',
        discoveryUrl: `${oidcBaseUrl}/.well-known/openid-configuration`,
        apiBaseUrl: oidcBaseUrl,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          lastCodeChallenge = authUrl.searchParams.get('code_challenge') || '';
          const redirectUri = authUrl.searchParams.get('redirect_uri')!;
          const state = authUrl.searchParams.get('state')!;
          await fetch(`${redirectUri}?code=google-ca&state=${encodeURIComponent(state)}`);
        },
      });
      expect(oauthProjectConn.status).toBe('connected');
      expect(oauthProjectConn.authMethod).toBe('google_cloud_adc');
      expect(oauthProjectConn.accessLayer).toBe('official_third_party_subscription');
      expect(oauthProjectConn.availableModels).toEqual(['gemini-2.5-pro']);
      expect(oauthProjectConn.discoveredModelsMeta).toHaveLength(2);
      expect(oauthProjectConn.discoveredModelsMeta?.find((m) => m.id === 'text-embedding-004')?.available).toBe(false);
      const oauthCred = store.getExecutionCredential('gemini');
      expect(oauthCred.kind).toBe('oauth_bearer');
      if (oauthCred.kind === 'oauth_bearer') {
        expect(oauthCred.executionAuthMode).toBe('oauth_bearer');
        expect(oauthCred.projectId).toBe('licensed-org-proj');
      }

      // Anthropic Linked Billing excludes consumer Pro/Max/Ultra cleanly
      const antConn = await oauthService.connectAnthropic({ providerType: 'anthropic' });
      expect(antConn.status).toBe('unsupported_subscription_auth');
      expect(antConn.subscription?.thirdPartyExecutionPermitted).toBe(false);

      fs.rmSync(oauthDir, { recursive: true, force: true });
    } finally {
      oidcServer.close();
    }
  });

  it('handles official Gateway OAuth broker without v1internal calls, separates unverified consumer accounts from OAuth project access, and refreshes tokens', async () => {
    const crypto = await import('crypto');
    let lastState = '';
    let gatewayRefreshCount = 0;
    const hitPaths: string[] = [];

    let brokerBaseUrl = '';
    const brokerServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', brokerBaseUrl);
      hitPaths.push(reqUrl.pathname);

      if (reqUrl.pathname === '/api/v1/auth/google/ai/config') {
        expect(req.headers.authorization).toBe('Bearer gravitron-jwt-1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            configured: true,
            clientId: 'server-google-client',
            scopes: [
              'openid',
              'email',
              'profile',
              'https://www.googleapis.com/auth/cloud-platform',
              'https://www.googleapis.com/auth/generative-language.retriever',
            ],
            usesServerBroker: true,
          })
        );
        return;
      }

      if (reqUrl.pathname === '/api/v1/auth/google/ai/start') {
        expect(req.headers.authorization).toBe('Bearer gravitron-jwt-1');
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        lastState = crypto.randomBytes(12).toString('hex');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            state: lastState,
            redirectUri: body.desktopCallbackUrl,
            authUrl: `${brokerBaseUrl}/mock-google-consent?redirect_uri=${encodeURIComponent(
              body.desktopCallbackUrl
            )}&state=${encodeURIComponent(lastState)}`,
          })
        );
        return;
      }

      if (reqUrl.pathname === '/api/v1/auth/google/ai/exchange') {
        expect(req.headers.authorization).toBe('Bearer gravitron-jwt-1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            accessToken: 'google-broker-access-1',
            refreshToken: 'google-broker-refresh-1',
            expiresIn: 3600,
            email: 'consumer@gmail.com',
          })
        );
        return;
      }

      if (reqUrl.pathname === '/api/v1/auth/google/ai/refresh') {
        expect(req.headers.authorization).toBe('Bearer gravitron-jwt-1');
        gatewayRefreshCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            accessToken: 'google-broker-access-2',
            refreshToken: 'google-broker-refresh-1',
            expiresIn: 3600,
          })
        );
        return;
      }

      if (reqUrl.pathname === '/v1beta/models') {
        expect(req.headers.authorization).toBe('Bearer google-broker-access-1');
        if (req.headers['x-goog-user-project'] === 'gcp-gemini-proj-1') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [
                {
                  name: 'models/gemini-2.5-pro',
                  displayName: 'Gemini 2.5 Pro',
                  inputTokenLimit: 1048576,
                  outputTokenLimit: 65536,
                  supportedGenerationMethods: ['generateContent'],
                },
                {
                  name: 'models/gemini-2.5-flash',
                  displayName: 'Gemini 2.5 Flash',
                  inputTokenLimit: 1048576,
                  outputTokenLimit: 65536,
                  supportedGenerationMethods: ['generateContent'],
                },
                {
                  name: 'models/gemini-3.5-flash-lite',
                  displayName: 'Gemini 3.5 Flash Lite',
                  inputTokenLimit: 1048576,
                  outputTokenLimit: 65536,
                  supportedGenerationMethods: ['generateContent'],
                },
                {
                  name: 'models/lyria-3.5',
                  displayName: 'Lyria 3.5',
                  description: 'Music Generation model',
                  supportedGenerationMethods: ['generateContent'],
                },
              ],
            })
          );
          return;
        }
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'No GCP Gemini API project quota attached' } }));
        return;
      }

      if (reqUrl.pathname === '/v1beta1/projects/gcp-gemini-proj-1/services/generativelanguage.googleapis.com/consumerQuotaMetrics') {
        expect(req.headers.authorization).toBe('Bearer google-broker-access-1');
        const pageToken = reqUrl.searchParams.get('pageToken');
        if (!pageToken) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              metrics: [
                {
                  metric: 'generativelanguage.googleapis.com/bidi_generate_content_paid_tier_3_sessions',
                  displayName: 'Bidi generate content sessions',
                  unit: '1/10min/{project}',
                  consumerQuotaLimits: [
                    { unit: '1/10min/{project}', quotaBuckets: [{ effectiveLimit: '1000' }] },
                  ],
                },
                {
                  metric: 'generativelanguage.googleapis.com/create_decision_free_tier_requests',
                  displayName: 'Create decision requests',
                  unit: '1/min/{project}',
                  consumerQuotaLimits: [
                    { unit: '1/min/{project}', quotaBuckets: [{ effectiveLimit: '15' }] },
                  ],
                },
              ],
              nextPageToken: 'page-2',
            })
          );
          return;
        }
        if (pageToken === 'page-2') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              metrics: [
                {
                  metric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
                  displayName: 'Generate content requests per model (free tier)',
                  unit: '1/min/{project}',
                  consumerQuotaLimits: [
                    {
                      name: 'projects/gcp-gemini-proj-1/services/generativelanguage.googleapis.com/consumerQuotaMetrics/requests/limits/%2Fmin%2Fproject',
                      unit: '1/min/{project}',
                      quotaBuckets: [{ effectiveLimit: '60', defaultLimit: '60' }],
                    },
                  ],
                },
              ],
              nextPageToken: 'page-3',
            })
          );
          return;
        }
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Transient page-3 failure' } }));
        return;
      }

      if (reqUrl.pathname === '/v3/projects/gcp-gemini-proj-1/timeSeries') {
        expect(req.headers.authorization).toBe('Bearer google-broker-access-1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            timeSeries: [
              {
                metric: {
                  labels: {
                    quota_metric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
                  },
                },
                points: [{ value: { int64Value: '12' } }],
              },
            ],
          })
        );
        return;
      }

      if (reqUrl.pathname === '/v1beta/models/gemini-2.5-flash:generateContent') {
        expect(req.headers.authorization).toBe('Bearer google-broker-access-1');
        expect(req.headers['x-goog-user-project']).toBe('gcp-gemini-proj-1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'pong' }] } }],
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => brokerServer.listen(0, '127.0.0.1', resolve));
    const brokerAddr = brokerServer.address() as any;
    brokerBaseUrl = `http://127.0.0.1:${brokerAddr.port}`;

    const tmpBrokerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-broker-oauth-'));
    try {
      const store = new SecureCredentialStore(path.join(tmpBrokerDir, 'creds.json'));
      // Store an API key separately to confirm unverified Google OAuth never silently falls back to API billing
      store.setProviderConfig({
        providerType: 'gemini',
        apiKey: 'AIzaTestIsolatedApiKey123456',
        model: 'gemini-2.5-flash',
        baseURL: brokerBaseUrl,
      });
      const oauthService = new ProviderAccountOAuthService(store);

      // 1) Consumer Gmail without authorized GCP project is reported honestly as unverified and blocked for third-party inference
      const unverifiedConn = await oauthService.connectGoogleAI({
        providerType: 'gemini',
        gatewayUrl: brokerBaseUrl,
        gatewayAccessToken: 'gravitron-jwt-1',
        apiBaseUrl: brokerBaseUrl,
        modelsBaseUrl: brokerBaseUrl,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          const redirectUri = authUrl.searchParams.get('redirect_uri')!;
          const state = authUrl.searchParams.get('state')!;
          await fetch(`${redirectUri}?code=broker-code-unverified&state=${encodeURIComponent(state)}`);
        },
      });

      expect(hitPaths.some((p) => p.includes('v1internal'))).toBe(false);
      expect(unverifiedConn.status).toBe('unsupported_subscription_auth');
      expect(unverifiedConn.accountIdentity).toBe('consumer@gmail.com');
      expect(unverifiedConn.subscription?.tierId).toBe('google_ai_unknown');
      expect(unverifiedConn.subscription?.thirdPartyExecutionPermitted).toBe(false);
      expect(store.getExecutionCredential('gemini').kind).toBe('blocked');

      // 2) With authorized GCP project enabled, OAuth discovers live models and passes testProviderConnection without an API key
      const connected = await oauthService.connectGoogleAI({
        providerType: 'gemini',
        authMethod: 'google_cloud_adc',
        projectId: 'gcp-gemini-proj-1',
        gatewayUrl: brokerBaseUrl,
        gatewayAccessToken: 'gravitron-jwt-1',
        apiBaseUrl: brokerBaseUrl,
        modelsBaseUrl: brokerBaseUrl,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          const redirectUri = authUrl.searchParams.get('redirect_uri')!;
          const state = authUrl.searchParams.get('state')!;
          await fetch(`${redirectUri}?code=broker-code-proj&state=${encodeURIComponent(state)}`);
        },
      });

      expect(hitPaths.some((p) => p.includes('v1internal'))).toBe(false);
      expect(connected.status).toBe('connected');
      expect(connected.authMethod).toBe('google_cloud_adc');
      expect(connected.accessLayer).toBe('official_third_party_subscription');
      expect(connected.accountIdentity).toBe('consumer@gmail.com');
      expect(connected.projectId).toBe('gcp-gemini-proj-1');
      expect(connected.subscription?.tierId).toBe('gemini_oauth_project');
      expect(connected.subscription?.thirdPartyExecutionPermitted).toBe(true);
      expect(connected.availableModels).toEqual([
        'gemini-3.5-flash-lite',
        'gemini-2.5-flash',
        'gemini-2.5-pro',
      ]);
      expect(connected.discoveredModelsMeta?.find((m) => m.id === 'lyria-3.5')?.available).toBe(false);
      expect(connected.verificationState?.accountAuthenticated).toBe(true);
      expect(connected.verificationState?.gcpProjectVerified).toBe(true);
      expect(connected.verificationState?.modelAccessStatus).toBe('verified');
      expect(connected.verificationState?.quotaStatus).toBe('retrieved');
      expect(connected.usage?.syncStatus).toBe('retrieved');
      expect(connected.usage?.remainingRequests).toBe(48);
      expect(connected.usage?.quotaGroups).toHaveLength(1);
      expect(connected.usage?.quotaGroups?.[0]).toMatchObject({
        metric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
        limit: 60,
        used: 12,
        remaining: 48,
        remainingPercent: 80,
        modelIds: undefined,
      });
      expect(connected.usage?.fiveHourWindowStatus).toContain('Not exposed');

      // Validate strict model execution gate: restricted/unlisted/media models must be rejected
      expect(store.validateModelExecution('gemini', 'gemini-3.5-flash-lite').allowed).toBe(true);
      expect(store.validateModelExecution('gemini', 'lyria-3.5').allowed).toBe(false);
      expect(store.validateModelExecution('gemini', 'gemini-4-hydrogen').allowed).toBe(false);

      const cred = store.getExecutionCredential('gemini');
      expect(cred.kind).toBe('oauth_bearer');
      if (cred.kind === 'oauth_bearer') {
        expect(cred.token).toBe('google-broker-access-1');
        expect(cred.executionAuthMode).toBe('oauth_bearer');
        expect(cred.projectId).toBe('gcp-gemini-proj-1');
      }

      const pingResult = await store.testProviderConnection({
        providerType: 'gemini',
        model: 'gemini-2.5-flash',
        baseURL: `${brokerBaseUrl}/v1beta`,
      });
      expect(pingResult.success).toBe(true);

      const refreshed = await oauthService.refreshGoogleOAuthToken('google-broker-refresh-1', {
        gatewayUrl: brokerBaseUrl,
        gatewayAccessToken: 'gravitron-jwt-1',
      });
      expect(gatewayRefreshCount).toBe(1);
      expect(refreshed.accessToken).toBe('google-broker-access-2');

      // Runtime 429 quota exhaustion marks model exhausted WITHOUT clearing quotaGroups/modelsMeta or falling back to API billing
      const futureReset = new Date(Date.now() + 60_000).toISOString();
      const afterExhaust = store.markModelQuotaExhausted('gemini', 'gemini-2.5-pro', {
        reason: 'RESOURCE_EXHAUSTED on gemini-2.5-pro',
        resetAt: futureReset,
        metric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
        markProviderLimit: true,
      });
      expect(afterExhaust.status).toBe('usage_limit_reached');
      expect(afterExhaust.discoveredModelsMeta?.find((m) => m.id === 'gemini-2.5-pro')?.quotaExhausted).toBe(true);
      expect(afterExhaust.usage?.quotaGroups?.[0].exhausted).toBe(true);
      expect(store.validateModelExecution('gemini', 'gemini-2.5-pro').allowed).toBe(false);
      expect(store.getExecutionCredential('gemini').kind).toBe('blocked');

      // Account switch isolates credentials cleanly across signed-in users
      store.setActiveUserId('second-user-id');
      expect(store.getProviderConnections().every((c) => c.status === 'not_connected')).toBe(true);
      store.setActiveUserId(null);
      expect(store.getProviderConnections().find((c) => c.providerType === 'gemini')?.status).toBe('usage_limit_reached');

      // Disconnect clears all stored OAuth + API credentials cleanly
      store.disconnectProvider('gemini');
      const afterDisconnect = store.getExecutionCredential('gemini');
      expect(afterDisconnect.kind).toBe('blocked');
      if (afterDisconnect.kind === 'blocked') {
        expect(afterDisconnect.status).toBe('not_connected');
      }
    } finally {
      brokerServer.close();
      fs.rmSync(tmpBrokerDir, { recursive: true, force: true });
    }
  });
});
