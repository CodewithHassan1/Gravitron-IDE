import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterAll,beforeAll,beforeEach,describe,expect,it } from 'vitest';
import { ProviderAccountOAuthService } from '../ProviderAccountOAuthService';
import { SecureCredentialStore } from '../SecureCredentialStore';

describe('Google OAuth PKCE redirect URI (Desktop app)', () => {
  let tmpDir: string;
  let store: SecureCredentialStore;
  let oauthService: ProviderAccountOAuthService;
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-oauth-redirect-'));
    store = new SecureCredentialStore(path.join(tmpDir, 'creds.json'));
    oauthService = new ProviderAccountOAuthService(store);

    // Mock Google OIDC discovery + authorize + token endpoints
    server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', baseUrl);
      if (reqUrl.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            authorization_endpoint: `${baseUrl}/oauth/authorize`,
            token_endpoint: `${baseUrl}/oauth/token`,
            userinfo_endpoint: `${baseUrl}/oauth/userinfo`,
          })
        );
        return;
      }
      if (reqUrl.pathname === '/oauth/authorize') {
        const state = reqUrl.searchParams.get('state') || '';
        res.writeHead(302, { Location: `${baseUrl}/oauth/callback?code=auth-code-123&state=${state}` });
        res.end();
        return;
      }
      if (reqUrl.pathname === '/oauth/token') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const grantType = body.get('grant_type');
        const redirectUri = body.get('redirect_uri');
        const clientId = body.get('client_id');

        if (grantType !== 'authorization_code') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
          return;
        }
        if (!redirectUri || !redirectUri.startsWith('http://localhost:')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_redirect_uri', error_description: 'redirect_uri must be http://localhost:<port>' }));
          return;
        }
        if (redirectUri.includes('/callback')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_redirect_uri', error_description: 'redirect_uri must not contain /callback path' }));
          return;
        }
        if (clientId !== 'test-google-client-id') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_client' }));
          return;
        }

        const fakeIdClaims = Buffer.from(
          JSON.stringify({ email: 'test.user@gmail.com' })
        ).toString('base64url');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `access-${body.get('code')}`,
            refresh_token: 'refresh-1',
            expires_in: 3600,
            id_token: `hdr.${fakeIdClaims}.sig`,
          })
        );
        return;
      }
      if (reqUrl.pathname === '/oauth/callback') {
        // The loopback server handles this, not the mock server
        res.writeHead(200);
        res.end('callback endpoint');
        return;
      }
      if (reqUrl.pathname === '/v1beta/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
            ],
          })
        );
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

  beforeEach(() => {
    store = new SecureCredentialStore(path.join(tmpDir, `creds-${Date.now()}.json`));
    oauthService = new ProviderAccountOAuthService(store);
  });

  it('uses http://localhost:<port> redirect URI (not 127.0.0.1 or /callback path) in direct PKCE', async () => {
    let capturedRedirectUri = '';
    const connected = await oauthService.connectGoogleAI({
      providerType: 'gemini',
      clientId: 'test-google-client-id',
      discoveryUrl: `${baseUrl}/.well-known/openid-configuration`,
      apiBaseUrl: baseUrl,
      modelsBaseUrl: baseUrl,
      openExternal: async (authUrlStr) => {
        const authUrl = new URL(authUrlStr);
        capturedRedirectUri = authUrl.searchParams.get('redirect_uri') || '';
        // Simulate Google redirecting back to the loopback callback
        const cbUrl = new URL(`${capturedRedirectUri}?code=auth-code-123&state=${authUrl.searchParams.get('state')}`);
        await fetch(cbUrl.toString());
      },
    });

    expect(connected.status).toBe('connected');
    expect(capturedRedirectUri.startsWith('http://localhost:')).toBe(true);
    expect(capturedRedirectUri).not.toContain('127.0.0.1');
    expect(capturedRedirectUri).not.toContain('/callback');
    expect(connected.authMethod).toBe('google_ai_oauth');
    expect(connected.accountIdentity).toBe('test.user@gmail.com');
  });

  it('rejects invalid OAuth state parameter', async () => {
    const connected = await oauthService.connectGoogleAI({
      providerType: 'gemini',
      clientId: 'test-google-client-id',
      discoveryUrl: `${baseUrl}/.well-known/openid-configuration`,
      apiBaseUrl: baseUrl,
      modelsBaseUrl: baseUrl,
      openExternal: async (authUrlStr) => {
        const authUrl = new URL(authUrlStr);
        const redirectUri = authUrl.searchParams.get('redirect_uri') || '';
        const cbUrl = new URL(`${redirectUri}?code=auth-code-wrong&state=wrong-state`);
        await fetch(cbUrl.toString());
      },
    });

    expect(connected.status).toBe('requires_attention');
    expect(connected.error).toContain('state');
  });

  it('handles OAuth cancellation (access_denied)', async () => {
    const connected = await oauthService.connectGoogleAI({
      providerType: 'gemini',
      clientId: 'test-google-client-id',
      discoveryUrl: `${baseUrl}/.well-known/openid-configuration`,
      apiBaseUrl: baseUrl,
      modelsBaseUrl: baseUrl,
      openExternal: async (authUrlStr) => {
        const authUrl = new URL(authUrlStr);
        const redirectUri = authUrl.searchParams.get('redirect_uri') || '';
        const cbUrl = new URL(`${redirectUri}?error=access_denied`);
        await fetch(cbUrl.toString());
      },
    });

    expect(connected.status).toBe('requires_attention');
    expect(connected.error).toContain('cancelled');
  });

  it('PKCE generates cryptographically random code_verifier and state', async () => {
    // Access private method via bracket notation for test-only inspection
    const { codeVerifier, codeChallenge, state } = (oauthService as any).createPkcePair();

    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(codeChallenge.length).toBeGreaterThanOrEqual(43);
    expect(state.length).toBeGreaterThanOrEqual(16);
    expect(codeVerifier).not.toBe(codeChallenge);
    expect(codeVerifier).not.toBe(state);
    expect(codeChallenge).not.toBe(state);

    // Verify code_challenge = base64url(sha256(code_verifier))
    const expectedChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    expect(codeChallenge).toBe(expectedChallenge);

    // Two calls produce different values
    const { codeVerifier: v2, state: s2 } = (oauthService as any).createPkcePair();
    expect(codeVerifier).not.toBe(v2);
    expect(state).not.toBe(s2);
  });

  it('does not silently fall back to GEMINI_API_KEY when OAuth fails', async () => {
    const connected = await oauthService.connectGoogleAI({
      providerType: 'gemini',
      clientId: 'wrong-client-id',
      discoveryUrl: `${baseUrl}/.well-known/openid-configuration`,
      apiBaseUrl: baseUrl,
      modelsBaseUrl: baseUrl,
      openExternal: async (authUrlStr) => {
        const authUrl = new URL(authUrlStr);
        const redirectUri = authUrl.searchParams.get('redirect_uri') || '';
        const cbUrl = new URL(`${redirectUri}?code=auth-code&state=${authUrl.searchParams.get('state')}`);
        await fetch(cbUrl.toString());
      },
    });

    expect(connected.status).not.toBe('connected');
    const cred = store.getExecutionCredential('gemini');
    expect(cred.kind).toBe('blocked');
  });

  it('prefers Gateway broker even when GOOGLE_AI_OAUTH_CLIENT_ID is set, connects second account, preserves first on failure/cancel, and restores both on restart', async () => {
    const prevEnvClientId = process.env.GOOGLE_AI_OAUTH_CLIENT_ID;
    process.env.GOOGLE_AI_OAUTH_CLIENT_ID = 'shared-web-client-id-from-env';
    let gwServer: http.Server | null = null;

    try {
      let nextAccountEmail = 'first.user@gmail.com';
      let nextAuthToken = 'gw-goog-token-1';
      let failExchange = false;
      const recordedRedirects: Array<{ stage: string; redirectUri: string }> = [];

      gwServer = http.createServer(async (req, res) => {
        const gwAddr = gwServer!.address() as any;
        const gwOrigin = `http://127.0.0.1:${gwAddr.port}`;
        const url = new URL(req.url || '/', gwOrigin);

        if (req.method === 'GET' && url.pathname === '/api/v1/auth/google/ai/config') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ configured: true, clientId: 'shared-web-client-id-from-env' }));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/v1/auth/google/ai/start') {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const registeredRedirect = `${gwOrigin}/login`;
          recordedRedirects.push({ stage: 'start', redirectUri: registeredRedirect });
          const googleAuthUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
          googleAuthUrl.searchParams.set('client_id', 'shared-web-client-id-from-env');
          googleAuthUrl.searchParams.set('redirect_uri', registeredRedirect);
          googleAuthUrl.searchParams.set('prompt', 'consent select_account');
          googleAuthUrl.searchParams.set('state', 'gw-state-1');
          googleAuthUrl.searchParams.set('desktopCallbackUrl', body.desktopCallbackUrl);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              authUrl: googleAuthUrl.toString(),
              state: 'gw-state-1',
              redirectUri: registeredRedirect,
            })
          );
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/v1/auth/google/ai/exchange') {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          recordedRedirects.push({ stage: 'exchange', redirectUri: body.redirectUri });
          if (failExchange) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'simulated redirect_uri_mismatch' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              accessToken: nextAuthToken,
              refreshToken: `refresh-${nextAuthToken}`,
              expiresIn: 3600,
              email: nextAccountEmail,
            })
          );
          return;
        }
        if (url.pathname === '/v1beta/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [
                {
                  name: 'models/gemini-3.5-flash-lite',
                  supportedGenerationMethods: ['generateContent'],
                },
              ],
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => gwServer!.listen(0, '127.0.0.1', resolve));
      const gwPort = (gwServer.address() as any).port;
      const gwUrl = `http://127.0.0.1:${gwPort}`;

      const persistPath = path.join(tmpDir, `multi-acct-${Date.now()}.json`);
      const multiStore = new SecureCredentialStore(persistPath);
      const multiOAuth = new ProviderAccountOAuthService(multiStore);

      // 1. Connect first Google account
      const firstConn = await multiOAuth.connectGoogleAI({
        providerType: 'gemini',
        gatewayUrl: gwUrl,
        gatewayAccessToken: 'gravitron-jwt',
        modelsBaseUrl: gwUrl,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          expect(authUrl.searchParams.get('redirect_uri')).toBe(`${gwUrl}/login`);
          const cb = authUrl.searchParams.get('desktopCallbackUrl')!;
          await fetch(`${cb}?code=code-1&state=${authUrl.searchParams.get('state')}`);
        },
      });
      expect(firstConn.status).toBe('connected');
      expect(firstConn.accountIdentity).toBe('first.user@gmail.com');
      expect(recordedRedirects).toEqual([
        { stage: 'start', redirectUri: `${gwUrl}/login` },
        { stage: 'exchange', redirectUri: `${gwUrl}/login` },
      ]);

      // 2. Cancelled second-account attempt preserves first account intact
      const cancelRes = await multiOAuth.connectGoogleAI({
        providerType: 'gemini',
        gatewayUrl: gwUrl,
        gatewayAccessToken: 'gravitron-jwt',
        modelsBaseUrl: gwUrl,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          const cb = authUrl.searchParams.get('desktopCallbackUrl')!;
          await fetch(`${cb}?error=access_denied`);
        },
      });
      expect(cancelRes.status).toBe('requires_attention');
      const afterCancel = multiStore.getProviderConnections().find((c) => c.providerType === 'gemini')!;
      expect(afterCancel.status).toBe('connected');
      expect(afterCancel.accountIdentity).toBe('first.user@gmail.com');
      const credAfterCancel = multiStore.getExecutionCredential('gemini');
      expect(credAfterCancel.kind).toBe('oauth_bearer');
      if (credAfterCancel.kind === 'oauth_bearer') {
        expect(credAfterCancel.token).toBe('gw-goog-token-1');
      }

      // 3. Failed second-account exchange preserves first account intact
      failExchange = true;
      const failRes = await multiOAuth.connectGoogleAI({
        providerType: 'gemini',
        gatewayUrl: gwUrl,
        gatewayAccessToken: 'gravitron-jwt',
        modelsBaseUrl: gwUrl,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          const cb = authUrl.searchParams.get('desktopCallbackUrl')!;
          await fetch(`${cb}?code=bad-code&state=${authUrl.searchParams.get('state')}`);
        },
      });
      expect(failRes.status).toBe('auth_expired');
      const credAfterFail = multiStore.getExecutionCredential('gemini');
      expect(credAfterFail.kind).toBe('oauth_bearer');
      if (credAfterFail.kind === 'oauth_bearer') {
        expect(credAfterFail.token).toBe('gw-goog-token-1');
      }

      // 4. Successful second Google account connects cleanly while retaining first account
      failExchange = false;
      nextAccountEmail = 'second.user@gmail.com';
      nextAuthToken = 'gw-goog-token-2';
      const secondConn = await multiOAuth.connectGoogleAI({
        providerType: 'gemini',
        gatewayUrl: gwUrl,
        gatewayAccessToken: 'gravitron-jwt',
        modelsBaseUrl: gwUrl,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          const cb = authUrl.searchParams.get('desktopCallbackUrl')!;
          await fetch(`${cb}?code=code-2&state=${authUrl.searchParams.get('state')}`);
        },
      });
      expect(secondConn.status).toBe('connected');
      expect(secondConn.accountIdentity).toBe('second.user@gmail.com');
      expect(secondConn.connectedAccounts?.length).toBe(2);
      expect(secondConn.connectedAccounts?.find((a) => a.accountIdentity === 'second.user@gmail.com')?.active).toBe(true);

      // 5. Switching back to first account + persistence across store restart
      const switched = multiStore.switchProviderAccount('gemini', 'first.user@gmail.com');
      const activeSwitched = switched.find((c) => c.providerType === 'gemini')!;
      expect(activeSwitched.accountIdentity).toBe('first.user@gmail.com');

      const restartedStore = new SecureCredentialStore(persistPath);
      const restored = restartedStore.getProviderConnections().find((c) => c.providerType === 'gemini')!;
      expect(restored.status).toBe('connected');
      expect(restored.accountIdentity).toBe('first.user@gmail.com');
      expect(restored.connectedAccounts?.length).toBe(2);
      const restoredCred = restartedStore.getExecutionCredential('gemini');
      expect(restoredCred.kind).toBe('oauth_bearer');
      if (restoredCred.kind === 'oauth_bearer') {
        expect(restoredCred.token).toBe('gw-goog-token-1');
      }
    } finally {
      gwServer?.close();
      if (prevEnvClientId === undefined) {
        delete process.env.GOOGLE_AI_OAUTH_CLIENT_ID;
      } else {
        process.env.GOOGLE_AI_OAUTH_CLIENT_ID = prevEnvClientId;
      }
    }
  });
});
