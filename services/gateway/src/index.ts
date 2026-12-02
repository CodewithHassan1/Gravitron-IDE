import Fastify, { FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import * as fs from 'fs';
import * as path from 'path';
import { createPrivateKey, createPublicKey, timingSafeEqual } from 'crypto';
import { validateConfig } from '@ag/config';
import { AGError } from '@ag/errors';
import { AGLogger } from '@ag/logger';
import { jwtVerify, createRemoteJWKSet, importPKCS8 } from 'jose';
import httpProxy from '@fastify/http-proxy';
import { S2SIssuer } from '@ag/auth';
import { RateLimiter, createRateLimitingPreHandler } from './rateLimiter';
import { resolveCloudEntitlements } from './entitlements';

const config = validateConfig(process.env);
const logger = new AGLogger('gateway', '1.0.0');

// Configured trusted proxy list.
// In production, Gateway runs on the private Docker network behind Caddy (which strictly overwrites X-Forwarded-For).
// Untrusted direct connections cannot spoof client IP.
// DEF-05: Default strictly to loopback interfaces. Never trust broad RFC 1918 subnets by default.
export const getTrustedProxies = (): string[] => {
  if (process.env.TRUSTED_PROXIES) {
    return process.env.TRUSTED_PROXIES.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return ['127.0.0.1', '::1'];
};

const fastify = Fastify({
  logger: false, // We use our custom logger middleware
  trustProxy: getTrustedProxies(),
});

let rateLimiter = new RateLimiter({
  logger,
  keyPrefix: process.env.RATE_LIMIT_KEY_PREFIX,
});
export function setRateLimiter(limiter: RateLimiter): void {
  rateLimiter = limiter;
}

const authRateLimitPreHandler = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<boolean> => {
  const handler = createRateLimitingPreHandler(rateLimiter, logger);
  return handler(request, reply);
};

let gatewayIssuer: S2SIssuer;
let gatewayPublicPem = '';
let externalJWKS: ReturnType<typeof createRemoteJWKSet>;
let authIssuer = 'https://auth.ag-ide.local';
let authAudience = 'ag-ide-platform';
const agentHostSecret = process.env.AGENT_HOST_SECRET || 'local-dev-host-secret';

function isValidAgentHostToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

// Register CORS plugin
fastify.register(cors, {
  origin: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Connect-Protocol-Version',
    'Connect-Timeout-Ms',
    'X-User-Agent',
    'X-Grpc-Web',
  ],
  credentials: true,
});

// Request logging setup
fastify.addHook('onRequest', async (request: FastifyRequest, _reply: FastifyReply) => {
  request.id = (request.headers['x-request-id'] as string) || crypto.randomUUID();
  const trace_id = (request.headers['x-trace-id'] as string) || crypto.randomUUID();
  const span_id = crypto.randomUUID();

  (request as any).logCtx = {
    request_id: request.id,
    trace_id,
    span_id,
    route: request.url,
    method: request.method,
  };
  logger.info((request as any).logCtx, 'Incoming request');
});

fastify.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
  const duration = reply.elapsedTime;
  const logCtx = (request as any).logCtx || {
    request_id: request.id,
    trace_id: 'unknown',
    span_id: 'unknown',
  };
  logger.info({ ...logCtx, duration_ms: duration }, 'Request completed');
});

// Health & Discovery Endpoints
fastify.get('/health', async () => ({ status: 'ok' }));
fastify.get('/live', async () => ({ status: 'alive' }));
fastify.get('/ready', async () => ({ status: 'ready' }));
fastify.get('/metrics', async () => 'metrics');

// JWKS endpoint proxy for standard OIDC discovery
fastify.get('/.well-known/jwks.json', async (request: FastifyRequest, reply: FastifyReply) => {
  const authUrl = process.env.AUTH_SERVICE_URL || 'http://localhost:3001';
  try {
    const res = await fetch(`${authUrl}/.well-known/jwks.json`);
    if (!res.ok) {
      return reply.status(res.status).send({ error: 'Failed to retrieve JWKS' });
    }
    const data = await res.json();
    reply.header('Cache-Control', 'public, max-age=3600');
    return reply.send(data);
  } catch (err: any) {
    logger.error((request as any).logCtx || {}, `Failed to proxy JWKS: ${err.message}`);
    return reply.status(502).send({ error: 'Auth JWKS endpoint unavailable' });
  }
});

const PUBLIC_AUTH_ROUTES = [
  '/.well-known/jwks.json',
  '/verify-email',
  '/api/v1/auth/register',
  '/api/v1/auth/passwordLogin',
  '/api/v1/auth/refresh',
  '/api/v1/auth/forgotPassword',
  '/api/v1/auth/resetPassword',
  '/api/v1/auth/reset-password/validate',
  '/api/v1/auth/reset-password/complete',
  '/api/v1/auth/handoff/exchange',
  '/api/v1/auth/verifyEmail',
  '/api/v1/auth/resendVerification',
  '/api/v1/auth/google/config',
  '/api/v1/auth/google/start',
  '/api/v1/auth/google/callback',
  '/api/v1/auth/google/desktop-callback',
  '/api/v1/auth/google/ai/desktop-callback',
  '/api/v1/auth/.well-known/jwks.json',
  '/auth.v1.AuthService/Register',
  '/auth.v1.AuthService/Login',
  '/auth.v1.AuthService/PasswordLogin',
  '/auth.v1.AuthService/Refresh',
  '/auth.v1.AuthService/ForgotPassword',
  '/auth.v1.AuthService/ResetPassword',
  '/auth.v1.AuthService/VerifyEmail',
  '/auth.v1.AuthService/ResendVerification',
];

// Pre-handler hook to authenticate specific routes and inject S2S token
const authenticateAndInjectS2S = async (request: FastifyRequest, reply: FastifyReply) => {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    reply.status(401).send({ error: 'Missing or invalid Authorization header' });
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    const { payload } = await jwtVerify(token, externalJWKS, {
      issuer: authIssuer,
      audience: authAudience,
    });

    delete request.headers['x-user-id'];
    delete request.headers['x-organization-id'];
    delete request.headers['x-internal-identity'];
    delete request.headers['x-agent-delegation'];
    delete request.headers['authorization'];

    const userId = payload.sub as string;
    const orgId = (payload.org_id as string) || '';

    // Stash the externally-verified identity for downstream handlers. Identity
    // is never taken from client-provided identity headers.
    (request as any).externalContext = { userId, orgId, externalBearerToken: token };

    const s2sToken = await gatewayIssuer.mintS2S({ userId, orgId }, 'internal-services');
    request.headers['authorization'] = `Bearer ${s2sToken}`;
  } catch (_err) {
    reply.status(401).send({ error: 'Invalid external token' });
    return;
  }
};

// Connect-RPC Route Proxy for Auth Service (e.g. /auth.v1.AuthService/Register)
fastify.register(httpProxy, {
  upstream: process.env.AUTH_SERVICE_URL || 'http://localhost:3001',
  prefix: '/auth.v1.AuthService',
  rewritePrefix: '/auth.v1.AuthService',
  preHandler: async (request: FastifyRequest, reply: FastifyReply) => {
    const blocked = await authRateLimitPreHandler(request, reply);
    if (blocked) return;

    const path = request.url.split('?')[0];
    const isPublic = PUBLIC_AUTH_ROUTES.some((r) => path === r || path === `${r}/`);
    if (!isPublic) {
      await authenticateAndInjectS2S(request, reply);
    }
  },
});

