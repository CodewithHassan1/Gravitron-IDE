import Fastify from 'fastify';
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify';
import routes from './server';
import { initKeys, getJWKS, issueAccessToken, generateRefreshToken, generateJTI } from './services/jwt';
import { PasswordService } from './services/password';
import { validateConfig } from '@ag/config';
import { AGLogger } from '@ag/logger';
import { db } from '@ag/database';
import { SessionManager } from '@ag/cache';
import { createLocalJWKSet, importSPKI, jwtVerify } from 'jose';
import Redis from 'ioredis';
import crypto from 'crypto';
import { OIDCClient, GoogleAiOAuthClient } from './services/oidc';
import { registerGoogleAiOAuthRoutes } from './services/googleAiOAuthRoutes';

const config = validateConfig(process.env);
const logger = new AGLogger('auth-service', '1.0.0');
const redis = new Redis(config.REDIS_URL);
const googleOidc = new OIDCClient();
const googleAiOAuth = new GoogleAiOAuthClient();
const authIssuer = process.env.AUTH_ISSUER || 'https://auth.ag-ide.local';
const authAudience = process.env.AUTH_AUDIENCE || 'ag-ide-platform';

const fastify = Fastify({
  logger: false,
});

fastify.get('/health', async () => ({ status: 'ok' }));
fastify.get('/ready', async () => ({ status: 'ready' }));
fastify.get('/live', async () => ({ status: 'alive' }));
fastify.get('/metrics', async () => 'metrics');

fastify.get('/.well-known/jwks.json', async (request, reply) => {
  reply.header('Cache-Control', 'public, max-age=3600');
  return getJWKS();
});

fastify.get('/api/v1/auth/.well-known/jwks.json', async (request, reply) => {
  reply.header('Cache-Control', 'public, max-age=3600');
  return getJWKS();
});

