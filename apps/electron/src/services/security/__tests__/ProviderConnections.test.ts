import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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
});