// REST Route Proxy for Auth Service
fastify.register(httpProxy, {
  upstream: process.env.AUTH_SERVICE_URL || 'http://localhost:3001',
  prefix: '/api/v1/auth',
  rewritePrefix: '/api/v1/auth',
  preHandler: async (request: FastifyRequest, reply: FastifyReply) => {
    const blocked = await authRateLimitPreHandler(request, reply);
    if (blocked) return;

    const path = request.url.split('?')[0];
    const isPublic = PUBLIC_AUTH_ROUTES.some((r) => path === r || path === `${r}/`);
    if (!isPublic) {
      await authenticateAndInjectS2S(request, reply);
    }
  },
});

// Web Browser Link for Email Verification (clicked directly from user's email client)
fastify.get('/login', async (request: FastifyRequest, reply: FastifyReply) => {
  const query = (request.query || {}) as { code?: string; state?: string; error?: string };
  if (!query.state || (!query.code && !query.error)) {
    return reply.status(400).type('text/plain').send('Missing OAuth callback parameters.');
  }
  const authBase = (process.env.AUTH_SERVICE_URL || 'http://localhost:3001').replace(/\/+$/, '');
  const upstream = new URL(`${authBase}/api/v1/auth/google/desktop-callback`);
  upstream.searchParams.set('state', query.state);
  if (query.code) upstream.searchParams.set('code', query.code);
  if (query.error) upstream.searchParams.set('error', query.error);

  const res = await fetch(upstream.toString(), { redirect: 'manual' });
  const location = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && location) {
    return reply.redirect(location);
  }
  const text = await res.text().catch(() => 'OAuth callback failed.');
  return reply.status(res.status || 400).type('text/plain').send(text);
});

// Serve official Gravitron brand PNG assets for Gateway-hosted auth pages
fastify.get('/brand/:filename', async (request: FastifyRequest, reply: FastifyReply) => {
  const { filename } = request.params as { filename: string };
  if (filename !== 'gravitron-logo.png' && filename !== 'gravitron-mark.png') {
    return reply.status(404).send({ error: 'Asset not found' });
  }
  const candidates = [
    path.resolve(__dirname, '../../../apps/frontend/public/brand', filename),
    path.resolve(process.cwd(), 'apps/frontend/public/brand', filename),
    path.resolve(process.cwd(), '../../apps/frontend/public/brand', filename),
  ];
  const filePath = candidates.find((p) => fs.existsSync(p));
  if (!filePath) {
    return reply.status(404).send({ error: 'Asset not found' });
  }
  reply.header('Content-Type', 'image/png');
  reply.header('Cache-Control', 'public, max-age=86400');
  return reply.send(fs.readFileSync(filePath));
});