// Authoritative account subscription & quota lookup for Gateway
fastify.get('/api/v1/auth/entitlements', async (request, reply) => {
  const s2sHeader = request.headers.authorization;
  const userHeader = request.headers['x-external-authorization'] as string | undefined;

  let userId = '';
  let orgId = '';

  const internalPubPem = (process.env.INTERNAL_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim();
  if (internalPubPem && s2sHeader?.startsWith('Bearer ')) {
    try {
      const pubKey = await importSPKI(internalPubPem, 'ES256');
      const { payload } = await jwtVerify(s2sHeader.slice(7), pubKey, {
        issuer: 'ag-internal-gateway',
        audience: 'internal-services',
      });
      if (payload.purpose !== 's2s') {
        return reply.status(401).send({ error: 'Invalid S2S credential purpose' });
      }
      userId = String(payload.user_id || '');
      orgId = String(payload.org_id || '');
    } catch {
      return reply.status(401).send({ error: 'Invalid S2S credential' });
    }
  } else if (userHeader?.startsWith('Bearer ')) {
    try {
      const jwks = createLocalJWKSet(getJWKS() as any);
      const { payload } = await jwtVerify(userHeader.slice(7), jwks, {
        issuer: process.env.AUTH_ISSUER || 'https://auth.ag-ide.local',
        audience: process.env.AUTH_AUDIENCE || 'ag-ide-platform',
      });
      userId = String(payload.sub || '');
      orgId = String(payload.org_id || '');
    } catch {
      return reply.status(401).send({ error: 'Invalid user credential' });
    }
  } else {
    return reply.status(401).send({ error: 'Missing authorization context' });
  }

  if (!userId) {
    return reply.status(401).send({ error: 'Missing subject identity' });
  }

  const user = await db
    .selectFrom('users')
    .where('id', '=', userId)
    .select(['id', 'email', 'status'])
    .executeTakeFirst();

  if (!user || user.status === 'DISABLED') {
    return reply.status(403).send({ error: 'Account not active' });
  }

  let effectiveOrgId = orgId;
  if (!effectiveOrgId || effectiveOrgId === '00000000-0000-0000-0000-000000000000') {
    const member = await db
      .selectFrom('organization_members')
      .where('user_id', '=', userId)
      .select(['organization_id'])
      .executeTakeFirst();
    if (member) effectiveOrgId = member.organization_id;
  }

  const quota = effectiveOrgId
    ? await db
      .selectFrom('quotas')
      .where('organization_id', '=', effectiveOrgId)
      .selectAll()
      .executeTakeFirst()
    : undefined;

  const billing = effectiveOrgId
    ? await db
      .selectFrom('billing_metadata')
      .where('organization_id', '=', effectiveOrgId)
      .selectAll()
      .executeTakeFirst()
    : undefined;

  return {
    accountId: user.id,
    orgId: effectiveOrgId,
    email: user.email,
    tier: quota?.tier || 'FREE',
    subscriptionStatus: billing?.subscription_status || 'INACTIVE',
    maxWorkspaces: Number(quota?.max_workspaces ?? 3),
    maxAgentTokens: Number(quota?.max_agent_tokens ?? 100000),
    tokensUsed: Number(quota?.tokens_used ?? 0),
    resetAt: quota?.reset_at ? new Date(quota.reset_at).toISOString() : undefined,
  };
});

// ---------------------------------------------------------------------------
// Google OAuth/OIDC for Gravitron Account Identity (Sign-In, Register, Link)
// Note: Authenticates Gravitron account ONLY — never grants Gemini API access.
// ---------------------------------------------------------------------------

async function extractAuthenticatedUser(request: any): Promise<{ userId: string; orgId: string } | null> {
  const s2sHeader = request.headers.authorization;
  const userHeader = request.headers['x-external-authorization'] as string | undefined;
  const internalPubPem = (process.env.INTERNAL_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim();

  if (internalPubPem && s2sHeader?.startsWith('Bearer ')) {
    try {
      const pubKey = await importSPKI(internalPubPem, 'ES256');
      const { payload } = await jwtVerify(s2sHeader.slice(7), pubKey, {
        issuer: 'ag-internal-gateway',
        audience: 'internal-services',
      });
      if (payload.purpose === 's2s' && payload.user_id) {
        return { userId: String(payload.user_id), orgId: String(payload.org_id || '') };
      }
    } catch {
      // fall through
    }
  }
  const rawBearer = userHeader?.startsWith('Bearer ')
    ? userHeader.slice(7)
    : s2sHeader?.startsWith('Bearer ')
      ? s2sHeader.slice(7)
      : '';
  if (rawBearer) {
    try {
      const jwks = createLocalJWKSet(getJWKS() as any);
      const { payload } = await jwtVerify(rawBearer, jwks, {
        issuer: authIssuer,
        audience: authAudience,
      });
      if (payload.sub) {
        return { userId: String(payload.sub), orgId: String(payload.org_id || '') };
      }
    } catch {
      // invalid
    }
  }
  return null;
}

async function issueSessionTokensForUser(user: {
  id: string;
  email: string;
  role: string;
  display_name: string | null;
}) {
  const member = await db
    .selectFrom('organization_members')
    .where('user_id', '=', user.id)
    .select(['organization_id'])
    .executeTakeFirst();
  const orgId = member?.organization_id || '00000000-0000-0000-0000-000000000000';
  const sessionId = crypto.randomUUID();
  const jti = generateJTI();
  const now = Math.floor(Date.now() / 1000);

  const accessToken = await issueAccessToken({
    iss: authIssuer,
    aud: authAudience,
    iat: now,
    exp: now + 900,
    jti,
    sid: sessionId,
    sub: user.id,
    org_id: orgId,
    roles: [user.role],
    email: user.email,
    display_name: user.display_name || undefined,
  } as any);

  const opaqueToken = generateRefreshToken();
  const compoundRefreshToken = `${sessionId}:${opaqueToken}`;
  const refreshHash = crypto.createHash('sha256').update(compoundRefreshToken).digest('hex');

  await SessionManager.createSession(sessionId, {
    user_id: user.id,
    org_id: orgId,
    current_jti: refreshHash,
    expires_at: Date.now() + 7 * 24 * 60 * 60 * 1000,
  });
  await redis.sadd(`user:sessions:${user.id}`, sessionId).catch(() => { });
  await redis.expire(`user:sessions:${user.id}`, 7 * 24 * 60 * 60).catch(() => { });

  return {
    accessToken,
    refreshToken: compoundRefreshToken,
    sessionId,
    user: {
      id: user.id,
      email: user.email,
      displayName: user.display_name || user.email.split('@')[0],
      orgId,
    },
  };
}

fastify.get('/api/v1/auth/google/config', async () => {
  return {
    configured: googleOidc.isConfigured(),
    scopes: ['openid', 'email', 'profile'],
    note: 'Google Sign-In authenticates your Gravitron account only. It does not connect Gemini API or any external AI subscription.',
  };
});

fastify.get('/api/v1/auth/google/start', async (request, reply) => {
  if (!googleOidc.isConfigured()) {
    return reply.status(503).send({
      error:
        'Google Sign-In is not configured on this Auth server (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET). Use email/password sign-in or configure Google OAuth credentials.',
    });
  }
  const query = (request.query || {}) as {
    redirectUri?: string;
    desktopCallbackUrl?: string;
    redirect?: string;
  };
  let desktopCallbackUrl: string | undefined;
  if (query.desktopCallbackUrl) {
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/.test(query.desktopCallbackUrl)) {
      return reply.status(400).send({ error: 'Invalid desktopCallbackUrl. Must be http://127.0.0.1:<port>/callback.' });
    }
    desktopCallbackUrl = query.desktopCallbackUrl;
  }
  const effectiveRedirectUri =
    query.redirectUri || process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/login';

  const state = crypto.randomBytes(24).toString('base64url');
  const { codeVerifier, codeChallenge } = OIDCClient.createPkcePair();
  await redis.set(
    `oauth:google:state:${state}`,
    JSON.stringify({ codeVerifier, redirectUri: effectiveRedirectUri, desktopCallbackUrl }),
    'EX',
    600
  );
  const authUrl = googleOidc.buildAuthorizationUrl({
    state,
    codeChallenge,
    redirectUri: effectiveRedirectUri,
  });
  if (query.redirect === '1') {
    return reply.redirect(authUrl);
  }
  return reply.send({ authUrl, state, redirectUri: effectiveRedirectUri });
});

fastify.get('/api/v1/auth/google/desktop-callback', async (request, reply) => {
  const query = (request.query || {}) as { code?: string; state?: string; error?: string };
  if (!query.state) {
    return reply.status(400).type('text/plain').send('Missing OAuth state parameter.');
  }
  const rawState =
    (await redis.get(`oauth:google:state:${query.state}`)) ||
    (await redis.get(`oauth:google:ai:state:${query.state}`));
  if (!rawState) {
    return reply.status(400).type('text/plain').send('Invalid or expired OAuth state.');
  }
  const parsed = JSON.parse(rawState) as { desktopCallbackUrl?: string };
  if (
    !parsed.desktopCallbackUrl ||
    !/^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/.test(parsed.desktopCallbackUrl)
  ) {
    return reply.status(400).type('text/plain').send('No valid desktop loopback callback registered for this state.');
  }

  const target = new URL(parsed.desktopCallbackUrl);
  target.searchParams.set('state', query.state);
  if (query.code) target.searchParams.set('code', query.code);
  if (query.error) target.searchParams.set('error', query.error);
  return reply.redirect(target.toString());
});

fastify.post('/api/v1/auth/google/callback', async (request, reply) => {
  const body = (request.body || {}) as {
    code?: string;
    state?: string;
    redirectUri?: string;
    idToken?: string;
    linkConfirmed?: boolean;
  };

  try {
    let profile;
    if (body.idToken) {
      profile = await googleOidc.verifyIdToken(body.idToken);
    } else if (body.code && body.state) {
      const rawState = await redis.get(`oauth:google:state:${body.state}`);
      if (!rawState) {
        return reply.status(400).send({ error: 'Invalid or expired OAuth state parameter.' });
      }
      await redis.del(`oauth:google:state:${body.state}`);
      const parsedState = JSON.parse(rawState) as { codeVerifier?: string; redirectUri?: string };
      profile = await googleOidc.exchangeCode(
        body.code,
        parsedState.codeVerifier,
        body.redirectUri || parsedState.redirectUri
      );
    } else {
      return reply.status(400).send({ error: 'Either (code and state) or idToken is required.' });
    }

    const email = profile.email.trim().toLowerCase();
    let user = await db
      .selectFrom('users')
      .where('email', '=', email)
      .selectAll()
      .executeTakeFirst();

    if (user) {
      if (user.status === 'DISABLED') {
        return reply.status(403).send({ error: 'Account is disabled.' });
      }
      const existingLink = await redis.get(`oauth:google:user:${user.id}`);
      if (user.password_hash && !existingLink && !body.linkConfirmed) {
        return reply.status(409).send({
          requiresAccountLink: true,
          email,
          message:
            'An email/password Gravitron account already exists for this address. Confirm linking your Google account or sign in with your password.',
        });
      }
      await redis.set(
        `oauth:google:user:${user.id}`,
        JSON.stringify({ googleSub: profile.sub, email, linkedAt: Date.now() })
      );
    } else {
      const userId = crypto.randomUUID();
      const orgId = crypto.randomUUID();
      const displayName = profile.name?.trim() || email.split('@')[0];
      const slug = `${displayName}-personal-${userId.substring(0, 8)}`
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '-');
      const now = new Date();

      await db.transaction().execute(async (tx) => {
        await tx
          .insertInto('users')
          .values({
            id: userId,
            email,
            password_hash: null,
            display_name: displayName,
            role: 'MEMBER',
            status: 'ACTIVE',
            created_at: now,
            updated_at: now,
          })
          .execute();
        await tx
          .insertInto('organizations')
          .values({
            id: orgId,
            name: `${displayName}'s Personal Organization`,
            slug,
            created_at: now,
            updated_at: now,
          })
          .execute();
        await tx
          .insertInto('organization_members')
          .values({
            organization_id: orgId,
            user_id: userId,
            role: 'OWNER',
            created_at: now,
          })
          .execute();
        await tx
          .insertInto('quotas')
          .values({
            id: crypto.randomUUID(),
            organization_id: orgId,
            tier: 'FREE',
            max_workspaces: 5,
            max_agent_tokens: 1000000,
            tokens_used: 0,
            reset_at: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
            created_at: now,
            updated_at: now,
          })
          .execute();
      });

      await redis.set(
        `oauth:google:user:${userId}`,
        JSON.stringify({ googleSub: profile.sub, email, linkedAt: Date.now() })
      );

      user = await db.selectFrom('users').where('id', '=', userId).selectAll().executeTakeFirstOrThrow();
    }

    const session = await issueSessionTokensForUser(user);
    return reply.send({ ...session, authProvider: 'google' });
  } catch (err: any) {
    return reply.status(401).send({ error: err?.message || 'Google authentication failed.' });
  }
});

