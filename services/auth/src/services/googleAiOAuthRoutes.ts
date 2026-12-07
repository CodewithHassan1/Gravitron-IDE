import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import type { GoogleAiOAuthClient } from './oidc';

export interface GoogleAiOAuthRoutesDeps {
  googleAiOAuth: GoogleAiOAuthClient;
  redis: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, mode?: 'EX', ttlSeconds?: number): Promise<unknown>;
    del(key: string): Promise<unknown>;
  };
  extractAuthenticatedUser: (request: any) => Promise<{ userId: string; orgId: string } | null>;
}

const DESKTOP_CALLBACK_REGEX = /^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/;
const AI_STATE_PREFIX = 'oauth:google:ai:state:';

interface StoredAiState {
  userId: string;
  redirectUri: string;
  desktopCallbackUrl?: string;
}

export function registerGoogleAiOAuthRoutes(
  fastify: FastifyInstance,
  deps: GoogleAiOAuthRoutesDeps
): void {
  const { googleAiOAuth, redis, extractAuthenticatedUser } = deps;

  fastify.get('/api/v1/auth/google/ai/config', async (request, reply) => {
    const identity = await extractAuthenticatedUser(request);
    if (!identity) {
      return reply.status(401).send({ error: 'Authentication required.' });
    }
    return reply.send(googleAiOAuth.getPublicConfig());
  });

  fastify.post('/api/v1/auth/google/ai/start', async (request, reply) => {
    const identity = await extractAuthenticatedUser(request);
    if (!identity) {
      return reply.status(401).send({ error: 'Authentication required to start Google AI OAuth.' });
    }
    if (!googleAiOAuth.isConfigured()) {
      return reply.status(503).send({
        error:
          'Google AI OAuth is not configured on this server (missing GOOGLE_AI_OAUTH_CLIENT_ID / GOOGLE_CLIENT_ID).',
      });
    }

    const body = (request.body || {}) as {
      desktopCallbackUrl?: string;
      redirectUri?: string;
      codeChallenge?: string;
      scopes?: string[];
    };

    const codeChallenge = typeof body.codeChallenge === 'string' ? body.codeChallenge.trim() : '';
    if (!codeChallenge) {
      return reply.status(400).send({ error: 'codeChallenge is required.' });
    }

    let desktopCallbackUrl: string | undefined;
    if (body.desktopCallbackUrl) {
      if (!DESKTOP_CALLBACK_REGEX.test(body.desktopCallbackUrl)) {
        return reply
          .status(400)
          .send({ error: 'Invalid desktopCallbackUrl. Must be http://127.0.0.1:<port>/callback.' });
      }
      desktopCallbackUrl = body.desktopCallbackUrl;
    }

    const configuredRedirect = googleAiOAuth.getDefaultRedirectUri().trim();
    const configuredDesktopRedirect =
      process.env.GOOGLE_AI_REDIRECT_URI?.trim() ||
      (configuredRedirect.startsWith('http') &&
      (configuredRedirect.endsWith('/desktop-callback') || configuredRedirect.endsWith('/login'))
        ? configuredRedirect
        : '');

    const effectiveRedirectUri = (
      (typeof body.redirectUri === 'string' ? body.redirectUri.trim() : '') ||
      configuredDesktopRedirect ||
      desktopCallbackUrl ||
      ''
    ).trim();

    if (!effectiveRedirectUri) {
      return reply.status(400).send({ error: 'redirectUri or desktopCallbackUrl is required.' });
    }

    const state = crypto.randomBytes(24).toString('base64url');
    const statePayload: StoredAiState = {
      userId: identity.userId,
      redirectUri: effectiveRedirectUri,
      desktopCallbackUrl,
    };

    await redis.set(`${AI_STATE_PREFIX}${state}`, JSON.stringify(statePayload), 'EX', 600);

    const authUrl = googleAiOAuth.buildAuthorizationUrl({
      state,
      codeChallenge,
      redirectUri: effectiveRedirectUri,
      scopes: Array.isArray(body.scopes) ? body.scopes : undefined,
    });

    return reply.send({
      authUrl,
      state,
      redirectUri: effectiveRedirectUri,
      clientId: googleAiOAuth.getPublicConfig().clientId,
      scopes: googleAiOAuth.getScopes(),
    });
  });

  fastify.get('/api/v1/auth/google/ai/desktop-callback', async (request, reply) => {
    const query = (request.query || {}) as { code?: string; state?: string; error?: string };
    if (!query.state) {
      return reply.status(400).type('text/plain').send('Missing OAuth state parameter.');
    }
    const rawState = await redis.get(`${AI_STATE_PREFIX}${query.state}`);
    if (!rawState) {
      return reply.status(400).type('text/plain').send('Invalid or expired OAuth state.');
    }
    const parsed = JSON.parse(rawState) as StoredAiState;
    if (!parsed.desktopCallbackUrl || !DESKTOP_CALLBACK_REGEX.test(parsed.desktopCallbackUrl)) {
      return reply
        .status(400)
        .type('text/plain')
        .send('No valid desktop loopback callback registered for this state.');
    }

    const target = new URL(parsed.desktopCallbackUrl);
    target.searchParams.set('state', query.state);
    if (query.code) target.searchParams.set('code', query.code);
    if (query.error) target.searchParams.set('error', query.error);
    return reply.redirect(target.toString());
  });

  fastify.post('/api/v1/auth/google/ai/exchange', async (request, reply) => {
    const identity = await extractAuthenticatedUser(request);
    if (!identity) {
      return reply.status(401).send({ error: 'Authentication required to exchange Google AI OAuth code.' });
    }
    if (!googleAiOAuth.isConfigured()) {
      return reply.status(503).send({
        error: 'Google AI OAuth is not configured on this server.',
      });
    }

    const body = (request.body || {}) as {
      code?: string;
      state?: string;
      codeVerifier?: string;
      redirectUri?: string;
    };
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!code) {
      return reply.status(400).send({ error: 'OAuth authorization code is required.' });
    }

    let effectiveRedirectUri = typeof body.redirectUri === 'string' ? body.redirectUri.trim() : '';
    if (body.state) {
      const rawState = await redis.get(`${AI_STATE_PREFIX}${body.state}`);
      if (!rawState) {
        return reply.status(400).send({ error: 'Invalid or expired OAuth state parameter.' });
      }
      const parsed = JSON.parse(rawState) as StoredAiState;
      if (parsed.userId !== identity.userId) {
        return reply.status(403).send({ error: 'OAuth state does not belong to the authenticated user.' });
      }
      await redis.del(`${AI_STATE_PREFIX}${body.state}`);
      if (!effectiveRedirectUri) {
        effectiveRedirectUri = parsed.redirectUri;
      }
    }

    if (!effectiveRedirectUri) {
      return reply.status(400).send({ error: 'redirectUri is required.' });
    }

    try {
      const tokenSet = await googleAiOAuth.exchangeCode({
        code,
        codeVerifier: typeof body.codeVerifier === 'string' ? body.codeVerifier : undefined,
        redirectUri: effectiveRedirectUri,
      });
      return reply.send(tokenSet);
    } catch (err: any) {
      return reply.status(400).send({
        error: err?.message || 'Google AI OAuth code exchange failed.',
      });
    }
  });

  fastify.post('/api/v1/auth/google/ai/refresh', async (request, reply) => {
    const identity = await extractAuthenticatedUser(request);
    if (!identity) {
      return reply.status(401).send({ error: 'Authentication required to refresh Google AI OAuth token.' });
    }
    if (!googleAiOAuth.isConfigured()) {
      return reply.status(503).send({
        error: 'Google AI OAuth is not configured on this server.',
      });
    }

    const body = (request.body || {}) as { refreshToken?: string };
    const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
    if (!refreshToken) {
      return reply.status(400).send({ error: 'refreshToken is required.' });
    }

    try {
      const tokenSet = await googleAiOAuth.refreshToken(refreshToken);
      return reply.send(tokenSet);
    } catch (err: any) {
      return reply.status(400).send({
        error: err?.message || 'Google AI OAuth token refresh failed.',
      });
    }
  });
}