// Hosted Password Reset Page (prevents 404 on email recovery links)
fastify.get('/reset-password', async (_request: FastifyRequest, reply: FastifyReply) => {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Reset your password — Gravitron IDE</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #05050a;
      color: #f4f4f5;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      position: relative;
      overflow-x: hidden;
      -webkit-font-smoothing: antialiased;
    }
    .ambient-top {
      position: fixed;
      top: -180px;
      left: 50%;
      transform: translateX(-50%);
      width: 760px;
      height: 420px;
      background: radial-gradient(ellipse at center, rgba(0, 85, 255, 0.20) 0%, rgba(0, 240, 255, 0.08) 42%, rgba(5, 5, 10, 0) 72%);
      pointer-events: none;
    }
    .panel {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 440px;
      background: rgba(11, 13, 24, 0.90);
      border: 1px solid rgba(255, 255, 255, 0.10);
      border-top: 1px solid rgba(0, 240, 255, 0.22);
      border-radius: 18px;
      padding: 2.25rem 2rem;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65), 0 0 36px rgba(0, 85, 255, 0.10);
      backdrop-filter: blur(18px);
    }
    .brand-row {
      display: flex;
      justify-content: center;
      margin-bottom: 1.5rem;
    }
    .brand-pill {
      display: inline-flex;
      align-items: center;
      background: rgba(255, 255, 255, 0.96);
      padding: 0.45rem 0.95rem;
      border-radius: 12px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
    }
    .brand-pill img {
      height: 28px;
      width: auto;
      display: block;
    }
    h1 {
      font-size: 1.375rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #ffffff;
      margin-bottom: 0.45rem;
      text-align: center;
    }
    .subtitle {
      font-size: 0.875rem;
      color: #a1a1aa;
      line-height: 1.5;
      text-align: center;
      margin-bottom: 1.5rem;
    }
    .field { margin-bottom: 1rem; }
    .field label {
      display: block;
      font-size: 0.78rem;
      font-weight: 500;
      color: #d4d4d8;
      margin-bottom: 0.4rem;
    }
    .input-wrap { position: relative; }
    .input-wrap input {
      width: 100%;
      background: #070912;
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 10px;
      padding: 0.7rem 2.6rem 0.7rem 0.85rem;
      color: #ffffff;
      font-size: 0.9rem;
      font-family: inherit;
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .input-wrap input:focus {
      border-color: rgba(0, 240, 255, 0.65);
      box-shadow: 0 0 0 3px rgba(0, 240, 255, 0.14);
    }
    .toggle-btn {
      position: absolute;
      right: 0.65rem;
      top: 50%;
      transform: translateY(-50%);
      background: none;
      border: none;
      color: #a1a1aa;
      cursor: pointer;
      font-size: 0.75rem;
      font-family: 'JetBrains Mono', monospace;
      padding: 0.25rem 0.35rem;
    }
    .toggle-btn:hover { color: #00f0ff; }
    .reqs {
      background: rgba(7, 9, 18, 0.7);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 10px;
      padding: 0.75rem 0.9rem;
      margin-bottom: 1.15rem;
      font-size: 0.78rem;
      color: #a1a1aa;
    }
    .req-item {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 0.3rem;
    }
    .req-item:last-child { margin-bottom: 0; }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #52525b;
      transition: background 0.15s ease;
    }
    .req-item.met { color: #6ee7b7; }
    .req-item.met .dot { background: #10b981; }
    .alert {
      border-radius: 10px;
      padding: 0.75rem 0.9rem;
      font-size: 0.82rem;
      line-height: 1.45;
      margin-bottom: 1rem;
    }
    .alert-error {
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.32);
      color: #fca5a5;
    }
    .btn-primary {
      width: 100%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      padding: 0.78rem 1.25rem;
      border-radius: 10px;
      border: none;
      background: linear-gradient(90deg, #0055ff 0%, #0099ff 100%);
      color: #ffffff;
      font-size: 0.92rem;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      box-shadow: 0 8px 24px rgba(0, 85, 255, 0.28);
      transition: opacity 0.15s ease, transform 0.15s ease;
    }
    .btn-primary:hover:not(:disabled) { opacity: 0.94; transform: translateY(-1px); }
    .btn-primary:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-secondary {
      width: 100%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-top: 0.75rem;
      padding: 0.7rem 1.25rem;
      border-radius: 10px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: transparent;
      color: #d4d4d8;
      font-size: 0.85rem;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      transition: background 0.15s ease, color 0.15s ease;
    }
    .btn-secondary:hover { background: rgba(255, 255, 255, 0.06); color: #ffffff; }
    .state-box { text-align: center; }
    .state-icon {
      width: 48px;
      height: 48px;
      margin: 0 auto 1rem;
      border-radius: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 1.25rem;
      font-family: 'JetBrains Mono', monospace;
    }
    .icon-ok { background: rgba(16, 185, 129, 0.15); border: 1px solid rgba(16, 185, 129, 0.35); color: #34d399; }
    .icon-err { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.35); color: #f87171; }
    .hidden { display: none; }
    .mono-note {
      margin-top: 1.15rem;
      font-family: 'JetBrains Mono', monospace;
      font-size: 0.72rem;
      color: #71717a;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="ambient-top"></div>
  <main class="panel">
    <div class="brand-row">
      <div class="brand-pill">
        <img src="/brand/gravitron-logo.png" alt="Gravitron IDE" />
      </div>
    </div>

    <div id="state-loading" class="state-box">
      <h1>Validating recovery link</h1>
      <p class="subtitle">Checking your password-reset request...</p>
    </div>

    <div id="state-invalid" class="state-box hidden">
      <div class="state-icon icon-err">!</div>
      <h1 id="invalid-title">Recovery link invalid or expired</h1>
      <p id="invalid-msg" class="subtitle">
        This password recovery link is invalid or has expired. Request a new recovery email from Gravitron IDE.
      </p>
      <a href="gravitron://auth/forgot-password" class="btn-primary">Open Gravitron IDE</a>
    </div>

    <div id="state-form" class="hidden">
      <h1>Reset your password</h1>
      <p class="subtitle">Choose a new password for your Gravitron account.</p>

      <div id="form-error" class="alert alert-error hidden" role="alert"></div>

      <form id="reset-form" novalidate>
        <div class="field">
          <label for="new-password">New Password</label>
          <div class="input-wrap">
            <input id="new-password" type="password" autocomplete="new-password" placeholder="Minimum 8 characters" required minlength="8" />
            <button type="button" class="toggle-btn" data-target="new-password">SHOW</button>
          </div>
        </div>

        <div class="field">
          <label for="confirm-password">Confirm Password</label>
          <div class="input-wrap">
            <input id="confirm-password" type="password" autocomplete="new-password" placeholder="Re-enter new password" required minlength="8" />
            <button type="button" class="toggle-btn" data-target="confirm-password">SHOW</button>
          </div>
        </div>

        <div class="reqs">
          <div id="req-len" class="req-item"><span class="dot"></span><span>At least 8 characters</span></div>
          <div id="req-match" class="req-item"><span class="dot"></span><span>Passwords match</span></div>
        </div>

        <button id="submit-btn" type="submit" class="btn-primary" disabled>Reset Password</button>
      </form>
    </div>

    <div id="state-success" class="state-box hidden">
      <div class="state-icon icon-ok">&#10003;</div>
      <h1>Your password has been reset successfully.</h1>
      <p class="subtitle">
        Your Gravitron account is ready. Return to Gravitron IDE to continue.
      </p>
      <a id="open-ide-btn" href="gravitron://auth/signin" class="btn-primary">Open Gravitron IDE</a>
      <a href="gravitron://auth/signin" class="btn-secondary">Back to Sign In</a>
      <div class="mono-note">Single-use session handoff expires in 120 seconds.</div>
    </div>
  </main>

  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var token = (params.get('token') || '').trim();
      var elLoading = document.getElementById('state-loading');
      var elInvalid = document.getElementById('state-invalid');
      var elForm = document.getElementById('state-form');
      var elSuccess = document.getElementById('state-success');
      var elInvalidTitle = document.getElementById('invalid-title');
      var elInvalidMsg = document.getElementById('invalid-msg');
      var elError = document.getElementById('form-error');
      var elPw1 = document.getElementById('new-password');
      var elPw2 = document.getElementById('confirm-password');
      var elReqLen = document.getElementById('req-len');
      var elReqMatch = document.getElementById('req-match');
      var elSubmit = document.getElementById('submit-btn');
      var elOpenIde = document.getElementById('open-ide-btn');
      var submitting = false;

      function showOnly(section) {
        elLoading.classList.add('hidden');
        elInvalid.classList.add('hidden');
        elForm.classList.add('hidden');
        elSuccess.classList.add('hidden');
        section.classList.remove('hidden');
      }

      function showInvalid(title, msg) {
        elInvalidTitle.textContent = title;
        elInvalidMsg.textContent = msg;
        showOnly(elInvalid);
      }

      document.querySelectorAll('.toggle-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var input = document.getElementById(btn.getAttribute('data-target'));
          if (!input) return;
          var isPw = input.type === 'password';
          input.type = isPw ? 'text' : 'password';
          btn.textContent = isPw ? 'HIDE' : 'SHOW';
        });
      });

      function updateReqs() {
        var v1 = elPw1.value || '';
        var v2 = elPw2.value || '';
        var lenOk = v1.length >= 8;
        var matchOk = lenOk && v1 === v2;
        elReqLen.classList.toggle('met', lenOk);
        elReqMatch.classList.toggle('met', matchOk);
        elSubmit.disabled = submitting || !lenOk || !matchOk;
      }

      elPw1.addEventListener('input', updateReqs);
      elPw2.addEventListener('input', updateReqs);

      if (!token) {
        showInvalid('Missing recovery token', 'No password-reset token was supplied in this link. Request a new recovery email from Gravitron IDE.');
        return;
      }

      fetch('/api/v1/auth/reset-password/validate?token=' + encodeURIComponent(token))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data && data.valid) {
            showOnly(elForm);
            updateReqs();
          } else if (data && data.status === 'used') {
            showInvalid('Recovery link already used', 'This password-reset link has already been used. Request a new recovery email if you need to reset again.');
          } else {
            showInvalid('Recovery link invalid or expired', 'This password recovery link is invalid or has expired. Request a new recovery email from Gravitron IDE.');
          }
        })
        .catch(function () {
          showInvalid('Unable to verify link', 'Could not reach the Gravitron authentication server. Please retry in a moment.');
        });

      document.getElementById('reset-form').addEventListener('submit', function (e) {
        e.preventDefault();
        if (submitting) return;
        elError.classList.add('hidden');
        var pw1 = elPw1.value || '';
        var pw2 = elPw2.value || '';
        if (pw1.length < 8) {
          elError.textContent = 'Password must be at least 8 characters long.';
          elError.classList.remove('hidden');
          return;
        }
        if (pw1 !== pw2) {
          elError.textContent = 'Passwords do not match.';
          elError.classList.remove('hidden');
          return;
        }
        submitting = true;
        elSubmit.disabled = true;
        elSubmit.textContent = 'Resetting Password...';

        fetch('/api/v1/auth/reset-password/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: token, newPassword: pw1 })
        })
          .then(function (res) {
            return res.json().then(function (body) { return { ok: res.ok, body: body }; });
          })
          .then(function (res) {
            if (!res.ok || !res.body || !res.body.success) {
              if (res.body && res.body.code === 'TOKEN_ALREADY_USED') {
                showInvalid('Recovery link already used', res.body.error || 'This password-reset link has already been used.');
                return;
              }
              if (res.body && res.body.code === 'TOKEN_INVALID_OR_EXPIRED') {
                showInvalid('Recovery link invalid or expired', res.body.error || 'This password-reset link is invalid or expired.');
                return;
              }
              throw new Error((res.body && res.body.error) || 'Failed to reset password.');
            }
            if (res.body.handoffTicket) {
              elOpenIde.href = 'gravitron://auth/callback?ticket=' + encodeURIComponent(res.body.handoffTicket);
            }
            showOnly(elSuccess);
          })
          .catch(function (err) {
            elError.textContent = (err && err.message) || 'Network error while resetting password. Please try again.';
            elError.classList.remove('hidden');
            submitting = false;
            elSubmit.textContent = 'Reset Password';
            updateReqs();
          });
      });
    })();
  </script>