fastify.post('/api/v1/auth/google/link', async (request, reply) => {
  const identity = await extractAuthenticatedUser(request);
  if (!identity) {
    return reply.status(401).send({ error: 'Authentication required to link Google account.' });
  }
  const body = (request.body || {}) as {
    code?: string;
    state?: string;
    redirectUri?: string;
    idToken?: string;
  };
  try {
    let profile;
    if (body.idToken) {
      profile = await googleOidc.verifyIdToken(body.idToken);
    } else if (body.code && body.state) {
      const rawState = await redis.get(`oauth:google:state:${body.state}`);
      if (!rawState) {
        return reply.status(400).send({ error: 'Invalid or expired OAuth state parameter.' });
      }
      await redis.del(`oauth:google:state:${body.state}`);
      const parsedState = JSON.parse(rawState) as { codeVerifier?: string; redirectUri?: string };
      profile = await googleOidc.exchangeCode(
        body.code,
        parsedState.codeVerifier,
        body.redirectUri || parsedState.redirectUri
      );
    } else {
      return reply.status(400).send({ error: 'Either (code and state) or idToken is required.' });
    }

    const user = await db
      .selectFrom('users')
      .where('id', '=', identity.userId)
      .select(['id', 'email', 'display_name'])
      .executeTakeFirst();
    if (!user) {
      return reply.status(404).send({ error: 'User not found.' });
    }

    await redis.set(
      `oauth:google:user:${user.id}`,
      JSON.stringify({ googleSub: profile.sub, email: profile.email, linkedAt: Date.now() })
    );
    return reply.send({
      linked: true,
      googleEmail: profile.email,
      message: 'Google account linked to your Gravitron identity.',
    });
  } catch (err: any) {
    return reply.status(400).send({ error: err?.message || 'Failed to link Google account.' });
  }
});

