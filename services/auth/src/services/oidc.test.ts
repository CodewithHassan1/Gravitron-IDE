import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAiOAuthClient } from './oidc';
import { registerGoogleAiOAuthRoutes } from './googleAiOAuthRoutes';

describe('GoogleAiOAuthClient & brokered OAuth routes', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
  });

  function createMemoryRedis() {
    const store = new Map<string, string>();
    return {
      async get(key: string) {
        return store.get(key) ?? null;
      },
      async set(key: string, value: string) {
        store.set(key, value);
        return 'OK';
      },
      async del(key: string) {
        store.delete(key);
        return 1;
      },
    };
  }

  it('rejects unauthenticated requests to brokered AI OAuth routes', async () => {
    const app = Fastify();
    const client = new GoogleAiOAuthClient({
      clientId: 'google-client-id',
      clientSecret: 'super-secret-server-only',
    });
    registerGoogleAiOAuthRoutes(app, {
      googleAiOAuth: client,
      redis: createMemoryRedis(),
      extractAuthenticatedUser: async () => null,
    });

    const configRes = await app.inject({ method: 'GET', url: '/api/v1/auth/google/ai/config' });
    expect(configRes.statusCode).toBe(401);

    const startRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/ai/start',
      payload: { codeChallenge: 'abc', desktopCallbackUrl: 'http://127.0.0.1:43210/callback' },
    });
    expect(startRes.statusCode).toBe(401);

    const exchangeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/ai/exchange',
      payload: { code: 'auth-code', redirectUri: 'http://127.0.0.1:43210/callback' },
    });
    expect(exchangeRes.statusCode).toBe(401);

    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/ai/refresh',
      payload: { refreshToken: 'ref-1' },
    });
    expect(refreshRes.statusCode).toBe(401);
  });

  it('keeps clientSecret strictly server-side while brokering start, desktop callback, exchange, and refresh', async () => {
    const app = Fastify();
    const redis = createMemoryRedis();
    let activeUserId = 'user-1';

    const client = new GoogleAiOAuthClient({
      clientId: 'google-ai-client-123',
      clientSecret: 'never-send-to-client-secret',
    });

    registerGoogleAiOAuthRoutes(app, {
      googleAiOAuth: client,
      redis,
      extractAuthenticatedUser: async () => ({ userId: activeUserId, orgId: 'org-1' }),
    });

    const cfgRes = await app.inject({ method: 'GET', url: '/api/v1/auth/google/ai/config' });
    expect(cfgRes.statusCode).toBe(200);
    const cfgBody = cfgRes.json();
    expect(cfgBody.configured).toBe(true);
    expect(cfgBody.clientId).toBe('google-ai-client-123');
    expect(JSON.stringify(cfgBody)).not.toContain('never-send-to-client-secret');

    const startRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/ai/start',
      payload: {
        codeChallenge: 'pkce-challenge',
        desktopCallbackUrl: 'http://127.0.0.1:51234/callback',
      },
    });
    expect(startRes.statusCode).toBe(200);
    const startBody = startRes.json();
    expect(startBody.state).toBeTruthy();
    expect(startBody.authUrl).toContain('accounts.google.com/o/oauth2/v2/auth');
    expect(startBody.authUrl).toContain('cloud-platform');

    const cbRes = await app.inject({
      method: 'GET',
      url: `/api/v1/auth/google/ai/desktop-callback?state=${encodeURIComponent(startBody.state)}&code=auth-code-99`,
    });
    expect(cbRes.statusCode).toBe(302);
    expect(cbRes.headers.location).toBe(
      `http://127.0.0.1:51234/callback?state=${encodeURIComponent(startBody.state)}&code=auth-code-99`
    );

    // Cross-user state hijacking is blocked with 403
    activeUserId = 'attacker-user';
    const hijackRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/ai/exchange',
      payload: { code: 'auth-code-99', state: startBody.state, codeVerifier: 'verif' },
    });
    expect(hijackRes.statusCode).toBe(403);

    activeUserId = 'user-1';
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body || ''));
      expect(form.get('client_secret')).toBe('never-send-to-client-secret');
      if (form.get('grant_type') === 'authorization_code') {
        return new Response(
          JSON.stringify({
            access_token: 'goog-access-token',
            refresh_token: 'goog-refresh-token',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          access_token: 'goog-refreshed-token',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    globalThis.fetch = fetchMock as any;

    const exchangeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/ai/exchange',
      payload: { code: 'auth-code-99', state: startBody.state, codeVerifier: 'verif' },
    });
    expect(exchangeRes.statusCode).toBe(200);
    expect(exchangeRes.json()).toMatchObject({
      accessToken: 'goog-access-token',
      refreshToken: 'goog-refresh-token',
    });

    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/ai/refresh',
      payload: { refreshToken: 'goog-refresh-token' },
    });
    expect(refreshRes.statusCode).toBe(200);
    expect(refreshRes.json()).toMatchObject({
      accessToken: 'goog-refreshed-token',
      refreshToken: 'goog-refresh-token',
    });
  });

  it('uses configured HTTPS /login callback redirect instead of ephemeral loopback URI when GOOGLE_AI_REDIRECT_URI is unset', async () => {
    const app = Fastify();
    const client = new GoogleAiOAuthClient({
      clientId: 'google-web-client-id',
      clientSecret: 'super-secret',
      redirectUri: 'https://gateway.example.com/login',
    });

    registerGoogleAiOAuthRoutes(app, {
      googleAiOAuth: client,
      redis: createMemoryRedis(),
      extractAuthenticatedUser: async () => ({ userId: 'user-1', orgId: 'org-1' }),
    });

    const startRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/google/ai/start',
      payload: {
        codeChallenge: 'pkce-challenge',
        desktopCallbackUrl: 'http://127.0.0.1:54321/callback',
      },
    });
    expect(startRes.statusCode).toBe(200);
    const body = startRes.json();
    expect(body.redirectUri).toBe('https://gateway.example.com/login');
    const authUrl = new URL(body.authUrl);
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://gateway.example.com/login');
    expect(authUrl.searchParams.get('prompt')).toContain('select_account');
  });
});