</body>
</html>`;
  reply.header('Content-Type', 'text/html; charset=utf-8');
  reply.header('Cache-Control', 'no-store');
  return reply.send(html);
});

fastify.get('/verify-email', async (request: FastifyRequest, reply: FastifyReply) => {
  const query = (request.query || {}) as Record<string, string | undefined>;
  const token = query?.token;

  const renderHtml = (title: string, message: string, isSuccess: boolean, currentToken?: string) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — Gravitron IDE</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background-color: #06080e;
      color: #f1f5f9;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      position: relative;
      overflow-x: hidden;
      -webkit-font-smoothing: antialiased;
    }
    /* Ambient radiant backdrop glows */
    .glow-top {
      position: absolute;
      top: -150px;
      left: 50%;
      transform: translateX(-50%);
      width: 700px;
      height: 400px;
      background: radial-gradient(ellipse at center, rgba(99, 102, 241, 0.22) 0%, rgba(168, 85, 247, 0.12) 40%, rgba(6, 8, 14, 0) 70%);
      pointer-events: none;
      z-index: 0;
    }
    .glow-bottom {
      position: absolute;
      bottom: -150px;
      left: 50%;
      transform: translateX(-50%);
      width: 600px;
      height: 350px;
      background: radial-gradient(ellipse at center, rgba(6, 182, 212, 0.12) 0%, rgba(6, 8, 14, 0) 70%);
      pointer-events: none;
      z-index: 0;
    }
    /* Glassmorphism card */
    .auth-card {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 460px;
      background: rgba(13, 17, 28, 0.78);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-top: 1px solid rgba(255, 255, 255, 0.18);
      border-radius: 20px;
      padding: 2.75rem 2.25rem;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.6), 0 0 40px rgba(99, 102, 241, 0.08);
      backdrop-filter: blur(24px);
      -webkit-backdrop-filter: blur(24px);
      text-align: center;
      animation: cardAppear 0.5s cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    @keyframes cardAppear {
      from { opacity: 0; transform: translateY(16px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    /* Antigravity floating logo */
    .logo-container {
      margin: 0 auto 1.75rem;
      width: 76px;
      height: 76px;
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .logo-glow {
      position: absolute;
      inset: -6px;
      background: linear-gradient(135deg, rgba(99, 102, 241, 0.5), rgba(168, 85, 247, 0.4), rgba(6, 182, 212, 0.5));
      border-radius: 22px;
      filter: blur(14px);
      opacity: 0.75;
      animation: pulseGlow 3s ease-in-out infinite alternate;
    }
    @keyframes pulseGlow {
      from { opacity: 0.5; filter: blur(12px); transform: scale(0.96); }
      to { opacity: 0.85; filter: blur(18px); transform: scale(1.04); }
    }
    .logo-icon {
      position: relative;
      width: 68px;
      height: 68px;
      border-radius: 18px;
      background: linear-gradient(145deg, #182032, #0d121f);
      border: 1px solid rgba(255, 255, 255, 0.14);
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 10px 20px rgba(0, 0, 0, 0.4);
    }
    .logo-svg {
      width: 40px;
      height: 40px;
    }
    /* Status pill badge */
    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      padding: 0.35rem 0.85rem;
      border-radius: 9999px;
      font-size: 0.78rem;
      font-weight: 600;
      letter-spacing: 0.02em;
      margin-bottom: 1.25rem;
      background: ${isSuccess ? 'rgba(34, 197, 94, 0.12)' : 'rgba(239, 68, 68, 0.12)'};
      border: 1px solid ${isSuccess ? 'rgba(34, 197, 94, 0.28)' : 'rgba(239, 68, 68, 0.28)'};
      color: ${isSuccess ? '#4ade80' : '#f87171'};
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background-color: ${isSuccess ? '#22c55e' : '#ef4444'};
      box-shadow: 0 0 8px ${isSuccess ? '#22c55e' : '#ef4444'};
      animation: pulseDot 2s infinite;
    }
    @keyframes pulseDot {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.85); }
    }
    h1 {
      font-size: 1.6rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #ffffff;
      margin-bottom: 0.6rem;
    }
    .subtitle {
      color: #94a3b8;
      font-size: 0.92rem;
      line-height: 1.55;
      margin-bottom: 2rem;
    }
    /* Action Button */
    .btn-launch {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.6rem;
      width: 100%;
      padding: 0.85rem 1.25rem;
      background: linear-gradient(135deg, #4f46e5 0%, #6366f1 50%, #7c3aed 100%);
      color: #ffffff;
      border: none;
      border-radius: 12px;
      font-size: 0.92rem;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      box-shadow: 0 4px 16px rgba(79, 70, 229, 0.35), 0 0 0 1px rgba(255, 255, 255, 0.1) inset;
      transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
    }
    .btn-launch:hover {
      background: linear-gradient(135deg, #4338ca 0%, #4f46e5 50%, #6d28d9 100%);
      box-shadow: 0 6px 22px rgba(79, 70, 229, 0.5), 0 0 0 1px rgba(255, 255, 255, 0.15) inset;
      transform: translateY(-1px);
    }
    .btn-launch:active {
      transform: translateY(1px);
      box-shadow: 0 2px 8px rgba(79, 70, 229, 0.3);
    }
    /* Helper information */
    .helper-box {
      margin-top: 1.75rem;
      padding-top: 1.5rem;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
      text-align: center;
    }
    .helper-text {
      color: #64748b;
      font-size: 0.82rem;
      line-height: 1.55;
    }
    .helper-text strong {
      color: #cbd5e1;
      font-weight: 600;
    }
    .footer-note {
      margin-top: 1.25rem;
      font-size: 0.78rem;
      color: #475569;
    }
  </style>
</head>
<body>
  <div class="glow-top"></div>
  <div class="glow-bottom"></div>

  <div class="auth-card">
    <div class="logo-container">
      <div class="logo-glow"></div>
      <div class="logo-icon">
        <svg class="logo-svg" viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="g1" x1="4" y1="4" x2="36" y2="36" gradientUnits="userSpaceOnUse">
              <stop stop-color="#38bdf8"/>
              <stop offset="0.5" stop-color="#818cf8"/>
              <stop offset="1" stop-color="#c084fc"/>
            </linearGradient>
            <linearGradient id="g2" x1="10" y1="12" x2="30" y2="28" gradientUnits="userSpaceOnUse">
              <stop stop-color="#60a5fa"/>
              <stop offset="1" stop-color="#a855f7"/>
            </linearGradient>
          </defs>
          <path d="M20 4L34 12V28L20 36L6 28V12L20 4Z" stroke="url(#g1)" stroke-width="2.5" stroke-linejoin="round"/>
          <path d="M20 12L28 17V27L20 32L12 27V17L20 12Z" fill="url(#g2)" fill-opacity="0.35" stroke="url(#g1)" stroke-width="2"/>
          <circle cx="20" cy="22" r="3.5" fill="#ffffff" filter="drop-shadow(0 0 6px #818cf8)"/>
        </svg>
      </div>
    </div>

    <div class="status-badge">
      <span class="status-dot"></span>
      <span>${isSuccess ? 'Email Verified Successfully' : 'Verification Notice'}</span>
    </div>

    <h1>${title}</h1>
    <p class="subtitle">${message}</p>

    ${isSuccess ? `
    <button id="launchBtn" class="btn-launch" onclick="launchApp()">
      <span>Open Gravitron IDE</span>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
        <polyline points="15 3 21 3 21 9"></polyline>
        <line x1="10" y1="14" x2="21" y2="3"></line>
      </svg>
    </button>

    <div class="helper-box">
      <p class="helper-text">
        A browser pop-up prompt should appear asking to open <strong>Gravitron IDE</strong>.<br>
        Click <strong>Open</strong> in the prompt to continue directly to your workspace.
      </p>
      <p class="footer-note">You can safely close this browser window once the application launches.</p>
    </div>

    <script>
      const deepLink = 'gravitron://auth/callback?token=' + encodeURIComponent('${currentToken || ''}') + '&verified=true';
      function launchApp() {
        window.location.href = deepLink;
      }
      // Auto-trigger browser launch prompt
      setTimeout(launchApp, 500);
    </script>
    ` : `
    <div class="helper-box">
      <p class="helper-text">
        If you have already verified this account, return to the <strong>Gravitron IDE</strong> desktop application and sign in with your email and password.
      </p>
    </div>
    `}
  </div>
</body>
</html>`;

  if (!token) {
    reply.type('text/html').status(400);
    return renderHtml(
      'Verification Link Invalid',
      'No verification token was provided in the link. Please check your email and try again.',
      false
    );
  }

  try {
    const authServiceUrl = process.env.AUTH_SERVICE_URL || 'http://localhost:3001';
    const verifyRes = await fetch(`${authServiceUrl}/auth.v1.AuthService/VerifyEmail`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
      },
      body: JSON.stringify({ token }),
    });

    if (verifyRes.ok) {
      reply.type('text/html').status(200);
      return renderHtml(
        'Welcome to Gravitron IDE',
        'Your email has been verified. Launching the desktop application...',
        true,
        token
      );
    }

    const errJson = await verifyRes.json().catch(() => ({}));
    const message = (errJson as any)?.message || 'Invalid or expired verification link.';
    reply.type('text/html').status(400);
    return renderHtml(
      'Verification Notice',
      message.includes('expired') || message.includes('Invalid')
        ? 'This verification link is invalid or has already been used. If your account is active, please sign in via Gravitron IDE.'
        : message,
      false
    );
  } catch (err) {
    reply.type('text/html').status(500);
    return renderHtml(
      'Verification Error',
      'The authentication service is temporarily unavailable. Please try again shortly.',
      false
    );
  }
});