const googleAiRedis = {
  get: (key: string): Promise<string | null> => redis.get(key),

  set: (
    key: string,
    value: string,
    mode?: 'EX',
    ttlSeconds?: number
  ): Promise<'OK' | null> => {
    if (mode === 'EX' && ttlSeconds !== undefined) {
      return redis.set(key, value, 'EX', ttlSeconds);
    }

    return redis.set(key, value);
  },

  del: (key: string): Promise<number> => redis.del(key),
};

registerGoogleAiOAuthRoutes(fastify, {
  googleAiOAuth,
  redis: googleAiRedis,
  extractAuthenticatedUser,
});


fastify.get('/api/v1/auth/profile', async (request, reply) => {
  const identity = await extractAuthenticatedUser(request);
  if (!identity) {
    return reply.status(401).send({ error: 'Authentication required.' });
  }
  const user = await db
    .selectFrom('users')
    .where('id', '=', identity.userId)
    .select(['id', 'email', 'display_name', 'password_hash', 'status'])
    .executeTakeFirst();
  if (!user) {
    return reply.status(404).send({ error: 'User not found.' });
  }
  const googleLinkRaw = await redis.get(`oauth:google:user:${user.id}`);
  const googleLink = googleLinkRaw ? JSON.parse(googleLinkRaw) : null;
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name || user.email.split('@')[0],
    hasPassword: Boolean(user.password_hash),
    googleLinked: Boolean(googleLink),
    googleEmail: googleLink?.email || null,
    status: user.status,
  };
});

