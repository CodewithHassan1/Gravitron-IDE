import * as http from 'http';
import * as crypto from 'crypto';
import { shell } from 'electron';
import type {
  CloudProviderId,
  DiscoveredModelMetadata,
  GoogleCloudProjectInfo,
  ProviderAuthMethod,
  ProviderConnectionInfo,
  ProviderUsageSummary,
  SubscriptionOrigin,
} from '@ag/protocol';
import { WindowService } from '../WindowService';
import { ConfigService } from '../ConfigService';
import { SecureCredentialStore, SUPPORTED_PROVIDERS } from './SecureCredentialStore';
import {
  resolveGoogleSubscriptionEntitlement,
  resolveOpenAISubscriptionEntitlement,
} from './ProviderSubscriptionMatrix';
import {
  discoverGeminiModels,
  discoverGoogleCloudProjects,
  discoverGoogleQuotaAndUsage,
} from './providerModelDiscovery';

export interface ProviderOAuthConnectOptions {
  providerType: CloudProviderId;
  authMethod?: ProviderAuthMethod;
  projectId?: string;
  gatewayUrl?: string;
  gatewayAccessToken?: string;
  loginHint?: string;
  timeoutMs?: number;
  // Optional overrides primarily used by integration/unit tests
  clientId?: string;
  discoveryUrl?: string;
  apiBaseUrl?: string;
  modelsBaseUrl?: string;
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
  effectiveRedirectUri?: string;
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
    expectedState?: string;
    buildAuthorizeUrl?: (redirectUri: string) => string;
    prepareAuthorization?: (redirectUri: string) => Promise<{
      authUrl: string;
      expectedState: string;
      effectiveRedirectUri?: string;
    }>;
    openExternal?: (url: string) => Promise<void>;
    loopbackStyle?: 'ip_callback' | 'localhost_root';
  }): Promise<LoopbackAuthCallbackResult> {
    this.cancelActiveFlow('Superseded by a new provider connection attempt.');
    const useLocalhostRoot = params.loopbackStyle === 'localhost_root';
    const loopbackHost = useLocalhostRoot ? 'localhost' : '127.0.0.1';
    const buildRedirectUri = (listenPort: number) =>
      listenPort > 0
        ? useLocalhostRoot
          ? `http://localhost:${listenPort}`
          : `http://127.0.0.1:${listenPort}/callback`
        : '';

    return await new Promise<LoopbackAuthCallbackResult>((resolve) => {
      let settled = false;
      let port = 0;
      let activeExpectedState = params.expectedState || '';
      let activeEffectiveRedirectUri = '';

      const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url || '/', `http://${loopbackHost}:${port}`);
        if (reqUrl.pathname !== '/callback' && reqUrl.pathname !== '/') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }

        const oauthError = reqUrl.searchParams.get('error');
        const errorDescription = reqUrl.searchParams.get('error_description') || undefined;
        const code = reqUrl.searchParams.get('code') || undefined;
        const state = reqUrl.searchParams.get('state') || undefined;
        const redirectUri = buildRedirectUri(port);

        if (oauthError) {
          const cancelled = oauthError === 'access_denied';
          const msg = errorDescription || (cancelled ? `${params.providerLabel} sign-in was cancelled.` : `${params.providerLabel} error: ${oauthError}`);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderOAuthPage(`${params.providerLabel} Sign-In Not Completed`, msg, false));
          this.focusMainWindow();
          finish({
            redirectUri,
            effectiveRedirectUri: activeEffectiveRedirectUri || redirectUri,
            error: msg,
            errorDescription,
            cancelled,
          });
          return;
        }

        if (!code || !state || state !== activeExpectedState) {
          const msg = 'Invalid or mismatched OAuth state parameter.';
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderOAuthPage('OAuth State Rejected', msg, false));
          this.focusMainWindow();
          finish({
            redirectUri,
            effectiveRedirectUri: activeEffectiveRedirectUri || redirectUri,
            error: msg,
          });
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
        finish({
          code,
          state,
          redirectUri,
          effectiveRedirectUri: activeEffectiveRedirectUri || redirectUri,
        });
      });

      const timer = setTimeout(() => {
        finish({
          redirectUri: buildRedirectUri(port),
          effectiveRedirectUri: activeEffectiveRedirectUri || buildRedirectUri(port),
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
            redirectUri: buildRedirectUri(port),
            effectiveRedirectUri: activeEffectiveRedirectUri || buildRedirectUri(port),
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

      server.listen(0, loopbackHost, async () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          finish({ redirectUri: '', error: 'Failed to bind loopback callback port.' });
          return;
        }
        port = addr.port;
        const redirectUri = buildRedirectUri(port);

        let authUrl = '';
        try {
          if (params.prepareAuthorization) {
            const prepared = await params.prepareAuthorization(redirectUri);
            authUrl = prepared.authUrl;
            activeExpectedState = prepared.expectedState;
            activeEffectiveRedirectUri = prepared.effectiveRedirectUri || redirectUri;
          } else {
            authUrl = params.buildAuthorizeUrl!(redirectUri);
            activeEffectiveRedirectUri = redirectUri;
          }
        } catch (prepErr: any) {
          finish({
            redirectUri,
            error: prepErr?.message || `Failed to prepare ${params.providerLabel} authorization URL.`,
          });
          return;
        }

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

  private resolveGatewayUrl(requested?: string): string {
    return (
      requested?.trim() ||
      process.env.AGENT_GATEWAY_URL ||
      process.env.GATEWAY_URL ||
      this.configService?.getConfig().gatewayUrl ||
      ''
    )
      .trim()
      .replace(/\/+$/, '');
  }

  private persistOrPreserveGoogleFailure(params: {
    status: ProviderConnectionInfo['status'];
    authMethod: ProviderAuthMethod;
    error: string;
    recoveryHint: string;
  }): ProviderConnectionInfo {
    if (this.credentialStore.hasActiveOrStoredCredential('gemini')) {
      const preserved = this.credentialStore
        .getProviderConnections()
        .find((c) => c.providerType === 'gemini');
      return {
        providerType: 'gemini',
        displayName: preserved?.displayName || 'Google Gemini',
        status: params.status,
        authMethod: preserved?.authMethod || params.authMethod,
        accessLayer: preserved?.accessLayer || 'identity_auth',
        supportedAuthMethods: preserved?.supportedAuthMethods || ['google_ai_oauth', 'google_cloud_adc', 'api_key'],
        accountIdentity: preserved?.accountIdentity,
        projectId: preserved?.projectId,
        eligibleProjects: preserved?.eligibleProjects,
        connectedAccounts: preserved?.connectedAccounts,
        availableModels: preserved?.availableModels || [],
        policyNote: preserved?.policyNote || '',
        lastValidatedAt: Date.now(),
        error: params.error,
        recoveryHint: params.recoveryHint,
      };
    }
    return this.credentialStore.saveOAuthConnection({
      providerType: 'gemini',
      status: params.status,
      authMethod: params.authMethod,
      accessLayer: 'identity_auth',
      availableModels: [],
      error: params.error,
      recoveryHint: params.recoveryHint,
    });
  }

  public async connectGoogleAI(
    options: ProviderOAuthConnectOptions
  ): Promise<ProviderConnectionInfo> {
    const explicitClientId = options.clientId?.trim() || '';
    const directClientId = (explicitClientId || process.env.GOOGLE_AI_OAUTH_CLIENT_ID || '').trim();
    const gatewayUrl = this.resolveGatewayUrl(options.gatewayUrl);
    const gatewayAccessToken = options.gatewayAccessToken?.trim();

    let brokerConfigured = false;
    if (!explicitClientId && !options.discoveryUrl && gatewayUrl && gatewayAccessToken) {
      try {
        const cfgRes = await fetch(`${gatewayUrl}/api/v1/auth/google/ai/config`, {
          headers: { Authorization: `Bearer ${gatewayAccessToken}` },
        });
        if (cfgRes.ok) {
          const cfgBody = (await cfgRes.json().catch(() => ({}))) as { configured?: boolean };
          brokerConfigured = Boolean(cfgBody?.configured);
        }
      } catch {
        brokerConfigured = false;
      }
    }

    const useGatewayBroker = Boolean(
      !explicitClientId && !options.discoveryUrl && brokerConfigured && gatewayUrl && gatewayAccessToken
    );
    const resolvedAuthMethod: ProviderAuthMethod =
      options.authMethod === 'google_cloud_adc' ? 'google_cloud_adc' : 'google_ai_oauth';

    if (!directClientId && !useGatewayBroker) {
      const subscription = resolveGoogleSubscriptionEntitlement({
        rawPlan: options.planHint || (options.partnerHint === 'partner_jio' ? 'google_ai_pro' : 'google_ai_free'),
        origin: options.partnerHint || (options.planHint ? 'direct' : 'unknown'),
        hasProjectLicense: Boolean(options.projectId?.trim()),
      });
      if (this.credentialStore.hasActiveOrStoredCredential('gemini')) {
        return this.persistOrPreserveGoogleFailure({
          status: 'unsupported_subscription_auth',
          authMethod: resolvedAuthMethod,
          error:
            gatewayUrl && !gatewayAccessToken
              ? 'Sign in to your Gravitron account to connect another Google account via the hosted OAuth broker.'
              : 'No Google AI OAuth Client ID (GOOGLE_AI_OAUTH_CLIENT_ID) or Gateway OAuth broker is configured.',
          recoveryHint:
            'Sign in with Gravitron (or set GOOGLE_AI_OAUTH_CLIENT_ID) to authenticate Google OAuth.',
        });
      }
      return this.credentialStore.saveOAuthConnection({
        providerType: 'gemini',
        status: 'unsupported_subscription_auth',
        authMethod: resolvedAuthMethod,
        accessLayer: subscription.executionRoute,
        projectId: options.projectId?.trim(),
        subscription,
        availableModels: [],
        error: gatewayUrl && !gatewayAccessToken
          ? 'Sign in to your Gravitron account to connect Google via the hosted OAuth broker, or configure a Gemini API key.'
          : 'No Google AI OAuth Client ID (GOOGLE_AI_OAUTH_CLIENT_ID) or Gateway OAuth broker is configured.',
        recoveryHint:
          'Sign in with Gravitron (or set GOOGLE_AI_OAUTH_CLIENT_ID) to authenticate Google OAuth, or enter a Gemini API key from Google AI Studio.',
      });
    }

    const timeoutMs = Math.min(300_000, Math.max(15_000, options.timeoutMs ?? 120_000));
    const googleScopes = [
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/cloud-platform',
      'https://www.googleapis.com/auth/generative-language.retriever',
    ];

    let discovery: {
      authorization_endpoint?: string;
      token_endpoint?: string;
      userinfo_endpoint?: string;
    } = {};

    if (!useGatewayBroker) {
      const discoveryUrl = (
        options.discoveryUrl ||
        process.env.GOOGLE_AI_OIDC_DISCOVERY_URL ||
        'https://accounts.google.com/.well-known/openid-configuration'
      ).trim();
      try {
        const res = await fetch(discoveryUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        discovery = (await res.json()) as any;
        if (!discovery.authorization_endpoint || !discovery.token_endpoint) {
          throw new Error('Google OIDC discovery incomplete.');
        }
      } catch (err: any) {
        return this.persistOrPreserveGoogleFailure({
          status: 'provider_unavailable',
          authMethod: resolvedAuthMethod,
          error: `Failed to fetch Google OAuth configuration: ${err?.message || err}`,
          recoveryHint: 'Check network connectivity or connect a Gemini Developer API key.',
        });
      }
    }

    const { codeVerifier, codeChallenge, state } = this.createPkcePair();
    const callback = await this.runLoopbackAuthorization({
      providerType: 'gemini',
      providerLabel: 'Google AI',
      timeoutMs,
      expectedState: state,
      openExternal: options.openExternal,
      loopbackStyle: useGatewayBroker ? 'ip_callback' : 'localhost_root',
      prepareAuthorization: async (loopbackUrl) => {
        if (useGatewayBroker) {
          const startRes = await fetch(`${gatewayUrl}/api/v1/auth/google/ai/start`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${gatewayAccessToken}`,
            },
            body: JSON.stringify({
              desktopCallbackUrl: loopbackUrl,
              codeChallenge,
              scopes: googleScopes,
              ...(options.loginHint?.trim() ? { loginHint: options.loginHint.trim() } : {}),
            }),
          });
          const startBody = (await startRes.json().catch(() => ({}))) as any;
          if (!startRes.ok || !startBody?.authUrl || !startBody?.state) {
            throw new Error(
              startBody?.error || `Gateway Google AI OAuth start failed (HTTP ${startRes.status}).`
            );
          }
          return {
            authUrl: startBody.authUrl,
            expectedState: startBody.state,
            effectiveRedirectUri: startBody.redirectUri || loopbackUrl,
          };
        }

        const authUrl = new URL(discovery.authorization_endpoint!);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', directClientId);
        authUrl.searchParams.set('redirect_uri', loopbackUrl);
        authUrl.searchParams.set('scope', googleScopes.join(' '));
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('access_type', 'offline');
        authUrl.searchParams.set('prompt', 'consent select_account');
        if (options.loginHint?.trim()) {
          authUrl.searchParams.set('login_hint', options.loginHint.trim());
        }
        return {
          authUrl: authUrl.toString(),
          expectedState: state,
          effectiveRedirectUri: loopbackUrl,
        };
      },
    });

    if (callback.error || !callback.code) {
      return this.persistOrPreserveGoogleFailure({
        status: 'requires_attention',
        authMethod: resolvedAuthMethod,
        error: callback.error || 'Google account connection did not complete.',
        recoveryHint: 'Retry connecting your Google AI account or enter a Gemini Developer API key.',
      });
    }

    try {
      let accessToken = '';
      let refreshToken: string | undefined;
      let expiresIn: number | undefined;
      let idToken: string | undefined;
      let brokerEmail: string | undefined;

      if (useGatewayBroker) {
        const exchangeRes = await fetch(`${gatewayUrl}/api/v1/auth/google/ai/exchange`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${gatewayAccessToken}`,
          },
          body: JSON.stringify({
            code: callback.code,
            state: callback.state,
            codeVerifier,
            redirectUri: callback.effectiveRedirectUri || callback.redirectUri,
          }),
        });
        const exchangeBody = (await exchangeRes.json().catch(() => ({}))) as any;
        if (!exchangeRes.ok || !exchangeBody?.accessToken) {
          return this.persistOrPreserveGoogleFailure({
            status: 'auth_expired',
            authMethod: resolvedAuthMethod,
            error:
              exchangeBody?.error ||
              `Google AI token exchange via Gateway failed (HTTP ${exchangeRes.status}).`,
            recoveryHint: 'Retry browser sign-in or connect via Gemini Developer API key.',
          });
        }
        accessToken = exchangeBody.accessToken;
        refreshToken = exchangeBody.refreshToken;
        expiresIn = typeof exchangeBody.expiresIn === 'number' ? exchangeBody.expiresIn : undefined;
        idToken = exchangeBody.idToken;
        brokerEmail = exchangeBody.email;
      } else {
        const tokenBody = new URLSearchParams({
          grant_type: 'authorization_code',
          code: callback.code,
          redirect_uri: callback.effectiveRedirectUri || callback.redirectUri,
          client_id: directClientId,
          code_verifier: codeVerifier,
        });
        const tokenRes = await fetch(discovery.token_endpoint!, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenBody.toString(),
        });
        const tokenJson = (await tokenRes.json().catch(() => ({}))) as any;
        if (!tokenRes.ok || !tokenJson?.access_token) {
          return this.persistOrPreserveGoogleFailure({
            status: 'auth_expired',
            authMethod: resolvedAuthMethod,
            error:
              tokenJson?.error_description ||
              tokenJson?.error ||
              `Google token exchange failed (${tokenRes.status}).`,
            recoveryHint: 'Retry browser sign-in or connect via Gemini Developer API key.',
          });
        }
        accessToken = tokenJson.access_token;
        refreshToken = tokenJson.refresh_token;
        expiresIn = typeof tokenJson.expires_in === 'number' ? tokenJson.expires_in : undefined;
        idToken = tokenJson.id_token;
      }

      const idClaims = decodeJwtPayload(idToken) || {};
      let email: string | undefined = brokerEmail || idClaims.email;
      let hostedDomain: string | undefined = idClaims.hd;
      let rawPlan: string | undefined = idClaims.plan_type || options.planHint;
      let origin: SubscriptionOrigin = options.partnerHint || (hostedDomain ? 'workspace_org' : 'direct');
      let expiresAtStr: string | undefined;
      let active: boolean | undefined;

      const userinfoEndpoint =
        discovery.userinfo_endpoint ||
        (useGatewayBroker ? 'https://openidconnect.googleapis.com/v1/userinfo' : undefined);
      if (userinfoEndpoint) {
        try {
          const uiRes = await fetch(userinfoEndpoint, {
            headers: { Authorization: `Bearer ${accessToken}` },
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

      const normRawPlan = (rawPlan || '').trim().toLowerCase();
      const explicitConsumerBlocked = [
        'google_ai_free',
        'google_ai_plus',
        'google_ai_pro',
        'one_ai_pro',
        'jio_google_ai_pro',
        'google_ai_ultra',
      ].some((p) => normRawPlan === p || normRawPlan.includes(p));

      let hasOAuthProjectAccess = false;
      let resolvedProjectId = options.projectId?.trim() || undefined;
      let eligibleProjects: GoogleCloudProjectInfo[] = [];
      let discoveredDevModels: string[] = [];
      let discoveredModelsMeta: DiscoveredModelMetadata[] | undefined;
      let discoveryError: string | undefined;

      const allowOfficialProjectDiscovery =
        !explicitConsumerBlocked ||
        options.authMethod === 'google_cloud_adc' ||
        Boolean(options.projectId?.trim());

      const isLiveGoogleEndpoints =
        !options.discoveryUrl || Boolean(options.apiBaseUrl) || Boolean(options.modelsBaseUrl);

      if (allowOfficialProjectDiscovery && isLiveGoogleEndpoints) {
        if (!options.discoveryUrl) {
          eligibleProjects = await discoverGoogleCloudProjects(accessToken);
          if (!resolvedProjectId && eligibleProjects.length > 0) {
            const preferred =
              eligibleProjects.find((p) => p.geminiApiEnabled) ||
              eligibleProjects.find((p) => p.vertexAiEnabled) ||
              eligibleProjects[0];
            resolvedProjectId = preferred?.projectId;
          }
        }

        // Probe official Gemini API (/v1beta/models) using OAuth Bearer + x-goog-user-project
        try {
          const modelProbe = await discoverGeminiModels({
            accessToken,
            projectId: resolvedProjectId,
            baseURL: options.modelsBaseUrl || options.apiBaseUrl,
          });
          if (modelProbe.ok && modelProbe.models.length > 0) {
            hasOAuthProjectAccess = true;
            discoveredDevModels = modelProbe.models;
            discoveredModelsMeta = modelProbe.modelsMeta;
          } else if (!modelProbe.ok) {
            discoveryError =
              modelProbe.status === 403
                ? `Google Cloud project${resolvedProjectId ? ` '${resolvedProjectId}'` : ''} does not have the Generative Language API (generativelanguage.googleapis.com) enabled or lacks permission (HTTP 403).`
                : `Gemini API model discovery returned HTTP ${modelProbe.status}.`;
          } else {
            discoveryError = 'Google OAuth succeeded, but no chat-capable Gemini models were available.';
          }
        } catch (err: any) {
          discoveryError = `Unable to reach generativelanguage.googleapis.com: ${err?.message || err}`;
        }
      }

      const effectiveRawPlan = hasOAuthProjectAccess ? 'gemini_oauth_project' : rawPlan || 'google_ai_unknown';

      const subscription = resolveGoogleSubscriptionEntitlement({
        rawPlan: effectiveRawPlan,
        origin: hasOAuthProjectAccess ? (hostedDomain ? 'workspace_org' : 'developer_platform') : origin,
        active,
        expiresAt: expiresAtStr,
        hasOAuthProjectAccess,
        projectId: resolvedProjectId,
      });

      const expiresAt = typeof expiresIn === 'number' ? Date.now() + expiresIn * 1000 : undefined;
      const quotaBaseUrl = options.apiBaseUrl || options.modelsBaseUrl;
      const usage: ProviderUsageSummary =
        hasOAuthProjectAccess && resolvedProjectId
          ? await discoverGoogleQuotaAndUsage({
              accessToken,
              projectId: resolvedProjectId,
              availableModels: discoveredDevModels,
              serviceUsageBaseUrl: quotaBaseUrl,
              monitoringBaseUrl: quotaBaseUrl,
            })
          : hasOAuthProjectAccess
            ? {
                summaryText:
                  'OAuth quotas enforced per request (remaining quota not exposed without a GCP project).',
                source: 'unavailable',
                syncStatus: 'unavailable',
              }
            : {
                summaryText:
                  'Google does not expose consumer AI plan quotas via public OAuth.',
                source: 'unavailable',
                syncStatus: 'unavailable',
              };

      return this.credentialStore.saveOAuthConnection({
        providerType: 'gemini',
        status: subscription.thirdPartyExecutionPermitted ? 'connected' : 'unsupported_subscription_auth',
        authMethod: resolvedProjectId ? 'google_cloud_adc' : 'google_ai_oauth',
        accessLayer: subscription.executionRoute,
        accountIdentity: email || 'Google Account Authenticated',
        organizationName: hostedDomain,
        projectId: resolvedProjectId,
        eligibleProjects: eligibleProjects.length > 0 ? eligibleProjects : undefined,
        subscription,
        availableModels: subscription.thirdPartyExecutionPermitted ? discoveredDevModels : [],
        discoveredModelsMeta,
        usage,
        accessToken: subscription.thirdPartyExecutionPermitted ? accessToken : undefined,
        refreshToken: subscription.thirdPartyExecutionPermitted ? refreshToken : undefined,
        expiresAt: subscription.thirdPartyExecutionPermitted ? expiresAt : undefined,
        baseURL: options.modelsBaseUrl || options.apiBaseUrl,
        error: subscription.thirdPartyExecutionPermitted ? undefined : discoveryError || subscription.explanation,
        recoveryHint: subscription.thirdPartyExecutionPermitted
          ? undefined
          : 'Enable generativelanguage.googleapis.com on a Google Cloud project (where Google AI Pro/Ultra monthly Cloud credits apply) and click Refresh Models, or enter an optional Gemini API key.',
      });
    } catch (err: any) {
      return this.persistOrPreserveGoogleFailure({
        status: 'provider_unavailable',
        authMethod: resolvedAuthMethod,
        error: err?.message || 'Google account verification failed.',
        recoveryHint: 'Retry signing in or enter a Gemini Developer API key.',
      });
    }
  }

  public async refreshGoogleOAuthToken(
    refreshToken: string,
    options?: {
      clientId?: string;
      discoveryUrl?: string;
      gatewayUrl?: string;
      gatewayAccessToken?: string;
    }
  ): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number }> {
    const explicitClientId = options?.clientId?.trim() || '';
    const directClientId = (explicitClientId || process.env.GOOGLE_AI_OAUTH_CLIENT_ID || '').trim();
    const gatewayUrl = this.resolveGatewayUrl(options?.gatewayUrl);
    const gatewayAccessToken = options?.gatewayAccessToken?.trim();

    if (!explicitClientId && !options?.discoveryUrl && gatewayUrl && gatewayAccessToken) {
      const res = await fetch(`${gatewayUrl}/api/v1/auth/google/ai/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gatewayAccessToken}`,
        },
        body: JSON.stringify({ refreshToken }),
      });
      const json = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || !json?.accessToken) {
        const errMsg = json?.error || `Google AI OAuth session expired (HTTP ${res.status}).`;
        this.credentialStore.markProviderRuntimeStatus(
          'gemini',
          'auth_expired',
          errMsg,
          'Reconnect your Google account in Settings -> AI Provider Connections.'
        );
        throw new Error(errMsg);
      }
      const expiresAt = typeof json.expiresIn === 'number' ? Date.now() + json.expiresIn * 1000 : undefined;
      this.credentialStore.updateOAuthTokens(
        'gemini',
        json.accessToken,
        json.refreshToken || refreshToken,
        expiresAt
      );
      return {
        accessToken: json.accessToken,
        refreshToken: json.refreshToken || refreshToken,
        expiresAt,
      };
    }

    if (!directClientId) {
      throw new Error(
        'Cannot refresh Google OAuth token: neither GOOGLE_AI_OAUTH_CLIENT_ID nor Gateway session token is available.'
      );
    }

    const discoveryUrl = (
      options?.discoveryUrl ||
      process.env.GOOGLE_AI_OIDC_DISCOVERY_URL ||
      'https://accounts.google.com/.well-known/openid-configuration'
    ).trim();
    const discRes = await fetch(discoveryUrl);
    if (!discRes.ok) {
      throw new Error(`Failed to fetch Google OIDC discovery (${discRes.status}).`);
    }
    const disc = (await discRes.json()) as { token_endpoint?: string };
    if (!disc.token_endpoint) {
      throw new Error('Google OIDC discovery missing token_endpoint.');
    }

    const res = await fetch(disc.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: directClientId,
      }).toString(),
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || !json?.access_token) {
      const errMsg = json?.error_description || json?.error || `Google session expired (HTTP ${res.status}).`;
      this.credentialStore.markProviderRuntimeStatus(
        'gemini',
        'auth_expired',
        errMsg,
        'Reconnect your Google account in Settings -> AI Provider Connections.'
      );
      throw new Error(errMsg);
    }

    const expiresAt = typeof json.expires_in === 'number' ? Date.now() + json.expires_in * 1000 : undefined;
    this.credentialStore.updateOAuthTokens(
      'gemini',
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