fastify.register(httpProxy, {
  upstream: process.env.ORGANIZATION_SERVICE_URL || 'http://localhost:3002',
  prefix: '/organization.v1.OrganizationService',
  rewritePrefix: '/organization.v1.OrganizationService',
  preHandler: authenticateAndInjectS2S,
});

fastify.register(httpProxy, {
  upstream: process.env.WORKSPACE_SERVICE_URL || 'http://localhost:3003',
  prefix: '/workspace.v1.WorkspaceService',
  rewritePrefix: '/workspace.v1.WorkspaceService',
  preHandler: authenticateAndInjectS2S,
});

fastify.register(httpProxy, {
  upstream: process.env.ORGANIZATION_SERVICE_URL || 'http://localhost:3002',
  prefix: '/api/v1/organization',
  rewritePrefix: '/api/v1/organization',
  preHandler: authenticateAndInjectS2S,
});

fastify.register(httpProxy, {
  upstream: process.env.WORKSPACE_SERVICE_URL || 'http://localhost:3003',
  prefix: '/api/v1/workspace',
  rewritePrefix: '/api/v1/workspace',
  preHandler: authenticateAndInjectS2S,
});

fastify.register(httpProxy, {
  upstream: process.env.ORCHESTRATOR_SERVICE_URL || 'http://localhost:3004',
  prefix: '/orchestrator.v1.OrchestratorService',
  rewritePrefix: '/orchestrator.v1.OrchestratorService',
  preHandler: authenticateAndInjectS2S,
});

fastify.register(httpProxy, {
  upstream: process.env.ORCHESTRATOR_SERVICE_URL || 'http://localhost:3004',
  prefix: '/api/v1/orchestrator',
  rewritePrefix: '/api/v1/orchestrator',
  preHandler: authenticateAndInjectS2S,
});

// ---------------------------------------------------------------------------
// Agent delegation issuance (Gateway = sole trusted issuer).
//
// The Gateway is the ONLY service that possesses GATEWAY_PRIVATE_KEY. The
// Orchestrator authorizes executions; the Gateway mints the execution-bound
// delegation token. No downstream worker, execution service, or intelligence
// worker ever holds a signing private key.
// ---------------------------------------------------------------------------

const orchestratorUrl = () => process.env.ORCHESTRATOR_SERVICE_URL || 'http://localhost:3004';
const workerUrl = () => process.env.WORKER_AI_URL || 'http://localhost:3005';
const authServiceBaseUrl = () => process.env.AUTH_SERVICE_URL || 'http://localhost:3001';

