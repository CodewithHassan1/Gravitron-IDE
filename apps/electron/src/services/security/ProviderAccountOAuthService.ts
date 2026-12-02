import * as http from 'http';
import * as crypto from 'crypto';
import { shell } from 'electron';
import type {
  CloudProviderId,
  ProviderAuthMethod,
  ProviderConnectionInfo,
  SubscriptionOrigin,
} from '@ag/protocol';
import { WindowService } from '../WindowService';
import { ConfigService } from '../ConfigService';
import { SecureCredentialStore, SUPPORTED_PROVIDERS } from './SecureCredentialStore';
import {
  resolveGoogleSubscriptionEntitlement,
  resolveOpenAISubscriptionEntitlement,
} from './ProviderSubscriptionMatrix';

export interface ProviderOAuthConnectOptions {
  providerType: CloudProviderId;
  authMethod?: ProviderAuthMethod;
  projectId?: string;
  gatewayUrl?: string;
  timeoutMs?: number;
  // Optional overrides primarily used by integration/unit tests
  clientId?: string;
  discoveryUrl?: string;
  apiBaseUrl?: string;
  linkedBillingOAuthUrl?: string;
  openExternal?: (url: string) => Promise<void>;
  /** Optional entitlement override only for controlled integration tests */
  partnerHint?: SubscriptionOrigin;
  planHint?: string;
}

interface LoopbackAuthCallbackResult {
  code?: string;
  state?: string;
  redirectUri: string;
  error?: string;
  errorDescription?: string;
  cancelled?: boolean;
}