// ---------------------------------------------------------------------------
// Password Recovery Validation, Completion & One-Time IDE Handoff Ticket
// ---------------------------------------------------------------------------
fastify.get('/api/v1/auth/reset-password/validate', async (request, reply) => {
  const query = (request.query || {}) as { token?: string };
  const rawToken = typeof query.token === 'string' ? query.token.trim() : '';
  if (!rawToken) {
    return reply.send({ status: 'missing', valid: false });
  }
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const activeUserId = await redis.get(`reset:${tokenHash}`);
  if (activeUserId) {
    return reply.send({ status: 'valid', valid: true });
  }
  const used = await redis.get(`reset:used:${tokenHash}`);
  if (used) {
    return reply.send({ status: 'used', valid: false });
  }
  return reply.send({ status: 'invalid_or_expired', valid: false });
});

fastify.post('/api/v1/auth/reset-password/complete', async (request, reply) => {
  const body = (request.body || {}) as { token?: string; newPassword?: string };
  const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

  if (!rawToken) {
    return reply.status(400).send({ code: 'TOKEN_MISSING', error: 'Reset token is required.' });
  }
  if (newPassword.length < 8) {
    return reply.status(400).send({
      code: 'WEAK_PASSWORD',
      error: 'Password must be at least 8 characters long.',
    });
  }

  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const userId = await redis.getdel(`reset:${tokenHash}`);

  if (!userId) {
    const used = await redis.get(`reset:used:${tokenHash}`);
    if (used) {
      return reply.status(400).send({
        code: 'TOKEN_ALREADY_USED',
        error: 'This password reset link has already been used. Request a new recovery email.',
      });
    }
    return reply.status(400).send({
      code: 'TOKEN_INVALID_OR_EXPIRED',
      error: 'This password reset link is invalid or has expired. Request a new recovery email.',
    });
  }

  await redis.set(`reset:used:${tokenHash}`, '1', 'EX', 24 * 60 * 60);

  const hash = await PasswordService.hash(newPassword);
  await db
    .updateTable('users')
    .set({ password_hash: hash, updated_at: new Date() })
    .where('id', '=', userId)
    .execute();

  // Invalidate all existing sessions for this user after password reset
  const sessionIds = await redis.smembers(`user:sessions:${userId}`).catch(() => []);
  for (const sid of sessionIds) {
    await SessionManager.revokeSession(sid).catch(() => { });
  }
  await redis.del(`user:sessions:${userId}`).catch(() => { });

  // Mint a separate, short-lived (120s), single-use, random handoff ticket
  const handoffTicket = crypto.randomBytes(32).toString('base64url');
  const ticketHash = crypto.createHash('sha256').update(handoffTicket).digest('hex');
  await redis.set(`handoff:${ticketHash}`, userId, 'EX', 120);

  return reply.send({
    success: true,
    handoffTicket,
    expiresInSeconds: 120,
  });
});

fastify.post('/api/v1/auth/handoff/exchange', async (request, reply) => {
  const body = (request.body || {}) as { ticket?: string };
  const rawTicket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
  if (!rawTicket) {
    return reply.status(400).send({ error: 'Handoff ticket is required.' });
  }

  const ticketHash = crypto.createHash('sha256').update(rawTicket).digest('hex');
  const userId = await redis.getdel(`handoff:${ticketHash}`);
  if (!userId) {
    return reply.status(401).send({ error: 'Handoff ticket is invalid, expired, or already used.' });
  }

  const user = await db
    .selectFrom('users')
    .where('id', '=', userId)
    .select(['id', 'email', 'role', 'display_name', 'status'])
    .executeTakeFirst();

  if (!user || user.status === 'DISABLED') {
    return reply.status(403).send({ error: 'Account is unavailable or disabled.' });
  }

  const session = await issueSessionTokensForUser(user);
  return reply.send({ ...session, authProvider: 'handoff' });
});

const start = async () => {
  try {
    // Initialize Crypto Keypairs before handling requests
    await initKeys();

    await fastify.register(fastifyConnectPlugin, {
      routes,
    });

    await fastify.listen({ port: config.PORT, host: '0.0.0.0' });
    console.log(`Auth Service listening on port ${config.PORT}`);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
};

start();