async function fetchAuthoritativeEntitlements(
  s2sToken: string,
  externalBearerToken?: string
) {
  const res = await fetch(`${authServiceBaseUrl()}/api/v1/auth/entitlements`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${s2sToken}`,
      ...(externalBearerToken ? { 'X-External-Authorization': `Bearer ${externalBearerToken}` } : {}),
    },
  });
  if (!res.ok) {
    throw new Error(`Account entitlement lookup failed (${res.status})`);
  }
  const raw = (await res.json()) as any;
  const resolved = resolveCloudEntitlements(raw.tier, raw.subscriptionStatus);
  return {
    accountId: raw.accountId,
    orgId: raw.orgId,
    email: raw.email,
    plan: resolved.effectivePlan,
    subscriptionStatus: resolved.status,
    quotas: {
      maxWorkspaces: raw.maxWorkspaces ?? 3,
      maxAgentTokens: raw.maxAgentTokens ?? 100000,
      tokensUsed: raw.tokensUsed ?? 0,
      resetAt: raw.resetAt,
    },
    byokAllowed: true,
    permittedCloudModels: resolved.permittedCloudModels,
    cloudModels: resolved.cloudModels,
    fetchedAt: Date.now(),
  };
}

// Authoritative Account Subscription & Cloud Model Entitlements
fastify.get(
  '/api/v1/account/entitlements',
  { preHandler: authenticateAndInjectS2S },
  async (request: FastifyRequest, reply: FastifyReply) => {
    const s2sToken = (request.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const externalBearerToken = (request as any).externalContext?.externalBearerToken;
    const logCtx = (request as any).logCtx || {
      trace_id: 'none',
      span_id: 'none',
      request_id: request.id,
    };
    try {
      const entitlements = await fetchAuthoritativeEntitlements(s2sToken, externalBearerToken);
      return reply.send(entitlements);
    } catch (err: any) {
      logger.error(logCtx, `Entitlement lookup failed: ${err.message}`);
      return reply.status(502).send({ error: 'Account entitlement service unavailable' });
    }
  }
);

interface ExecutionAuthorization {
  executionId: string;
  userId: string;
  orgId: string;
  scope: string;
}

async function authorizeExecution(
  s2sToken: string,
  body: { workspaceId: string; orgId?: string; prompt?: string; command?: string }
): Promise<ExecutionAuthorization> {
  const res = await fetch(`${orchestratorUrl()}/api/v1/orchestrator/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${s2sToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Orchestrator authorization failed (${res.status})`);
  }
  return res.json() as Promise<ExecutionAuthorization>;
}

async function mintAgentDelegation(authz: ExecutionAuthorization): Promise<string> {
  return gatewayIssuer.mintDelegation(
    {
      userId: authz.userId,
      orgId: authz.orgId,
      executionId: authz.executionId,
      scope: authz.scope,
    },
    'worker-ai',
    '15m'
  );
}

// Server-side execution entry point. The delegation token is consumed
// internally and is NEVER returned to the client.
fastify.post(
  '/api/v1/agent/executions',
  { preHandler: authenticateAndInjectS2S },
  async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body || {}) as any;
    const workspaceId = body.workspaceId;
    if (!workspaceId || typeof workspaceId !== 'string') {
      return reply.status(400).send({ error: 'workspaceId is required' });
    }

    const s2sToken = (request.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const logCtx = (request as any).logCtx || {
      trace_id: 'none',
      span_id: 'none',
      request_id: request.id,
    };

    try {
      const authz = await authorizeExecution(s2sToken, {
        workspaceId,
        orgId: body.orgId,
        prompt: body.prompt,
        command: body.command,
      });

      const delegation = await mintAgentDelegation(authz);

      const workerRes = await fetch(`${workerUrl()}/api/v1/worker/execute`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${delegation}`,
        },
        body: JSON.stringify({
          executionId: authz.executionId,
          workspaceId,
          prompt: body.prompt,
          command: body.command,
        }),
      });

      const workerText = await workerRes.text();
      if (!workerRes.ok) {
        throw new Error(`Worker execution failed (${workerRes.status})`);
      }

      let workerResponse: unknown;
      try {
        workerResponse = workerText ? JSON.parse(workerText) : {};
      } catch {
        workerResponse = { message: workerText };
      }

      return reply.send({ executionId: authz.executionId, workerResponse });
    } catch (err: any) {
      logger.error(logCtx, `Agent execution failed: ${err.message}`);
      return reply.status(502).send({ error: 'Agent execution failed' });
    }
  }
);

// Authenticated public-key discovery for desktop execution hosts.
// Allows packaged desktop clients to verify Gateway-signed ES256 delegations
// locally without baking or configuring INTERNAL_PUBLIC_KEY on end-user machines.
fastify.get(
  '/api/v1/agent/delegation-key',
  { preHandler: authenticateAndInjectS2S },
  async (_request: FastifyRequest, reply: FastifyReply) => {
    if (!gatewayPublicPem) {
      return reply.status(503).send({ error: 'Delegation verification key not initialized' });
    }
    return reply.send({
      publicKey: gatewayPublicPem,
      algorithm: 'ES256',
      issuer: 'ag-internal-gateway',
      audience: 'worker-ai',
    });
  }
);