interface ActiveOAuthFlow {
  providerType: CloudProviderId;
  cancel: (reason: string) => void;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderOAuthPage(title: string, message: string, ok: boolean): string {
  const accent = ok ? '#10b981' : '#f59e0b';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)} — Gravitron IDE</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #070912; color: #e4e4e7; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { max-width: 480px; padding: 28px; border-radius: 14px; background: #0f1324; border: 1px solid rgba(255,255,255,0.1); text-align: center; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: ${accent}; border: 1px solid ${accent}; margin-bottom: 14px; }
    h1 { font-size: 18px; margin: 0 0 10px; }
    p { font-size: 13px; color: #a1a1aa; line-height: 1.5; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${ok ? 'Authorization Received' : 'Authorization Notice'}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

function decodeJwtPayload(jwt?: string): Record<string, any> | null {
  if (!jwt || typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, any>;
  } catch {
    return null;
  }
}

function isAllowedAuthorizationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') return true;
    // Allow local loopback HTTP only for controlled automated test OIDC servers
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class ProviderAccountOAuthService {
  private activeFlow: ActiveOAuthFlow | null = null;

  constructor(
    private credentialStore: SecureCredentialStore,
    private windowService?: WindowService,
    private configService?: ConfigService
  ) {}

  public cancelActiveFlow(reason = 'Sign-in cancelled by user.'): { cancelled: boolean } {
    const flow = this.activeFlow;
    if (!flow) return { cancelled: false };
    this.activeFlow = null;
    flow.cancel(reason);
    return { cancelled: true };
  }

  private focusMainWindow(): void {
    try {
      const win = this.windowService?.getMainWindow();
      if (win) {
        if (win.isMinimized()) win.restore();
        win.focus();
      }
    } catch {
      // Ignore focus errors in headless/test runs
    }
  }

  private createPkcePair(): { codeVerifier: string; codeChallenge: string; state: string } {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = crypto.randomBytes(24).toString('hex');
    return { codeVerifier, codeChallenge, state };
  }

  private async runLoopbackAuthorization(params: {
    providerType: CloudProviderId;
    providerLabel: string;
    timeoutMs: number;
    expectedState: string;
    buildAuthorizeUrl: (redirectUri: string) => string;
    openExternal?: (url: string) => Promise<void>;
  }): Promise<LoopbackAuthCallbackResult> {
    this.cancelActiveFlow('Superseded by a new provider connection attempt.');

    return await new Promise<LoopbackAuthCallbackResult>((resolve) => {
      let settled = false;
      let port = 0;

      const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
        if (reqUrl.pathname !== '/callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }

        const oauthError = reqUrl.searchParams.get('error');
        const errorDescription = reqUrl.searchParams.get('error_description') || undefined;
        const code = reqUrl.searchParams.get('code') || undefined;
        const state = reqUrl.searchParams.get('state') || undefined;
        const redirectUri = `http://127.0.0.1:${port}/callback`;

        if (oauthError) {
          const cancelled = oauthError === 'access_denied';
          const msg = errorDescription || (cancelled ? `${params.providerLabel} sign-in was cancelled.` : `${params.providerLabel} error: ${oauthError}`);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderOAuthPage(`${params.providerLabel} Sign-In Not Completed`, msg, false));
          this.focusMainWindow();
          finish({ redirectUri, error: msg, errorDescription, cancelled });
          return;
        }

        if (!code || !state || state !== params.expectedState) {
          const msg = 'Invalid or mismatched OAuth state parameter.';
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderOAuthPage('OAuth State Rejected', msg, false));
          this.focusMainWindow();
          finish({ redirectUri, error: msg });
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderOAuthPage(
            `${params.providerLabel} Connected`,
            'Return to Gravitron IDE to verify your subscription and authorized models.',
            true
          )
        );
        this.focusMainWindow();
        finish({ code, state, redirectUri });
      });

      const timer = setTimeout(() => {
        finish({
          redirectUri: `http://127.0.0.1:${port}/callback`,
          error: `${params.providerLabel} browser sign-in timed out. Please try again.`,
          cancelled: true,
        });
      }, params.timeoutMs);

      const finish = (result: LoopbackAuthCallbackResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.activeFlow?.providerType === params.providerType) {
          this.activeFlow = null;
        }
        try {
          server.close();
        } catch {
          // Ignore server close errors
        }
        resolve(result);
      };

      this.activeFlow = {
        providerType: params.providerType,
        cancel: (reason: string) =>
          finish({
            redirectUri: `http://127.0.0.1:${port}/callback`,
            error: reason,
            cancelled: true,
          }),
      };

      server.on('error', (err) => {
        finish({
          redirectUri: '',
          error: `Failed to start loopback OAuth server: ${err.message}`,
        });
      });

      server.listen(0, '127.0.0.1', async () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          finish({ redirectUri: '', error: 'Failed to bind loopback callback port.' });
          return;
        }
        port = addr.port;
        const redirectUri = `http://127.0.0.1:${port}/callback`;
        const authUrl = params.buildAuthorizeUrl(redirectUri);

        if (!isAllowedAuthorizationUrl(authUrl)) {
          finish({ redirectUri, error: 'Refused insecure authorization URL.' });
          return;
        }

        try {
          const opener = params.openExternal || ((u: string) => shell.openExternal(u));
          await opener(authUrl);
        } catch (err: any) {
          finish({
            redirectUri,
            error: err?.message || `Failed to open browser for ${params.providerLabel}.`,
          });
        }
      });
    });
  }

  public async connectProviderWithOAuth(
    options: ProviderOAuthConnectOptions
  ): Promise<ProviderConnectionInfo> {
    if (options.providerType === 'openai') {
      return this.connectOpenAIChatGPT(options);
    }
    if (options.providerType === 'gemini') {
      return this.connectGoogleAI(options);
    }
    return this.connectAnthropic(options);
  }

  public async connectOpenAIChatGPT(
    options: ProviderOAuthConnectOptions
  ): Promise<ProviderConnectionInfo> {
    const clientId = (options.clientId || process.env.OPENAI_CHATGPT_OAUTH_CLIENT_ID || '').trim();
    if (!clientId) {
      const subscription = resolveOpenAISubscriptionEntitlement({
        planType: options.planHint || 'plus',
        active: true,
        executionPermitted: false,
      });
      return this.credentialStore.saveOAuthConnection({
        providerType: 'openai',
        status: 'unsupported_subscription_auth',
        authMethod: 'chatgpt_oauth',
        accessLayer: 'official_third_party_subscription',
        subscription,
        availableModels: [],
        error:
          'Official "Sign in with ChatGPT" participating-app OAuth is not registered in this build (OPENAI_CHATGPT_OAUTH_CLIENT_ID is unset).',
        recoveryHint:
          'Enter an OpenAI Platform API key (`sk-...`) below or configure OPENAI_CHATGPT_OAUTH_CLIENT_ID with an approved participating-app OAuth client.',
      });
    }

    const discoveryUrl = (
      options.discoveryUrl ||
      process.env.OPENAI_CHATGPT_OIDC_DISCOVERY_URL ||
      'https://auth.openai.com/.well-known/openid-configuration'
    ).trim();
    const apiBaseUrl = (
      options.apiBaseUrl ||
      process.env.OPENAI_API_BASE_URL ||
      'https://api.openai.com/v1'
    )
      .trim()
      .replace(/\/+$/, '');
    const timeoutMs = Math.min(300_000, Math.max(15_000, options.timeoutMs ?? 120_000));

    let discovery: {
      authorization_endpoint?: string;
      token_endpoint?: string;
      userinfo_endpoint?: string;
    };
    try {
      const res = await fetch(discoveryUrl);
      if (!res.ok) {
        throw new Error(`OIDC discovery returned HTTP ${res.status}`);
      }
      discovery = (await res.json()) as any;
      if (!discovery.authorization_endpoint || !discovery.token_endpoint) {
        throw new Error('OIDC discovery response missing authorization_endpoint or token_endpoint');
      }
    } catch (err: any) {
      return this.credentialStore.saveOAuthConnection({
        providerType: 'openai',
        status: 'provider_unavailable',
        authMethod: 'chatgpt_oauth',
        accessLayer: 'official_third_party_subscription',
        availableModels: [],
        error: `Failed to reach OpenAI Sign in with ChatGPT OIDC metadata: ${err?.message || err}`,
        recoveryHint: 'Check network connectivity or use an OpenAI Platform API key.',
      });
    }

    const { codeVerifier, codeChallenge, state } = this.createPkcePair();
    const callback = await this.runLoopbackAuthorization({
      providerType: 'openai',
      providerLabel: 'ChatGPT',
      timeoutMs,
      expectedState: state,
      openExternal: options.openExternal,
      buildAuthorizeUrl: (redirectUri) => {
        const authUrl = new URL(discovery.authorization_endpoint!);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('scope', 'openid profile email offline_access chatgpt.tokens.use.direct');
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('resource', 'https://api.openai.com/v1');
        return authUrl.toString();
      },
    });

    if (callback.error || !callback.code) {
      return this.credentialStore.saveOAuthConnection({
        providerType: 'openai',
        status: 'requires_attention',
        authMethod: 'chatgpt_oauth',
        accessLayer: 'official_third_party_subscription',
        availableModels: [],
        error: callback.error || 'ChatGPT sign-in did not complete.',
        recoveryHint: 'Retry "Connect ChatGPT Account" or use an OpenAI Platform API key.',
      });
    }

    try {
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        code: callback.code,
        redirect_uri: callback.redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: 'https://api.openai.com/v1',
      });
      const tokenRes = await fetch(discovery.token_endpoint!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenBody.toString(),
      });
      const tokenJson = (await tokenRes.json().catch(() => ({}))) as any;
      if (!tokenRes.ok || !tokenJson?.access_token) {
        return this.credentialStore.saveOAuthConnection({
          providerType: 'openai',
          status: 'auth_expired',
          authMethod: 'chatgpt_oauth',
          accessLayer: 'official_third_party_subscription',
          availableModels: [],
          error:
            tokenJson?.error_description ||
            tokenJson?.error ||
            `ChatGPT token exchange failed (HTTP ${tokenRes.status}).`,
          recoveryHint: 'Retry signing in with ChatGPT or use an OpenAI Platform API key.',
        });
      }

      const idClaims = decodeJwtPayload(tokenJson.id_token) || decodeJwtPayload(tokenJson.access_token) || {};
      const authClaim = idClaims['https://api.openai.com/auth'] || {};
      let accountIdentity: string | undefined = idClaims.email || authClaim.email;
      let planType: string | undefined =
        tokenJson.plan_type ||
        authClaim.chatgpt_plan_type ||
        idClaims.chatgpt_plan_type ||
        idClaims.plan_type ||
        options.planHint;

      if (discovery.userinfo_endpoint && (!accountIdentity || !planType)) {
        try {
          const uiRes = await fetch(discovery.userinfo_endpoint, {
            headers: { Authorization: `Bearer ${tokenJson.access_token}` },
          });
          if (uiRes.ok) {
            const ui = (await uiRes.json()) as any;
            accountIdentity = accountIdentity || ui.email || ui.preferred_username;
            planType =
              planType ||
              ui.chatgpt_plan_type ||
              ui.plan_type ||
              ui['https://api.openai.com/auth']?.chatgpt_plan_type;
          }
        } catch {
          // Non-fatal: claims from ID token may already suffice
        }
      }

      const initialEntitlement = resolveOpenAISubscriptionEntitlement({
        planType: planType || 'plus',
        active: true,
        executionPermitted: true,
      });

      if (!initialEntitlement.thirdPartyExecutionPermitted) {
        return this.credentialStore.saveOAuthConnection({
          providerType: 'openai',
          status: 'unsupported_subscription_auth',
          authMethod: 'chatgpt_oauth',
          accessLayer: 'consumer_subscription',
          accountIdentity,
          subscription: initialEntitlement,
          availableModels: [],
          error: initialEntitlement.explanation,
          recoveryHint:
            'ChatGPT Free cannot execute third-party IDE requests via plan sharing. Upgrade to ChatGPT Go/Plus/Pro or use an OpenAI Platform API key.',
        });
      }

      // Verify OAuth bearer token and discover authorized models from API endpoint
      const modelsRes = await fetch(`${apiBaseUrl}/models`, {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (!modelsRes.ok) {
        const bodyText = await modelsRes.text().catch(() => '');
        const isQuota = modelsRes.status === 429 || modelsRes.status === 402;
        return this.credentialStore.saveOAuthConnection({
          providerType: 'openai',
          status: isQuota ? 'usage_limit_reached' : modelsRes.status === 403 ? 'unsupported_subscription_auth' : 'auth_expired',
          authMethod: 'chatgpt_oauth',
          accessLayer: 'official_third_party_subscription',
          accountIdentity,
          subscription: {
            ...initialEntitlement,
            thirdPartyExecutionPermitted: modelsRes.status !== 403,
          },
          availableModels: [],
          accessToken: modelsRes.status === 403 ? undefined : tokenJson.access_token,
          refreshToken: modelsRes.status === 403 ? undefined : tokenJson.refresh_token,
          expiresAt:
            typeof tokenJson.expires_in === 'number'
              ? Date.now() + tokenJson.expires_in * 1000
              : undefined,
          baseURL: apiBaseUrl,
          error: isQuota
            ? 'ChatGPT subscription weekly/usage cap reached. Gravitron will NOT silently bill your OpenAI API key.'
            : `OpenAI rejected subscription token (${modelsRes.status}): ${bodyText.slice(0, 160)}`,
          recoveryHint: isQuota
            ? 'Wait for cap reset, switch to Local Qwen3-4B / another provider, or explicitly connect an OpenAI Platform API key.'
            : 'Check ChatGPT plan-sharing permissions in ChatGPT Settings -> Connected Apps.',
        });
      }

      const modelsJson = (await modelsRes.json()) as { data?: Array<{ id?: string }> };
      const discovered = (modelsJson.data || [])
        .map((m) => String(m.id || ''))
        .filter((id) => /^(gpt-|o1|o3|o4|codex)/i.test(id))
        .sort();

      return this.credentialStore.saveOAuthConnection({
        providerType: 'openai',
        status: 'connected',
        authMethod: 'chatgpt_oauth',
        accessLayer: 'official_third_party_subscription',
        accountIdentity: accountIdentity || initialEntitlement.tierDisplayName,
        subscription: initialEntitlement,
        availableModels: discovered.length ? discovered : SUPPORTED_PROVIDERS.openai.supportedModels,
        accessToken: tokenJson.access_token,
        refreshToken: tokenJson.refresh_token,
        expiresAt:
          typeof tokenJson.expires_in === 'number'
            ? Date.now() + tokenJson.expires_in * 1000
            : undefined,
        baseURL: apiBaseUrl,
      });
    } catch (err: any) {
      return this.credentialStore.saveOAuthConnection({
        providerType: 'openai',
        status: 'provider_unavailable',
        authMethod: 'chatgpt_oauth',
        accessLayer: 'official_third_party_subscription',
        availableModels: [],
        error: err?.message || 'ChatGPT OAuth token exchange failed.',
        recoveryHint: 'Retry signing in with ChatGPT or connect an OpenAI Platform API key.',
      });
    }
  }

  public async refreshOpenAIChatGPTToken(
    refreshToken: string,
    options?: { clientId?: string; discoveryUrl?: string }
  ): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number }> {
    const clientId = (options?.clientId || process.env.OPENAI_CHATGPT_OAUTH_CLIENT_ID || '').trim();
    if (!clientId) {
      throw new Error('Cannot refresh ChatGPT OAuth token: OPENAI_CHATGPT_OAUTH_CLIENT_ID is not configured.');
    }
    const discoveryUrl = (
      options?.discoveryUrl ||
      process.env.OPENAI_CHATGPT_OIDC_DISCOVERY_URL ||
      'https://auth.openai.com/.well-known/openid-configuration'
    ).trim();
    const discRes = await fetch(discoveryUrl);
    if (!discRes.ok) {
      throw new Error(`Failed to fetch OpenAI OIDC discovery (${discRes.status}).`);
    }
    const disc = (await discRes.json()) as { token_endpoint?: string };
    if (!disc.token_endpoint) {
      throw new Error('OpenAI OIDC discovery missing token_endpoint.');
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      resource: 'https://api.openai.com/v1',
    });
    const res = await fetch(disc.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || !json?.access_token) {
      const errMsg = json?.error_description || json?.error || `ChatGPT session expired (HTTP ${res.status}).`;
      this.credentialStore.markProviderRuntimeStatus(
        'openai',
        'auth_expired',
        errMsg,
        'Reconnect your ChatGPT account in Settings -> AI & Agents.'
      );
      throw new Error(errMsg);
    }

    const expiresAt = typeof json.expires_in === 'number' ? Date.now() + json.expires_in * 1000 : undefined;
    this.credentialStore.updateOAuthTokens(
      'openai',
      json.access_token,
      json.refresh_token || refreshToken,
      expiresAt
    );
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token || refreshToken,
      expiresAt,
    };
  }

  public async connectGoogleAI(
    options: ProviderOAuthConnectOptions
  ): Promise<ProviderConnectionInfo> {
    const clientId = (options.clientId || process.env.GOOGLE_AI_OAUTH_CLIENT_ID || '').trim();
    if (!clientId) {
      const subscription = resolveGoogleSubscriptionEntitlement({
        rawPlan: options.planHint || (options.partnerHint === 'partner_jio' ? 'google_ai_pro' : 'google_ai_free'),
        origin: options.partnerHint || (options.planHint ? 'direct' : 'unknown'),
        hasProjectLicense: Boolean(options.projectId?.trim()),
      });
      return this.credentialStore.saveOAuthConnection({
        providerType: 'gemini',
        status: 'unsupported_subscription_auth',
        authMethod: options.authMethod === 'google_cloud_adc' ? 'google_cloud_adc' : 'google_ai_oauth',
        accessLayer: subscription.executionRoute,
        projectId: options.projectId?.trim(),
        subscription,
        availableModels: [],
        error:
          'No desktop Google AI OAuth Client ID (GOOGLE_AI_OAUTH_CLIENT_ID) is configured, and Google restricts consumer Google AI Free/Plus/Pro/Ultra plans (including Jio offers) from direct third-party IDE API execution.',
        recoveryHint:
          'Connect a Gemini Developer API key from Google AI Studio (`aistudio.google.com`) or configure a licensed Google Workspace / Cloud Code Assist GCP project.',
      });
    }

    const discoveryUrl = (
      options.discoveryUrl ||
      process.env.GOOGLE_AI_OIDC_DISCOVERY_URL ||
      'https://accounts.google.com/.well-known/openid-configuration'
    ).trim();
    const timeoutMs = Math.min(300_000, Math.max(15_000, options.timeoutMs ?? 120_000));

    let discovery: {
      authorization_endpoint?: string;
      token_endpoint?: string;
      userinfo_endpoint?: string;
    };
    try {
      const res = await fetch(discoveryUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      discovery = (await res.json()) as any;
      if (!discovery.authorization_endpoint || !discovery.token_endpoint) {
        throw new Error('Google OIDC discovery incomplete.');
      }
    } catch (err: any) {
      return this.credentialStore.saveOAuthConnection({
        providerType: 'gemini',
        status: 'provider_unavailable',
        authMethod: 'google_ai_oauth',
        accessLayer: 'identity_auth',
        availableModels: [],
        error: `Failed to fetch Google OAuth configuration: ${err?.message || err}`,
        recoveryHint: 'Check network connectivity or connect a Gemini Developer API key.',
      });
    }

    const useCodeAssistScope = options.authMethod === 'google_cloud_adc' && Boolean(options.projectId?.trim());
    const scopes = useCodeAssistScope
      ? 'openid email profile https://www.googleapis.com/auth/cloud-platform'
      : 'openid email profile';

    const { codeVerifier, codeChallenge, state } = this.createPkcePair();
    const callback = await this.runLoopbackAuthorization({
      providerType: 'gemini',
      providerLabel: 'Google AI',
      timeoutMs,
      expectedState: state,
      openExternal: options.openExternal,
      buildAuthorizeUrl: (redirectUri) => {
        const authUrl = new URL(discovery.authorization_endpoint!);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('scope', scopes);
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('access_type', 'offline');
        authUrl.searchParams.set('prompt', 'consent select_account');
        return authUrl.toString();
      },
    });

    if (callback.error || !callback.code) {
      return this.credentialStore.saveOAuthConnection({
        providerType: 'gemini',
        status: 'requires_attention',
        authMethod: useCodeAssistScope ? 'google_cloud_adc' : 'google_ai_oauth',
        accessLayer: 'identity_auth',
        availableModels: [],
        error: callback.error || 'Google account connection did not complete.',
        recoveryHint: 'Retry connecting your Google AI account or enter a Gemini Developer API key.',
      });
    }

    try {
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        code: callback.code,
        redirect_uri: callback.redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      });
      const tokenRes = await fetch(discovery.token_endpoint!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenBody.toString(),
      });
      const tokenJson = (await tokenRes.json().catch(() => ({}))) as any;
      if (!tokenRes.ok || !tokenJson?.access_token) {
        return this.credentialStore.saveOAuthConnection({
          providerType: 'gemini',
          status: 'auth_expired',
          authMethod: useCodeAssistScope ? 'google_cloud_adc' : 'google_ai_oauth',
          accessLayer: 'identity_auth',
          availableModels: [],
          error: tokenJson?.error_description || tokenJson?.error || `Google token exchange failed (${tokenRes.status}).`,
          recoveryHint: 'Retry browser sign-in or connect via Gemini Developer API key.',
        });
      }

      const idClaims = decodeJwtPayload(tokenJson.id_token) || {};
      let email: string | undefined = idClaims.email;
      let hostedDomain: string | undefined = idClaims.hd;
      let rawPlan: string | undefined = tokenJson.plan_type || idClaims.plan_type || options.planHint;
      let origin: SubscriptionOrigin = tokenJson.subscription_origin || options.partnerHint || (hostedDomain ? 'workspace_org' : 'direct');
      let expiresAtStr: string | undefined = tokenJson.subscription_expires_at;
      let active: boolean | undefined = tokenJson.subscription_active;

      if (discovery.userinfo_endpoint) {
        try {
          const uiRes = await fetch(discovery.userinfo_endpoint, {
            headers: { Authorization: `Bearer ${tokenJson.access_token}` },
          });
          if (uiRes.ok) {
            const ui = (await uiRes.json()) as any;
            email = email || ui.email;
            hostedDomain = hostedDomain || ui.hd;
            rawPlan = rawPlan || ui.plan_type || ui.google_ai_tier;
            origin = ui.subscription_origin || origin;
            expiresAtStr = expiresAtStr || ui.subscription_expires_at;
            if (typeof ui.subscription_active === 'boolean') active = ui.subscription_active;
          }
        } catch {
          // Non-fatal
        }
      }

      let hasProjectLicense = false;
      let codeAssistError: string | undefined;
      if (useCodeAssistScope && options.projectId?.trim()) {
        const caBase = (options.apiBaseUrl || 'https://cloudcode-pa.googleapis.com').replace(/\/+$/, '');
        try {
          const caRes = await fetch(`${caBase}/v1internal:loadCodeAssist`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tokenJson.access_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              cloudaicompanionProject: options.projectId.trim(),
              metadata: { ideType: 'IDE_UNSPECIFIED', pluginType: 'GEMINI' },
            }),
          });
          if (caRes.ok) {
            const caBody = (await caRes.json().catch(() => ({}))) as any;
            const tierId = String(caBody?.currentTier?.id || caBody?.paidTier?.id || '').toLowerCase();
            if (tierId && !tierId.includes('free')) {
              hasProjectLicense = true;
            } else {
              codeAssistError =
                'Google Cloud Code Assist project did not report an active licensed enterprise/standard tier for third-party IDE execution.';
            }
          } else {
            codeAssistError = `Google Cloud Code Assist check failed (HTTP ${caRes.status}) for project ${options.projectId.trim()}.`;
          }
        } catch (caErr: any) {
          codeAssistError = `Unable to verify Google Cloud Code Assist project: ${caErr?.message || caErr}`;
        }
      }

      const subscription = resolveGoogleSubscriptionEntitlement({
        rawPlan,
        origin,
        active,
        expiresAt: expiresAtStr,
        hasProjectLicense,
      });

      return this.credentialStore.saveOAuthConnection({
        providerType: 'gemini',
        status: subscription.thirdPartyExecutionPermitted ? 'connected' : 'unsupported_subscription_auth',
        authMethod: useCodeAssistScope ? 'google_cloud_adc' : 'google_ai_oauth',
        accessLayer: subscription.executionRoute,
        accountIdentity: email || 'Google Account Authenticated',
        organizationName: hostedDomain,
        projectId: options.projectId?.trim(),
        subscription,
        availableModels: subscription.thirdPartyExecutionPermitted
          ? SUPPORTED_PROVIDERS.gemini.supportedModels
          : [],
        accessToken: subscription.thirdPartyExecutionPermitted ? tokenJson.access_token : undefined,
        refreshToken: subscription.thirdPartyExecutionPermitted ? tokenJson.refresh_token : undefined,
        expiresAt:
          subscription.thirdPartyExecutionPermitted && typeof tokenJson.expires_in === 'number'
            ? Date.now() + tokenJson.expires_in * 1000
            : undefined,
        error: subscription.thirdPartyExecutionPermitted ? undefined : codeAssistError || subscription.explanation,
        recoveryHint: subscription.thirdPartyExecutionPermitted
          ? undefined
          : 'To execute Gemini requests inside Gravitron IDE, add a Gemini Developer API key from Google AI Studio or select Local Qwen3-4B offline models.',
      });
    } catch (err: any) {
      return this.credentialStore.saveOAuthConnection({
        providerType: 'gemini',
        status: 'provider_unavailable',
        authMethod: useCodeAssistScope ? 'google_cloud_adc' : 'google_ai_oauth',
        accessLayer: 'identity_auth',
        availableModels: [],
        error: err?.message || 'Google account verification failed.',
        recoveryHint: 'Retry signing in or enter a Gemini Developer API key.',
      });
    }
  }

  public async connectAnthropic(
    options: ProviderOAuthConnectOptions
  ): Promise<ProviderConnectionInfo> {
    const linkedBillingUrl = (
      options.linkedBillingOAuthUrl ||
      process.env.ANTHROPIC_LINKED_BILLING_OAUTH_URL ||
      ''
    ).trim();
    if (!linkedBillingUrl) {
      return this.credentialStore.saveOAuthConnection({
        providerType: 'anthropic',
        status: 'unsupported_subscription_auth',
        authMethod: 'anthropic_linked_billing',
        accessLayer: 'consumer_subscription',
        subscription: {
          tierId: 'anthropic_consumer_excluded',
          tierDisplayName: 'Anthropic Claude Consumer vs Console Linked Billing',
          origin: 'direct',
          originLabel: 'Anthropic',
          active: false,
          thirdPartyExecutionPermitted: false,
          executionRoute: 'developer_api',
          explanation:
            'Anthropic Linked Billing is restricted to direct-pay Claude Platform (Console) organizations and explicitly excludes Claude Pro, Max, Ultra, and Team consumer subscriptions.',
        },
        availableModels: [],
        error:
          'Anthropic consumer Claude Pro/Max/Ultra subscriptions cannot authorize third-party IDEs, and Console Linked Billing OAuth is not configured for this build.',
        recoveryHint: 'Obtain an Anthropic Console API key (`sk-ant-...`) from console.anthropic.com and connect via API Key.',
      });
    }

    return this.credentialStore.connectProvider({
      providerType: 'anthropic',
      authMethod: 'anthropic_linked_billing',
    });
  }
}