// Desktop & trusted execution-host exchange. Authenticates via the signed-in
// user's verified external JWT (exchanged server-side into an internal S2S
// authorization request). If an optional X-Agent-Host-Token header is provided,
// it must match the configured AGENT_HOST_SECRET; packaged desktop clients
// omit the server-only host secret and authenticate via the user session JWT.
// The renderer/frontend must never receive or forward a raw delegation token.
fastify.post(
  '/api/v1/agent/delegations',
  { preHandler: authenticateAndInjectS2S },
  async (request: FastifyRequest, reply: FastifyReply) => {
    const externalContext = (request as any).externalContext as
      | { userId?: string; orgId?: string }
      | undefined;
    if (!externalContext?.userId) {
      return reply.status(401).send({ error: 'Authenticated user session required' });
    }

    const hostToken = request.headers['x-agent-host-token'];
    const expectedHostSecret = process.env.AGENT_HOST_SECRET || agentHostSecret;
    if (hostToken !== undefined && !isValidAgentHostToken(hostToken, expectedHostSecret)) {
      return reply.status(403).send({ error: 'Not an authorized agent execution host' });
    }

    const body = (request.body || {}) as any;
    const workspaceId = body.workspaceId;
    if (!workspaceId || typeof workspaceId !== 'string') {
      return reply.status(400).send({ error: 'workspaceId is required' });
    }

    const s2sToken = (request.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const logCtx = (request as any).logCtx || {
      trace_id: 'none',
      span_id: 'none',
      request_id: request.id,
    };

    try {
      // Gravitron does not enforce Gravitron subscription tiers on external models.
      // Model execution is authorized by authenticated Gravitron identity + workspace RBAC,
      // while actual provider credentials are validated directly against the user's connected provider.
      const authz = await authorizeExecution(s2sToken, { workspaceId, orgId: body.orgId });
      const delegation = await mintAgentDelegation(authz);

      return reply.send({
        delegation,
        executionId: authz.executionId,
        userId: authz.userId,
        orgId: authz.orgId,
        scope: authz.scope,
      });
    } catch (err: any) {
      logger.error(logCtx, `Delegation issuance failed: ${err.message}`);
      return reply.status(502).send({ error: 'Delegation issuance failed' });
    }
  }
);

// ---------------------------------------------------------------------------
// M10: Cross-Tenant Agent Delegation, Explicit Consent, Revocation & Audit
// ---------------------------------------------------------------------------
interface CrossTenantConsentRecord {
  consentId: string;
  grantorOrgId: string;
  granteeOrgId: string;
  targetWorkspaceId: string;
  allowedScopes: string[];
  grantedByUserId: string;
  expiresAt: number;
  revokedAt?: number;
  createdAt: number;
}

interface CrossTenantAuditRecord {
  auditId: string;
  delegationId: string;
  executionId: string;
  sourceOrgId: string;
  sourceUserId: string;
  targetOrgId: string;
  targetWorkspaceId: string;
  consentId: string;
  scopes: string[];
  status: 'issued' | 'verified' | 'rejected' | 'revoked' | 'expired';
  reason?: string;
  timestamp: number;
}

const crossTenantConsents = new Map<string, CrossTenantConsentRecord>();
const revokedCrossTenantDelegations = new Set<string>();
const crossTenantAuditLog: CrossTenantAuditRecord[] = [];

function recordCrossTenantAudit(entry: Omit<CrossTenantAuditRecord, 'auditId' | 'timestamp'>): void {
  crossTenantAuditLog.push({
    ...entry,
    auditId: crypto.randomUUID(),
    timestamp: Date.now(),
  });
  if (crossTenantAuditLog.length > 500) {
    crossTenantAuditLog.splice(0, crossTenantAuditLog.length - 500);
  }
}

// 1. Receiving organization grants explicit consent for a source organization
fastify.post(
  '/api/v1/agent/cross-tenant/consents',
  { preHandler: authenticateAndInjectS2S },
  async (request: FastifyRequest, reply: FastifyReply) => {
    const ext = (request as any).externalContext as { userId: string; orgId: string };
    const body = (request.body || {}) as {
      granteeOrgId?: string;
      targetWorkspaceId?: string;
      allowedScopes?: string[];
      ttlSeconds?: number;
    };

    if (!ext?.orgId || !ext?.userId) {
      return reply.status(401).send({ error: 'Authenticated organization context required' });
    }
    if (!body.granteeOrgId || !body.targetWorkspaceId || !Array.isArray(body.allowedScopes) || body.allowedScopes.length === 0) {
      return reply.status(400).send({
        error: 'granteeOrgId, targetWorkspaceId, and non-empty allowedScopes are required',
      });
    }
    if (body.granteeOrgId === ext.orgId) {
      return reply.status(400).send({ error: 'granteeOrgId must differ from grantor orgId' });
    }

    const ttlMs = Math.min(86_400_000, Math.max(30_000, (body.ttlSeconds ?? 3600) * 1000));
    const now = Date.now();
    const consent: CrossTenantConsentRecord = {
      consentId: crypto.randomUUID(),
      grantorOrgId: ext.orgId,
      granteeOrgId: body.granteeOrgId,
      targetWorkspaceId: body.targetWorkspaceId,
      allowedScopes: Array.from(new Set(body.allowedScopes.filter((s) => typeof s === 'string' && s.trim().length > 0))),
      grantedByUserId: ext.userId,
      expiresAt: now + ttlMs,
      createdAt: now,
    };
    crossTenantConsents.set(consent.consentId, consent);
    return reply.status(201).send(consent);
  }
);

// 2. Receiving organization revokes an existing consent
fastify.post(
  '/api/v1/agent/cross-tenant/consents/:consentId/revoke',
  { preHandler: authenticateAndInjectS2S },
  async (request: FastifyRequest, reply: FastifyReply) => {
    const ext = (request as any).externalContext as { userId: string; orgId: string };
    const { consentId } = request.params as { consentId: string };
    const consent = crossTenantConsents.get(consentId);
    if (!consent) {
      return reply.status(404).send({ error: 'Consent grant not found' });
    }
    if (consent.grantorOrgId !== ext.orgId) {
      return reply.status(403).send({ error: 'Only the grantor organization may revoke consent' });
    }
    consent.revokedAt = Date.now();
    return reply.send({ revoked: true, consentId, revokedAt: consent.revokedAt });
  }
);

// 3. Delegating organization requests a short-lived, scope-restricted cross-tenant token
fastify.post(
  '/api/v1/agent/cross-tenant/delegations',
  { preHandler: authenticateAndInjectS2S },
  async (request: FastifyRequest, reply: FastifyReply) => {
    const ext = (request as any).externalContext as { userId: string; orgId: string };
    const body = (request.body || {}) as {
      targetOrgId?: string;
      targetWorkspaceId?: string;
      consentId?: string;
      requestedScopes?: string[];
      purpose?: string;
      ttlSeconds?: number;
    };

    if (!body.targetOrgId || !body.targetWorkspaceId || !body.consentId || !Array.isArray(body.requestedScopes) || body.requestedScopes.length === 0) {
      return reply.status(400).send({
        error: 'targetOrgId, targetWorkspaceId, consentId, and requestedScopes are required',
      });
    }

    const consent = crossTenantConsents.get(body.consentId);
    const executionId = crypto.randomUUID();
    const delegationId = crypto.randomUUID();

    if (!consent) {
      recordCrossTenantAudit({
        delegationId,
        executionId,
        sourceOrgId: ext.orgId,
        sourceUserId: ext.userId,
        targetOrgId: body.targetOrgId,
        targetWorkspaceId: body.targetWorkspaceId,
        consentId: body.consentId,
        scopes: body.requestedScopes,
        status: 'rejected',
        reason: 'Missing consent grant',
      });
      return reply.status(403).send({ error: 'Cross-tenant delegation requires valid receiving-tenant consent' });
    }

    if (consent.revokedAt) {
      recordCrossTenantAudit({
        delegationId,
        executionId,
        sourceOrgId: ext.orgId,
        sourceUserId: ext.userId,
        targetOrgId: body.targetOrgId,
        targetWorkspaceId: body.targetWorkspaceId,
        consentId: body.consentId,
        scopes: body.requestedScopes,
        status: 'revoked',
        reason: 'Consent grant has been revoked',
      });
      return reply.status(403).send({ error: 'Cross-tenant consent has been revoked' });
    }

    if (Date.now() > consent.expiresAt) {
      recordCrossTenantAudit({
        delegationId,
        executionId,
        sourceOrgId: ext.orgId,
        sourceUserId: ext.userId,
        targetOrgId: body.targetOrgId,
        targetWorkspaceId: body.targetWorkspaceId,
        consentId: body.consentId,
        scopes: body.requestedScopes,
        status: 'expired',
        reason: 'Consent grant expired',
      });
      return reply.status(403).send({ error: 'Cross-tenant consent has expired' });
    }

    if (
      consent.grantorOrgId !== body.targetOrgId ||
      consent.granteeOrgId !== ext.orgId ||
      consent.targetWorkspaceId !== body.targetWorkspaceId
    ) {
      recordCrossTenantAudit({
        delegationId,
        executionId,
        sourceOrgId: ext.orgId,
        sourceUserId: ext.userId,
        targetOrgId: body.targetOrgId,
        targetWorkspaceId: body.targetWorkspaceId,
        consentId: body.consentId,
        scopes: body.requestedScopes,
        status: 'rejected',
        reason: 'Tenant or workspace mismatch with consent grant',
      });
      return reply.status(403).send({ error: 'Cross-tenant consent does not authorize this org or workspace' });
    }

    const disallowed = body.requestedScopes.filter((s) => !consent.allowedScopes.includes(s));
    if (disallowed.length > 0) {
      recordCrossTenantAudit({
        delegationId,
        executionId,
        sourceOrgId: ext.orgId,
        sourceUserId: ext.userId,
        targetOrgId: body.targetOrgId,
        targetWorkspaceId: body.targetWorkspaceId,
        consentId: body.consentId,
        scopes: body.requestedScopes,
        status: 'rejected',
        reason: `Scope escalation rejected: ${disallowed.join(', ')}`,
      });
      return reply.status(403).send({
        error: `Requested scope(s) exceed consent grant: ${disallowed.join(', ')}`,
      });
    }

    const ttlSeconds = Math.min(300, Math.max(15, body.ttlSeconds ?? 120));
    const token = await gatewayIssuer.mintCrossTenantDelegation(
      {
        sourceUserId: ext.userId,
        sourceOrgId: ext.orgId,
        targetOrgId: body.targetOrgId,
        targetWorkspaceId: body.targetWorkspaceId,
        consentId: consent.consentId,
        executionId,
        scopes: body.requestedScopes,
        delegationId,
      },
      'worker-ai',
      `${ttlSeconds}s`
    );

    recordCrossTenantAudit({
      delegationId,
      executionId,
      sourceOrgId: ext.orgId,
      sourceUserId: ext.userId,
      targetOrgId: body.targetOrgId,
      targetWorkspaceId: body.targetWorkspaceId,
      consentId: consent.consentId,
      scopes: body.requestedScopes,
      status: 'issued',
    });

    return reply.send({
      delegation: token,
      delegationId,
      executionId,
      consentId: consent.consentId,
      sourceOrgId: ext.orgId,
      targetOrgId: body.targetOrgId,
      targetWorkspaceId: body.targetWorkspaceId,
      scopes: body.requestedScopes,
      expiresInSeconds: ttlSeconds,
    });
  }
);

// 4. Revoke an individual cross-tenant delegation token by jti
fastify.post(
  '/api/v1/agent/cross-tenant/delegations/:delegationId/revoke',
  { preHandler: authenticateAndInjectS2S },
  async (request: FastifyRequest, reply: FastifyReply) => {
    const ext = (request as any).externalContext as { userId: string; orgId: string };
    const { delegationId } = request.params as { delegationId: string };
    const issued = crossTenantAuditLog.find(
      (a) => a.delegationId === delegationId && a.status === 'issued'
    );
    if (!issued) {
      return reply.status(404).send({ error: 'Delegation not found' });
    }
    if (issued.sourceOrgId !== ext.orgId && issued.targetOrgId !== ext.orgId) {
      return reply.status(403).send({ error: 'Not authorized to revoke this delegation' });
    }
    revokedCrossTenantDelegations.add(delegationId);
    recordCrossTenantAudit({
      delegationId,
      executionId: issued.executionId,
      sourceOrgId: issued.sourceOrgId,
      sourceUserId: issued.sourceUserId,
      targetOrgId: issued.targetOrgId,
      targetWorkspaceId: issued.targetWorkspaceId,
      consentId: issued.consentId,
      scopes: issued.scopes,
      status: 'revoked',
      reason: `Revoked by org ${ext.orgId}`,
    });
    return reply.send({ revoked: true, delegationId });
  }
);

// 5. Check revocation status (called by downstream workers / tests)
fastify.get(
  '/api/v1/agent/cross-tenant/status/:delegationId',
  async (request: FastifyRequest, reply: FastifyReply) => {
    const { delegationId } = request.params as { delegationId: string };
    const consentId = (request.query as any)?.consentId as string | undefined;
    const consent = consentId ? crossTenantConsents.get(consentId) : undefined;
    const revoked =
      revokedCrossTenantDelegations.has(delegationId) || Boolean(consent?.revokedAt);
    return reply.send({ delegationId, revoked });
  }
);

// 6. Org-scoped audit trail (never exposes raw tokens or unrelated tenants)
fastify.get(
  '/api/v1/agent/cross-tenant/audit',
  { preHandler: authenticateAndInjectS2S },
  async (request: FastifyRequest, reply: FastifyReply) => {
    const ext = (request as any).externalContext as { userId: string; orgId: string };
    const requestedOrgId = (request.query as any)?.orgId as string | undefined;
    if (requestedOrgId && requestedOrgId !== ext.orgId) {
      return reply.status(403).send({ error: 'Cannot inspect audit log of another organization' });
    }
    const entries = crossTenantAuditLog.filter(
      (a) => a.sourceOrgId === ext.orgId || a.targetOrgId === ext.orgId
    );
    return reply.send({ entries });
  }
);

// Error Handler mapping to RFC 7807
fastify.setErrorHandler((error, request: FastifyRequest, reply: FastifyReply) => {
  const logCtx = (request as any).logCtx || {
    request_id: request.id,
    trace_id: 'unknown',
    span_id: 'unknown',
  };

  if (error instanceof AGError) {
    logger.error({ ...logCtx, error_code: error.code }, error.message, error);
    reply.status(error.httpStatus).send(error.toRFC7807(request.url));
    return;
  }

  logger.error(logCtx, 'Unhandled Internal Error', error);
  reply.status(500).send({
    type: 'https://ag-ide.local/errors/INTERNAL',
    title: 'INTERNAL',
    status: 500,
    detail: 'Internal Server Error',
    instance: request.url,
  });
});

/**
 * Initializes the Gateway's trust material: the sole issuer private key and
 * the external auth JWKS. Exported for testability.
 */
async function initializeTrustMaterial(): Promise<{
  issuer: S2SIssuer;
  publicKeyPem: string;
  jwks: ReturnType<typeof createRemoteJWKSet>;
  authIssuer: string;
  authAudience: string;
}> {
  const gatewayPrivateKeyStr = process.env.GATEWAY_PRIVATE_KEY;
  if (!gatewayPrivateKeyStr) {
    throw new Error(
      'GATEWAY_PRIVATE_KEY is missing from environment. Cannot instantiate S2SIssuer.'
    );
  }
  const normalizedPrivatePem = gatewayPrivateKeyStr.replace(/\\n/g, '\n').trim();
  const privateKey = await importPKCS8(normalizedPrivatePem, 'ES256');
  const issuer = new S2SIssuer(privateKey);
  const publicKeyPem = createPublicKey(
    createPrivateKey({ key: normalizedPrivatePem, format: 'pem' })
  ).export({ type: 'spki', format: 'pem' }) as string;

  const authJwksUrl =
    process.env.AUTH_JWKS_URL ||
    (process.env.AUTH_SERVICE_URL
      ? `${process.env.AUTH_SERVICE_URL.replace(/\/+$/, '')}/.well-known/jwks.json`
      : 'http://localhost:3001/.well-known/jwks.json');
  const jwks = createRemoteJWKSet(new URL(authJwksUrl), {
    cacheMaxAge: 3600000,
  });

  let configuredAuthIssuer = 'https://auth.ag-ide.local';
  let configuredAuthAudience = 'ag-ide-platform';
  if (process.env.AUTH_ISSUER) configuredAuthIssuer = process.env.AUTH_ISSUER;
  if (process.env.AUTH_AUDIENCE) configuredAuthAudience = process.env.AUTH_AUDIENCE;

  return {
    issuer,
    publicKeyPem,
    jwks,
    authIssuer: configuredAuthIssuer,
    authAudience: configuredAuthAudience,
  };
}

const start = async () => {
  try {
    const trust = await initializeTrustMaterial();
    gatewayIssuer = trust.issuer;
    gatewayPublicPem = trust.publicKeyPem;
    externalJWKS = trust.jwks;
    authIssuer = trust.authIssuer;
    authAudience = trust.authAudience;

    await fastify.listen({ port: config.PORT, host: '0.0.0.0' });
    console.log(`Gateway listening on port ${config.PORT}`);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
};

/**
 * Testable entry point: constructs the Gateway app with trust material
 * WITHOUT binding a port, enabling direct injection tests.
 */
export async function buildGateway(options?: {
  rateLimiter?: RateLimiter;
}): Promise<typeof fastify> {
  if (options?.rateLimiter) {
    rateLimiter = options.rateLimiter;
  }
  const trust = await initializeTrustMaterial();
  gatewayIssuer = trust.issuer;
  gatewayPublicPem = trust.publicKeyPem;
  externalJWKS = trust.jwks;
  authIssuer = trust.authIssuer;
  authAudience = trust.authAudience;
  await fastify.ready();
  return fastify;
}

if (process.env.NODE_ENV !== 'test') {
  start();
}
