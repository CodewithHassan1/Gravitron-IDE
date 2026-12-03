import { safeStorage, app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import {
  AgentProtocol,
  type CloudProviderId,
  type ConnectProviderRequestPayload,
  type DiscoveredModelMetadata,
  type GoogleCloudProjectInfo,
  type ProviderAccessLayer,
  type ProviderAuthMethod,
  type ProviderConnectionInfo,
  type ProviderConnectionStatus,
  type ProviderUsageSummary,
  type SubscriptionEntitlementInfo,
} from '@ag/protocol';
import {
  GOOGLE_AI_ENTITLEMENT_MATRIX,
  resolveGoogleSubscriptionEntitlement,
  resolveOpenAISubscriptionEntitlement,
} from './ProviderSubscriptionMatrix';
import { ProviderFactory } from '@ag/ai-providers';
import {
  discoverAnthropicModels,
  discoverGeminiModels,
  discoverOpenAIModels,
} from './providerModelDiscovery';

export type CloudProviderType = 'anthropic' | 'openai' | 'gemini';

export const SUPPORTED_PROVIDERS: Record<
  CloudProviderType,
  {
    name: string;
    defaultModel: string;
    supportedModels: string[];
    envVar: string;
  }
> = {
  anthropic: {
    name: 'Anthropic Claude',
    defaultModel: 'claude-3-5-sonnet-20241022',
    supportedModels: [
      'claude-3-5-sonnet-20241022',
      'claude-3-7-sonnet-20250219',
      'claude-3-5-haiku-20241022',
    ],
    envVar: 'ANTHROPIC_API_KEY',
  },
  openai: {
    name: 'OpenAI',
    defaultModel: 'gpt-4o',
    supportedModels: ['gpt-4o', 'gpt-4o-mini', 'o1', 'o3-mini'],
    envVar: 'OPENAI_API_KEY',
  },
  gemini: {
    name: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    supportedModels: [
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-pro',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-3.1-pro-preview',
    ],
    envVar: 'GEMINI_API_KEY',
  },
};

interface StoredConnectionMeta {
  status: ProviderConnectionStatus;
  authMethod: ProviderAuthMethod | null;
  accessLayer: ProviderAccessLayer | null;
  availableModels: string[];
  discoveredModelsMeta?: DiscoveredModelMetadata[];
  eligibleProjects?: GoogleCloudProjectInfo[];
  usage?: ProviderUsageSummary;
  accountIdentity?: string;
  projectId?: string;
  organizationName?: string;
  subscription?: SubscriptionEntitlementInfo;
  lastValidatedAt?: number;
  error?: string;
  recoveryHint?: string;
}

interface StoredConfigFile {
  activeProvider?: AgentProtocol.SupportedProviderType;
  providers?: Partial<
    Record<
      AgentProtocol.SupportedProviderType,
      {
        model?: string;
        baseURL?: string;
        encryptedKey?: string; // base64
        fallbackEncryptedKey?: string; // base64 fallback when safeStorage is unavailable
        encryptedOAuthToken?: string;
        fallbackEncryptedOAuthToken?: string;
        encryptedOAuthRefreshToken?: string;
        fallbackEncryptedOAuthRefreshToken?: string;
        oauthExpiresAt?: number;
        connection?: StoredConnectionMeta;
      }
    >
  >;
}

const PROVIDER_POLICY_NOTES: Record<CloudProviderId, string> = {
  gemini:
    'Google OAuth connects via official Google APIs (generativelanguage.googleapis.com with your GCP project). Google does not expose consumer Google AI Free/Plus/Pro/Ultra tiers via public third-party OAuth; optional Gemini API keys are also supported.',
  openai:
    'Supports Sign in with ChatGPT (Go, Plus, Pro, Business plan sharing) when Gravitron holds an approved OpenAI participating-app OAuth client ID (oaiapp_...), or OpenAI Platform API keys.',
  anthropic:
    'Supports Anthropic Console Linked Billing (for eligible direct-pay Console organizations) and Anthropic Console API keys. Consumer Claude Pro/Max/Ultra plans cannot be used in third-party IDEs per Anthropic policy.',
};

const PROVIDER_DISPLAY_NAMES: Record<CloudProviderId, string> = {
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
};

const PROVIDER_SUPPORTED_AUTH_METHODS: Record<CloudProviderId, ProviderAuthMethod[]> = {
  gemini: ['google_ai_oauth', 'google_cloud_adc', 'api_key'],
  openai: ['chatgpt_oauth', 'api_key'],
  anthropic: ['anthropic_linked_billing', 'api_key'],
};

export class SecureCredentialStore {
  private readonly customPath?: string;
  private readonly baseDir: string;
  private activeUserId = 'local-guest';
  private configFilePath: string;
  private inMemoryKeys = new Map<AgentProtocol.SupportedProviderType, string>();
  private inMemoryOAuthTokens = new Map<
    CloudProviderId,
    { accessToken: string; refreshToken?: string; expiresAt?: number }
  >();
  private activeProvider: AgentProtocol.SupportedProviderType = 'gemini';
  private providerModels = new Map<AgentProtocol.SupportedProviderType, string>();
  private providerBaseUrls = new Map<AgentProtocol.SupportedProviderType, string>();
  private connectionMeta = new Map<CloudProviderId, StoredConnectionMeta>();
  private pendingEncryptedReload = false;

  constructor(customPath?: string) {
    this.customPath = customPath;
    if (customPath) {
      this.configFilePath = customPath;
      this.baseDir = path.dirname(customPath);
    } else {
      try {
        const userData = app?.getPath ? app.getPath('userData') : '';
        this.baseDir = userData;
        this.configFilePath = userData ? path.join(userData, 'ai-credentials.json') : '';
      } catch {
        this.baseDir = '';
        this.configFilePath = '';
      }
    }

    this.loadFromDisk();
  }

  public setActiveUserId(userId?: string | null): void {
    const normalized =
      userId && userId.trim().length > 0
        ? userId.trim().replace(/[^a-zA-Z0-9_-]/g, '_')
        : 'local-guest';
    if (normalized === this.activeUserId) return;
    this.activeUserId = normalized;

    if (this.baseDir) {
      const baseName = this.customPath
        ? path.basename(this.customPath, path.extname(this.customPath))
        : 'ai-credentials';
      this.configFilePath =
        normalized === 'local-guest'
          ? path.join(this.baseDir, `${baseName}.json`)
          : path.join(this.baseDir, `${baseName}-${normalized}.json`);
    }

    this.inMemoryKeys.clear();
    this.inMemoryOAuthTokens.clear();
    this.providerModels.clear();
    this.providerBaseUrls.clear();
    this.connectionMeta.clear();
    this.activeProvider = 'gemini';
    this.pendingEncryptedReload = false;
    this.loadFromDisk();
  }

  public ensureLoaded(): void {
    if (!this.pendingEncryptedReload) return;
    if (app?.isReady && !app.isReady()) return;
    if (safeStorage?.isEncryptionAvailable && !safeStorage.isEncryptionAvailable()) return;
    this.loadFromDisk();
  }

  private isProduction(): boolean {
    return Boolean(
      (app && app.isPackaged) ||
      process.env.NODE_ENV === 'production' ||
      process.env.IS_PACKAGED === 'true'
    );
  }

  private getFallbackKey(): Buffer {
    if (this.isProduction()) {
      throw new Error(
        'SecureCredentialStore: Electron safeStorage is unavailable in production. Refusing fallback encryption.'
      );
    }
    const explicitDevKey = process.env.GRAVITRON_DEV_CREDENTIAL_KEY;
    if (explicitDevKey && explicitDevKey.trim().length > 0) {
      return crypto.createHash('sha256').update(explicitDevKey).digest();
    }
    const seed = this.configFilePath || 'gravitron-dev-fallback-seed';
    return crypto.createHash('sha256').update(seed).digest();
  }

  private encryptString(plainText: string): { ciphertext: string; isSafeStorage: boolean } {
    if (safeStorage?.isEncryptionAvailable && safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(plainText);
      return { ciphertext: encrypted.toString('base64'), isSafeStorage: true };
    }

    if (this.isProduction()) {
      throw new Error(
        'Secure storage (Electron safeStorage) is unavailable on this system. Refusing to store credentials in production.'
      );
    }

    // Fallback AES-256-GCM ONLY for test runners or dev environments where safeStorage is unavailable
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.getFallbackKey(), iv);
    let encrypted = cipher.update(plainText, 'utf8', 'base64');
    encrypted += cipher.final('base64');
    const authTag = cipher.getAuthTag();
    const payload = JSON.stringify({
      iv: iv.toString('base64'),
      tag: authTag.toString('base64'),
      data: encrypted,
    });
    return { ciphertext: Buffer.from(payload).toString('base64'), isSafeStorage: false };
  }

  private decryptString(ciphertext: string, isSafeStorage: boolean): string | null {
    try {
      if (isSafeStorage && safeStorage?.decryptString) {
        const buffer = Buffer.from(ciphertext, 'base64');
        return safeStorage.decryptString(buffer);
      }

      const raw = Buffer.from(ciphertext, 'base64').toString('utf8');
      const { iv, tag, data } = JSON.parse(raw);
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        this.getFallbackKey(),
        Buffer.from(iv, 'base64')
      );
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      let decrypted = decipher.update(data, 'base64', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch {
      return null;
    }
  }

  private loadFromDisk(): void {
    if (!this.configFilePath || !fs.existsSync(this.configFilePath)) return;
    this.pendingEncryptedReload = false;

    try {
      const raw = fs.readFileSync(this.configFilePath, 'utf8');
      const config: StoredConfigFile = JSON.parse(raw);

      if (config.activeProvider && config.activeProvider in SUPPORTED_PROVIDERS) {
        this.activeProvider = config.activeProvider;
      }

      if (config.providers) {
        for (const [key, data] of Object.entries(config.providers)) {
          const p = key as AgentProtocol.SupportedProviderType;
          if (data?.model) {
            this.providerModels.set(p, data.model);
          }
          if (data?.baseURL) {
            this.providerBaseUrls.set(p, data.baseURL);
          }
          if (data?.connection && (p === 'gemini' || p === 'openai' || p === 'anthropic')) {
            this.connectionMeta.set(p, {
              ...data.connection,
              accessLayer: data.connection.accessLayer ?? null,
            });
          }
          if ((p === 'gemini' || p === 'openai' || p === 'anthropic') && (data?.encryptedOAuthToken || data?.fallbackEncryptedOAuthToken)) {
            const access = data.encryptedOAuthToken
              ? this.decryptString(data.encryptedOAuthToken, true)
              : data.fallbackEncryptedOAuthToken
                ? this.decryptString(data.fallbackEncryptedOAuthToken, false)
                : null;
            const refresh = data.encryptedOAuthRefreshToken
              ? this.decryptString(data.encryptedOAuthRefreshToken, true)
              : data.fallbackEncryptedOAuthRefreshToken
                ? this.decryptString(data.fallbackEncryptedOAuthRefreshToken, false)
                : null;
            if (access) {
              this.inMemoryOAuthTokens.set(p, {
                accessToken: access,
                refreshToken: refresh || undefined,
                expiresAt: data.oauthExpiresAt,
              });
            }
          }
          if (data?.encryptedKey) {
            const appNotReady = Boolean(app?.isReady && !app.isReady());
            const safeStorageReady = Boolean(
              safeStorage?.isEncryptionAvailable && safeStorage.isEncryptionAvailable()
            );
            if (appNotReady || !safeStorageReady) {
              // Chromium OSCrypt / DPAPI initializes at app.whenReady(); defer decryption until ready
              this.pendingEncryptedReload = true;
            } else {
              const decrypted = this.decryptString(data.encryptedKey, true);
              if (decrypted) this.inMemoryKeys.set(p, decrypted);
            }
          } else if (data?.fallbackEncryptedKey) {
            const decrypted = this.decryptString(data.fallbackEncryptedKey, false);
            if (decrypted) this.inMemoryKeys.set(p, decrypted);
          }
        }
      }
    } catch (err: any) {
      console.warn('[SecureCredentialStore] Failed to load configuration from disk:', err.message);
    }
  }

  private saveToDisk(): void {
    if (!this.configFilePath) return;

    try {
      const dir = path.dirname(this.configFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const providersData: StoredConfigFile['providers'] = {};
      for (const key of Object.keys(SUPPORTED_PROVIDERS) as AgentProtocol.SupportedProviderType[]) {
        const keyVal = this.inMemoryKeys.get(key);
        const modelVal = this.providerModels.get(key);
        const baseUrlVal = this.providerBaseUrls.get(key);
        const connMeta =
          key === 'gemini' || key === 'openai' || key === 'anthropic'
            ? this.connectionMeta.get(key)
            : undefined;

        const oauthVal =
          key === 'gemini' || key === 'openai' || key === 'anthropic'
            ? this.inMemoryOAuthTokens.get(key)
            : undefined;

        if (keyVal || oauthVal || modelVal || baseUrlVal || connMeta) {
          providersData[key] = {
            model: modelVal,
            baseURL: baseUrlVal,
            oauthExpiresAt: oauthVal?.expiresAt,
            connection: connMeta,
          };
          if (oauthVal?.accessToken) {
            const enc = this.encryptString(oauthVal.accessToken);
            if (enc.isSafeStorage) {
              providersData[key]!.encryptedOAuthToken = enc.ciphertext;
            } else {
              providersData[key]!.fallbackEncryptedOAuthToken = enc.ciphertext;
            }
          }
          if (oauthVal?.refreshToken) {
            const enc = this.encryptString(oauthVal.refreshToken);
            if (enc.isSafeStorage) {
              providersData[key]!.encryptedOAuthRefreshToken = enc.ciphertext;
            } else {
              providersData[key]!.fallbackEncryptedOAuthRefreshToken = enc.ciphertext;
            }
          }
          if (keyVal) {
            const { ciphertext, isSafeStorage } = this.encryptString(keyVal);
            if (isSafeStorage) {
              providersData[key]!.encryptedKey = ciphertext;
            } else {
              providersData[key]!.fallbackEncryptedKey = ciphertext;
            }
          }
        }
      }

      const payload: StoredConfigFile = {
        activeProvider: this.activeProvider,
        providers: providersData,
      };

      fs.writeFileSync(this.configFilePath, JSON.stringify(payload, null, 2), {
        encoding: 'utf8',
        mode: 0o600, // Restricted file permissions
      });
    } catch (err: any) {
      console.error('[SecureCredentialStore] Failed to persist credentials to disk:', err.message);
    }
  }

  public getApiKey(providerType: AgentProtocol.SupportedProviderType): string | undefined {
    if (providerType === 'local') return undefined;
    this.ensureLoaded();
    // 1. In-memory / decrypted secure store
    const stored = this.inMemoryKeys.get(providerType);
    if (stored && stored.trim().length > 0) {
      return stored.trim();
    }

    // 2. Fallback to process.env (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY)
    const envVar = SUPPORTED_PROVIDERS[providerType as CloudProviderType]?.envVar;
    if (envVar && process.env[envVar]) {
      return process.env[envVar]!.trim();
    }

    return undefined;
  }

  public getModel(providerType: AgentProtocol.SupportedProviderType): string {
    this.ensureLoaded();
    if (providerType === 'local') {
      return this.providerModels.get('local') || 'qwen3-4b-instruct-2507';
    }
    return (
      this.providerModels.get(providerType) ||
      SUPPORTED_PROVIDERS[providerType as CloudProviderType]?.defaultModel ||
      'claude-3-5-sonnet-20241022'
    );
  }

  public getBaseURL(providerType: AgentProtocol.SupportedProviderType): string | undefined {
    this.ensureLoaded();
    return this.providerBaseUrls.get(providerType);
  }

  public getActiveProvider(): AgentProtocol.SupportedProviderType {
    this.ensureLoaded();
    return this.activeProvider;
  }

  public getProviderConfig(): AgentProtocol.GetProviderConfigResponsePayload {
    this.ensureLoaded();
    const providers: AgentProtocol.ProviderInfo[] = (
      Object.keys(SUPPORTED_PROVIDERS) as CloudProviderType[]
    ).map((type) => {
      const def = SUPPORTED_PROVIDERS[type];
      const hasKey = Boolean(this.getApiKey(type));
      const meta = this.connectionMeta.get(type);
      const hasOAuth = Boolean(meta?.status === 'connected' && this.inMemoryOAuthTokens.get(type)?.accessToken);
      const discovered = meta?.availableModels?.length ? meta.availableModels : def.supportedModels;
      return {
        type,
        name: def.name,
        defaultModel: def.defaultModel,
        supportedModels: discovered,
        isConfigured: hasKey || hasOAuth,
      };
    });

    return {
      providers,
      activeProvider: this.activeProvider,
      activeModel: this.getModel(this.activeProvider),
    };
  }

  public setProviderConfig(
    payload: AgentProtocol.SetProviderConfigRequestPayload
  ): { success: boolean; isConfigured: boolean; error?: string } {
    this.ensureLoaded();
    const { providerType, apiKey, model, baseURL } = payload;
    if (!providerType || !(providerType in SUPPORTED_PROVIDERS)) {
      return { success: false, isConfigured: false, error: `Invalid provider type: ${providerType}` };
    }

    this.activeProvider = providerType;

    if (model) {
      this.providerModels.set(providerType, model);
    }

    if (baseURL !== undefined) {
      if (baseURL.trim().length > 0) {
        this.providerBaseUrls.set(providerType, baseURL.trim());
      } else {
        this.providerBaseUrls.delete(providerType);
      }
    }

    if (apiKey !== undefined) {
      const cleanKey = apiKey.trim();
      if (cleanKey.length > 0) {
        this.inMemoryKeys.set(providerType, cleanKey);
      } else {
        this.inMemoryKeys.delete(providerType);
      }
    }

    this.saveToDisk();

    return {
      success: true,
      isConfigured: Boolean(this.getApiKey(providerType)),
    };
  }

  public async testProviderConnection(
    payload: AgentProtocol.TestProviderConfigRequestPayload
  ): Promise<AgentProtocol.TestProviderConfigResponsePayload> {
    const { providerType, apiKey, model, baseURL } = payload;
    const explicitKey = apiKey && apiKey.trim() ? apiKey.trim() : undefined;
    const modelToUse = model || this.getModel(providerType);
    const baseUrlToUse = (baseURL && baseURL.trim()) || this.getBaseURL(providerType);

    let providerConfigInput: Record<string, any> | null = null;
    if (explicitKey) {
      providerConfigInput = {
        apiKey: explicitKey,
        baseURL: baseUrlToUse,
        timeoutMs: 15000,
        maxRetries: 1,
      };
    } else if (providerType !== 'local') {
      const cred = this.getExecutionCredential(providerType as CloudProviderId);
      if (cred.kind === 'blocked') {
        return {
          success: false,
          providerType,
          model: modelToUse,
          latencyMs: 0,
          error: cred.error,
        };
      }
      if (cred.kind === 'oauth_bearer') {
        providerConfigInput =
          providerType === 'gemini'
            ? {
                authMode: cred.executionAuthMode || 'oauth_bearer',
                oauthAccessToken: cred.token,
                projectId: cred.projectId,
                baseURL: baseUrlToUse || cred.baseURL,
                timeoutMs: 15000,
                maxRetries: 1,
              }
            : {
                apiKey: cred.token,
                baseURL: baseUrlToUse || cred.baseURL,
                timeoutMs: 15000,
                maxRetries: 1,
              };
      } else {
        providerConfigInput = {
          apiKey: cred.token,
          baseURL: baseUrlToUse || cred.baseURL,
          timeoutMs: 15000,
          maxRetries: 1,
        };
      }
    } else {
      const storedKey = this.getApiKey(providerType);
      if (!storedKey) {
        return {
          success: false,
          providerType,
          model: modelToUse,
          latencyMs: 0,
          error: `No credential provided or configured for ${providerType}.`,
        };
      }
      providerConfigInput = {
        apiKey: storedKey,
        baseURL: baseUrlToUse,
        timeoutMs: 15000,
        maxRetries: 1,
      };
    }

    const startTime = Date.now();
    try {
      const provider = ProviderFactory.createProvider(providerType, providerConfigInput);

      const response = await provider.completeChat({
        model: modelToUse,
        messages: [{ role: 'user', content: 'Ping' }],
        maxTokens: 5,
        temperature: 0,
      });

      const latencyMs = Date.now() - startTime;
      const snippet = response.content ? response.content.trim().slice(0, 80) : 'OK';
      return {
        success: true,
        providerType,
        model: modelToUse,
        latencyMs,
        message: `Connection verified (${latencyMs}ms). Model response: ${snippet}`,
      };
    } catch (err: any) {
      const latencyMs = Date.now() - startTime;
      return {
        success: false,
        providerType,
        model: modelToUse,
        latencyMs,
        error: err.message || `Connection to ${providerType} failed.`,
      };
    }
  }

  private maskKeyHint(key?: string): string | undefined {
    if (!key || key.length < 8) return undefined;
    return `${key.slice(0, 4)}...${key.slice(-4)}`;
  }

  public getProviderConnections(): ProviderConnectionInfo[] {
    this.ensureLoaded();
    return (['gemini', 'openai', 'anthropic'] as CloudProviderId[]).map((providerType) => {
      const storedKey = this.getApiKey(providerType);
      const storedOAuth = this.inMemoryOAuthTokens.get(providerType);
      const meta = this.connectionMeta.get(providerType);
      const hasCredential = Boolean(storedKey || storedOAuth?.accessToken);
      const status: ProviderConnectionStatus = meta?.status
        ? meta.status
        : hasCredential
          ? 'requires_attention'
          : 'not_connected';

      const authMethod: ProviderAuthMethod | null =
        meta?.authMethod ??
        (storedOAuth?.accessToken
          ? providerType === 'openai'
            ? 'chatgpt_oauth'
            : providerType === 'gemini'
              ? 'google_ai_oauth'
              : 'anthropic_linked_billing'
          : storedKey
            ? 'api_key'
            : null);

      const accessLayer: ProviderAccessLayer | null =
        meta?.accessLayer ??
        (authMethod === 'chatgpt_oauth' || authMethod === 'google_cloud_adc'
          ? 'official_third_party_subscription'
          : authMethod === 'google_ai_oauth'
            ? 'consumer_subscription'
            : authMethod === 'api_key' || authMethod === 'anthropic_linked_billing'
              ? 'developer_api'
              : null);

      return {
        providerType,
        displayName: PROVIDER_DISPLAY_NAMES[providerType],
        status,
        authMethod,
        accessLayer,
        supportedAuthMethods: PROVIDER_SUPPORTED_AUTH_METHODS[providerType],
        accountIdentity: meta?.accountIdentity,
        organizationName: meta?.organizationName,
        subscription: meta?.subscription,
        keyHint: authMethod === 'api_key' ? this.maskKeyHint(storedKey) : undefined,
        projectId: meta?.projectId,
        eligibleProjects: meta?.eligibleProjects,
        availableModels: meta?.availableModels?.length
          ? meta.availableModels
          : status === 'connected'
            ? SUPPORTED_PROVIDERS[providerType].supportedModels
            : [],
        discoveredModelsMeta: meta?.discoveredModelsMeta,
        usage: meta?.usage,
        lastValidatedAt: meta?.lastValidatedAt,
        error: meta?.error,
        recoveryHint: meta?.recoveryHint,
        policyNote: PROVIDER_POLICY_NOTES[providerType],
        ...(providerType === 'openai'
          ? {
              chatgptPlanEligibility:
                authMethod === 'chatgpt_oauth' && status === 'connected'
                  ? 'connected'
                  : process.env.OPENAI_CHATGPT_OAUTH_CLIENT_ID
                    ? 'available'
                    : 'unavailable_pending_approval',
            }
          : {}),
        ...(providerType === 'gemini'
          ? { googleSubscriptionMatrix: GOOGLE_AI_ENTITLEMENT_MATRIX }
          : {}),
      };
    });
  }

  public async connectProvider(
    payload: ConnectProviderRequestPayload
  ): Promise<ProviderConnectionInfo> {
    this.ensureLoaded();
    const { providerType, authMethod, apiKey, baseURL, projectId, model, partnerHint, planHint } = payload;

    if (authMethod === 'chatgpt_oauth') {
      if (providerType !== 'openai' || !process.env.OPENAI_CHATGPT_OAUTH_CLIENT_ID) {
        const subscription = resolveOpenAISubscriptionEntitlement({
          planType: planHint || 'plus',
          active: true,
          executionPermitted: false,
        });
        const meta: StoredConnectionMeta = {
          status: 'unsupported_subscription_auth',
          authMethod: 'chatgpt_oauth',
          accessLayer: 'official_third_party_subscription',
          subscription,
          availableModels: [],
          lastValidatedAt: Date.now(),
          error:
            'Official "Sign in with ChatGPT" participating-app OAuth is not configured/approved for this Gravitron build (OPENAI_CHATGPT_OAUTH_CLIENT_ID missing).',
          recoveryHint: 'Use an OpenAI Platform API key to connect OpenAI models.',
        };
        this.connectionMeta.set(providerType, meta);
        this.saveToDisk();
        return this.getProviderConnections().find((c) => c.providerType === providerType)!;
      }

      const meta: StoredConnectionMeta = {
        status: 'requires_attention',
        authMethod: 'chatgpt_oauth',
        accessLayer: 'official_third_party_subscription',
        availableModels: [],
        lastValidatedAt: Date.now(),
        error: 'Start browser sign-in via "Connect ChatGPT Account" to complete OAuth 2.0 + PKCE.',
        recoveryHint: 'Click "Connect ChatGPT Account" to open auth.openai.com in your system browser.',
      };
      this.connectionMeta.set(providerType, meta);
      this.saveToDisk();
      return this.getProviderConnections().find((c) => c.providerType === providerType)!;
    }

    if (authMethod === 'google_ai_oauth' && providerType === 'gemini') {
      const subscription = resolveGoogleSubscriptionEntitlement({
        rawPlan: planHint || (partnerHint === 'partner_jio' ? 'google_ai_pro' : 'google_ai_free'),
        origin: partnerHint || (planHint ? 'direct' : 'unknown'),
        hasProjectLicense: Boolean(projectId?.trim()),
      });
      const meta: StoredConnectionMeta = {
        status: subscription.thirdPartyExecutionPermitted
          ? 'requires_attention'
          : 'unsupported_subscription_auth',
        authMethod: 'google_ai_oauth',
        accessLayer: subscription.executionRoute,
        subscription,
        projectId: projectId?.trim(),
        availableModels: [],
        lastValidatedAt: Date.now(),
        error: subscription.explanation,
        recoveryHint:
          'Consumer Google AI Free/Plus/Pro/Ultra memberships (including partner offers like Jio) cannot invoke third-party IDE execution directly. Use a Gemini Developer API key from Google AI Studio or an authorized Google Cloud Code Assist project.',
      };
      this.connectionMeta.set('gemini', meta);
      this.saveToDisk();
      return this.getProviderConnections().find((c) => c.providerType === 'gemini')!;
    }

    if (authMethod === 'anthropic_linked_billing' && providerType === 'anthropic') {
      const subscription: SubscriptionEntitlementInfo = {
        tierId: 'anthropic_linked_billing_unconfigured',
        tierDisplayName: 'Anthropic Console Linked Billing',
        origin: 'developer_platform',
        originLabel: 'Anthropic Console',
        active: false,
        thirdPartyExecutionPermitted: false,
        executionRoute: 'developer_api',
        explanation:
          'Anthropic Linked Billing only covers direct-pay Claude Platform (Console) organizations and explicitly excludes Claude Pro, Max, Ultra, and Team consumer subscriptions.',
      };
      const meta: StoredConnectionMeta = {
        status: 'unsupported_subscription_auth',
        authMethod: 'anthropic_linked_billing',
        accessLayer: 'consumer_subscription',
        subscription,
        availableModels: [],
        lastValidatedAt: Date.now(),
        error:
          'Anthropic Linked Billing OAuth is not configured for this build, and consumer Claude Pro/Max/Ultra subscriptions cannot authorize third-party IDEs.',
        recoveryHint: 'Obtain a Claude Platform API key (`sk-ant-...`) from console.anthropic.com and connect via API Key.',
      };
      this.connectionMeta.set('anthropic', meta);
      this.saveToDisk();
      return this.getProviderConnections().find((c) => c.providerType === 'anthropic')!;
    }

    if (authMethod === 'google_cloud_adc' && providerType === 'gemini') {
      const resolvedProject = projectId?.trim() || process.env.GOOGLE_CLOUD_PROJECT;
      const existingOAuth = this.inMemoryOAuthTokens.get('gemini');
      const existingMeta = this.connectionMeta.get('gemini');

      if (existingOAuth?.accessToken && resolvedProject) {
        const discoveryRes = await discoverGeminiModels({
          accessToken: existingOAuth.accessToken,
          projectId: resolvedProject,
          baseURL: baseURL?.trim(),
        });
        if (discoveryRes.ok && discoveryRes.models.length > 0) {
          const subscription = resolveGoogleSubscriptionEntitlement({
            rawPlan: 'gemini_oauth_project',
            origin: existingMeta?.organizationName ? 'workspace_org' : 'developer_platform',
            active: true,
            hasOAuthProjectAccess: true,
            projectId: resolvedProject,
          });
          this.providerModels.set('gemini', discoveryRes.models[0]);
          this.connectionMeta.set('gemini', {
            status: 'connected',
            authMethod: 'google_cloud_adc',
            accessLayer: subscription.executionRoute,
            accountIdentity: existingMeta?.accountIdentity,
            organizationName: existingMeta?.organizationName,
            projectId: resolvedProject,
            eligibleProjects: existingMeta?.eligibleProjects,
            subscription,
            availableModels: discoveryRes.models,
            discoveredModelsMeta: discoveryRes.modelsMeta,
            usage: {
              summaryText: `Project-scoped OAuth quotas apply to '${resolvedProject}' (remaining credit/RPM not exposed by v1beta/models).`,
              source: 'unavailable',
            },
            lastValidatedAt: Date.now(),
          });
          this.saveToDisk();
          return this.getProviderConnections().find((c) => c.providerType === 'gemini')!;
        }
      }

      const subscription = resolveGoogleSubscriptionEntitlement({
        rawPlan: 'google_ai_unknown',
        origin: 'unknown',
        active: false,
      });
      const meta: StoredConnectionMeta = {
        status: 'requires_attention',
        authMethod: 'google_cloud_adc',
        accessLayer: 'official_third_party_subscription',
        subscription,
        projectId: resolvedProject,
        eligibleProjects: existingMeta?.eligibleProjects,
        availableModels: [],
        lastValidatedAt: Date.now(),
        error:
          'Select "Connect Google Account" to authenticate via OAuth against an enabled Google Cloud project, or enter an optional Gemini API key.',
        recoveryHint: 'Click "Connect Google Account" to authorize OAuth access.',
      };
      this.connectionMeta.set('gemini', meta);
      this.saveToDisk();
      return this.getProviderConnections().find((c) => c.providerType === 'gemini')!;
    }

    const cleanKey = (apiKey && apiKey.trim()) || this.getApiKey(providerType);
    if (!cleanKey) {
      const meta: StoredConnectionMeta = {
        status: 'invalid_credentials',
        authMethod: 'api_key',
        accessLayer: 'developer_api',
        availableModels: [],
        lastValidatedAt: Date.now(),
        error: `No API key provided for ${PROVIDER_DISPLAY_NAMES[providerType]}.`,
        recoveryHint: `Enter a valid ${PROVIDER_DISPLAY_NAMES[providerType]} API key and click Connect & Validate.`,
      };
      this.connectionMeta.set(providerType, meta);
      this.saveToDisk();
      return this.getProviderConnections().find((c) => c.providerType === providerType)!;
    }

    const validation = await this.validateAndDiscoverModels(providerType, cleanKey, baseURL?.trim());
    if (validation.status === 'connected') {
      this.inMemoryKeys.set(providerType, cleanKey);
      if (baseURL && baseURL.trim()) {
        this.providerBaseUrls.set(providerType, baseURL.trim());
      }
      if (model && model.trim()) {
        this.providerModels.set(providerType, model.trim());
      } else if (validation.availableModels.length > 0 && !this.providerModels.has(providerType)) {
        this.providerModels.set(providerType, validation.availableModels[0]);
      }
    }

    const apiSubscription: SubscriptionEntitlementInfo =
      providerType === 'gemini'
        ? resolveGoogleSubscriptionEntitlement({
            rawPlan: 'gemini_developer_api',
            origin: 'developer_platform',
            active: validation.status === 'connected',
          })
        : providerType === 'openai'
          ? {
              tierId: 'openai_platform_api',
              tierDisplayName: 'OpenAI Platform API',
              origin: 'developer_platform',
              originLabel: 'OpenAI Platform',
              active: validation.status === 'connected',
              thirdPartyExecutionPermitted: validation.status === 'connected',
              executionRoute: 'developer_api',
              explanation: 'Authorized via OpenAI Platform developer API key.',
            }
          : {
              tierId: 'anthropic_console_api',
              tierDisplayName: 'Anthropic Console API',
              origin: 'developer_platform',
              originLabel: 'Anthropic Console',
              active: validation.status === 'connected',
              thirdPartyExecutionPermitted: validation.status === 'connected',
              executionRoute: 'developer_api',
              explanation: 'Authorized via Claude Platform (Console) developer API key.',
            };

    this.connectionMeta.set(providerType, {
      status: validation.status,
      authMethod: 'api_key',
      accessLayer: 'developer_api',
      subscription: apiSubscription,
      availableModels: validation.availableModels,
      accountIdentity: validation.accountIdentity,
      projectId: projectId?.trim(),
      lastValidatedAt: Date.now(),
      error: validation.error,
      recoveryHint: validation.recoveryHint,
    });
    this.saveToDisk();

    return this.getProviderConnections().find((c) => c.providerType === providerType)!;
  }

  public disconnectProvider(providerType: CloudProviderId): ProviderConnectionInfo[] {
    this.ensureLoaded();
    this.inMemoryKeys.delete(providerType);
    this.inMemoryOAuthTokens.delete(providerType);
    this.providerModels.delete(providerType);
    this.providerBaseUrls.delete(providerType);
    this.connectionMeta.delete(providerType);
    this.saveToDisk();
    return this.getProviderConnections();
  }

  public saveOAuthConnection(params: {
    providerType: CloudProviderId;
    status: ProviderConnectionStatus;
    authMethod: ProviderAuthMethod;
    accessLayer: ProviderAccessLayer;
    accountIdentity?: string;
    organizationName?: string;
    projectId?: string;
    eligibleProjects?: GoogleCloudProjectInfo[];
    subscription?: SubscriptionEntitlementInfo;
    availableModels: string[];
    discoveredModelsMeta?: DiscoveredModelMetadata[];
    usage?: ProviderUsageSummary;
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    baseURL?: string;
    error?: string;
    recoveryHint?: string;
  }): ProviderConnectionInfo {
    this.ensureLoaded();
    if (params.accessToken) {
      this.inMemoryOAuthTokens.set(params.providerType, {
        accessToken: params.accessToken,
        refreshToken: params.refreshToken,
        expiresAt: params.expiresAt,
      });
    } else {
      this.inMemoryOAuthTokens.delete(params.providerType);
    }

    if (params.baseURL?.trim()) {
      this.providerBaseUrls.set(params.providerType, params.baseURL.trim());
    }
    if (
      params.status === 'connected' &&
      params.availableModels.length > 0 &&
      params.subscription?.thirdPartyExecutionPermitted !== false &&
      !this.providerModels.has(params.providerType)
    ) {
      this.providerModels.set(params.providerType, params.availableModels[0]);
    }

    this.connectionMeta.set(params.providerType, {
      status: params.status,
      authMethod: params.authMethod,
      accessLayer: params.accessLayer,
      accountIdentity: params.accountIdentity,
      organizationName: params.organizationName,
      projectId: params.projectId,
      eligibleProjects: params.eligibleProjects,
      subscription: params.subscription,
      availableModels: params.availableModels,
      discoveredModelsMeta: params.discoveredModelsMeta,
      usage: params.usage,
      lastValidatedAt: Date.now(),
      error: params.error,
      recoveryHint: params.recoveryHint,
    });
    this.saveToDisk();
    return this.getProviderConnections().find((c) => c.providerType === params.providerType)!;
  }

  public getExecutionCredential(providerType: CloudProviderId):
    | {
        kind: 'api_key';
        token: string;
        authMethod: 'api_key';
        accessLayer: 'developer_api';
        baseURL?: string;
      }
    | {
        kind: 'oauth_bearer';
        token: string;
        refreshToken?: string;
        expiresAt?: number;
        authMethod: ProviderAuthMethod;
        accessLayer: ProviderAccessLayer;
        executionAuthMode?: 'oauth_bearer';
        projectId?: string;
        baseURL?: string;
        needsRefresh: boolean;
      }
    | {
        kind: 'blocked';
        status: ProviderConnectionStatus;
        error: string;
        recoveryHint?: string;
      } {
    this.ensureLoaded();
    const meta = this.connectionMeta.get(providerType);
    const baseURL = this.providerBaseUrls.get(providerType);
    const activeAuth = meta?.authMethod;

    // Never silently fall back from a subscription or restricted OAuth route to API billing.
    if (activeAuth && activeAuth !== 'api_key') {
      if (meta?.status === 'usage_limit_reached') {
        return {
          kind: 'blocked',
          status: 'usage_limit_reached',
          error:
            meta.error ||
            `${PROVIDER_DISPLAY_NAMES[providerType]} subscription usage limit reached. Gravitron will not automatically fall back to paid API billing.`,
          recoveryHint:
            meta.recoveryHint ||
            'Wait for quota reset, switch to another connected provider or Local Qwen3-4B, or explicitly switch to an API key.',
        };
      }

      if (meta?.subscription && !meta.subscription.thirdPartyExecutionPermitted) {
        return {
          kind: 'blocked',
          status: 'unsupported_subscription_auth',
          error: meta.error || meta.subscription.explanation,
          recoveryHint:
            meta.recoveryHint ||
            `Connect an authorized ${PROVIDER_DISPLAY_NAMES[providerType]} Developer API key or switch to Local Qwen3-4B.`,
        };
      }

      const oauth = this.inMemoryOAuthTokens.get(providerType);
      if (!oauth?.accessToken) {
        return {
          kind: 'blocked',
          status: meta?.status || 'auth_expired',
          error:
            meta?.error ||
            `${PROVIDER_DISPLAY_NAMES[providerType]} subscription OAuth token is missing or expired.`,
          recoveryHint:
            meta?.recoveryHint || `Reconnect your ${PROVIDER_DISPLAY_NAMES[providerType]} account in Settings -> AI & Agents.`,
        };
      }

      const needsRefresh = Boolean(oauth.expiresAt && oauth.expiresAt <= Date.now() + 30_000);
      const executionAuthMode: 'oauth_bearer' | undefined =
        providerType === 'gemini' ? 'oauth_bearer' : undefined;
      return {
        kind: 'oauth_bearer',
        token: oauth.accessToken,
        refreshToken: oauth.refreshToken,
        expiresAt: oauth.expiresAt,
        authMethod: activeAuth,
        accessLayer: meta?.accessLayer || 'official_third_party_subscription',
        executionAuthMode,
        projectId: meta?.projectId,
        baseURL,
        needsRefresh,
      };
    }

    const apiKey = this.getApiKey(providerType);
    if (apiKey) {
      return {
        kind: 'api_key',
        token: apiKey,
        authMethod: 'api_key',
        accessLayer: 'developer_api',
        baseURL,
      };
    }

    return {
      kind: 'blocked',
      status: meta?.status || 'not_connected',
      error:
        meta?.error ||
        `${PROVIDER_DISPLAY_NAMES[providerType]} is not connected. Connect an eligible subscription or API key in Settings -> AI & Agents.`,
      recoveryHint: meta?.recoveryHint,
    };
  }

  public updateOAuthTokens(
    providerType: CloudProviderId,
    accessToken: string,
    refreshToken?: string,
    expiresAt?: number
  ): void {
    this.ensureLoaded();
    this.inMemoryOAuthTokens.set(providerType, {
      accessToken,
      refreshToken,
      expiresAt,
    });
    const meta = this.connectionMeta.get(providerType);
    if (meta) {
      meta.status = 'connected';
      meta.error = undefined;
      meta.lastValidatedAt = Date.now();
      this.connectionMeta.set(providerType, meta);
    }
    this.saveToDisk();
  }

  public markProviderRuntimeStatus(
    providerType: CloudProviderId,
    status: ProviderConnectionStatus,
    error: string,
    recoveryHint?: string
  ): ProviderConnectionInfo {
    this.ensureLoaded();
    const prev = this.connectionMeta.get(providerType);
    this.connectionMeta.set(providerType, {
      authMethod: prev?.authMethod ?? null,
      accessLayer: prev?.accessLayer ?? null,
      accountIdentity: prev?.accountIdentity,
      organizationName: prev?.organizationName,
      projectId: prev?.projectId,
      subscription: prev?.subscription,
      availableModels: prev?.availableModels ?? [],
      status,
      lastValidatedAt: Date.now(),
      error,
      recoveryHint,
    });
    this.saveToDisk();
    return this.getProviderConnections().find((c) => c.providerType === providerType)!;
  }

  public async refreshProviderModels(
    providerType?: CloudProviderId
  ): Promise<ProviderConnectionInfo[]> {
    this.ensureLoaded();
    const targets: CloudProviderId[] = providerType
      ? [providerType]
      : (['gemini', 'openai', 'anthropic'] as CloudProviderId[]);

    for (const pt of targets) {
      const cred = this.getExecutionCredential(pt);
      if (cred.kind === 'blocked') {
        continue;
      }

      const meta = this.connectionMeta.get(pt);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        let discoveryRes: {
          ok: boolean;
          status: number;
          models: string[];
          modelsMeta?: DiscoveredModelMetadata[];
          errorBody?: string;
        };
        if (pt === 'gemini') {
          discoveryRes = await discoverGeminiModels({
            apiKey: cred.kind === 'api_key' ? cred.token : undefined,
            accessToken: cred.kind === 'oauth_bearer' ? cred.token : undefined,
            projectId: cred.kind === 'oauth_bearer' ? cred.projectId : meta?.projectId,
            baseURL: cred.baseURL,
            signal: controller.signal,
          });
        } else if (pt === 'openai') {
          discoveryRes = await discoverOpenAIModels({
            credential: cred.token,
            baseURL: cred.baseURL,
            signal: controller.signal,
          });
        } else {
          discoveryRes = await discoverAnthropicModels({
            apiKey: cred.token,
            baseURL: cred.baseURL,
            signal: controller.signal,
          });
        }

        if (discoveryRes.ok && discoveryRes.models.length > 0 && meta) {
          meta.availableModels = discoveryRes.models;
          if (discoveryRes.modelsMeta) {
            meta.discoveredModelsMeta = discoveryRes.modelsMeta;
          }
          meta.lastValidatedAt = Date.now();
          meta.error = undefined;
          const currentModel = this.providerModels.get(pt);
          if (!currentModel || !discoveryRes.models.includes(currentModel)) {
            this.providerModels.set(pt, discoveryRes.models[0]);
          }
          this.connectionMeta.set(pt, meta);
        }
      } catch {
        // Non-fatal: preserve existing valid credentials and cached models
      } finally {
        clearTimeout(timer);
      }
    }

    this.saveToDisk();
    return this.getProviderConnections();
  }

  private async validateAndDiscoverModels(
    providerType: CloudProviderId,
    apiKey: string,
    baseURL?: string
  ): Promise<{
    status: ProviderConnectionStatus;
    availableModels: string[];
    accountIdentity?: string;
    error?: string;
    recoveryHint?: string;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      if (providerType === 'gemini') {
        const res = await discoverGeminiModels({ apiKey, baseURL, signal: controller.signal });
        if (!res.ok) {
          return this.classifyProviderHttpError(providerType, res.status, res.errorBody || '');
        }
        return {
          status: 'connected',
          availableModels: res.models.length ? res.models : SUPPORTED_PROVIDERS.gemini.supportedModels,
          accountIdentity: 'Gemini Developer API Key',
        };
      }

      if (providerType === 'openai') {
        const res = await discoverOpenAIModels({ credential: apiKey, baseURL, signal: controller.signal });
        if (!res.ok) {
          return this.classifyProviderHttpError(providerType, res.status, res.errorBody || '');
        }
        return {
          status: 'connected',
          availableModels: res.models.length ? res.models : SUPPORTED_PROVIDERS.openai.supportedModels,
          accountIdentity: 'OpenAI API Organization',
        };
      }

      // Anthropic
      const res = await discoverAnthropicModels({ apiKey, baseURL, signal: controller.signal });
      if (!res.ok) {
        return this.classifyProviderHttpError(providerType, res.status, res.errorBody || '');
      }
      return {
        status: 'connected',
        availableModels: res.models.length ? res.models : SUPPORTED_PROVIDERS.anthropic.supportedModels,
        accountIdentity: 'Anthropic Console API Key',
      };
    } catch (err: any) {
      return {
        status: 'provider_unavailable',
        availableModels: [],
        error: err?.message || `Unable to reach ${PROVIDER_DISPLAY_NAMES[providerType]} endpoint.`,
        recoveryHint: 'Check your network connection or provider endpoint URL and retry.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private classifyProviderHttpError(
    providerType: CloudProviderId,
    status: number,
    bodyText: string
  ): {
    status: ProviderConnectionStatus;
    availableModels: string[];
    error: string;
    recoveryHint: string;
  } {
    const snippet = bodyText.slice(0, 180);
    if (status === 401) {
      return {
        status: 'invalid_credentials',
        availableModels: [],
        error: `${PROVIDER_DISPLAY_NAMES[providerType]} rejected the credentials (HTTP 401). ${snippet}`,
        recoveryHint: 'Verify your API key is active and has not been revoked.',
      };
    }
    if (status === 403) {
      return {
        status: 'auth_expired',
        availableModels: [],
        error: `${PROVIDER_DISPLAY_NAMES[providerType]} denied access (HTTP 403). ${snippet}`,
        recoveryHint: 'Check API key permissions, billing/credits status, or project restrictions.',
      };
    }
    if (status === 429) {
      return {
        status: 'usage_limit_reached',
        availableModels: [],
        error: `${PROVIDER_DISPLAY_NAMES[providerType]} rate or quota limit reached (HTTP 429).`,
        recoveryHint: 'Wait for quota reset or check your provider usage limits.',
      };
    }
    return {
      status: 'provider_unavailable',
      availableModels: [],
      error: `${PROVIDER_DISPLAY_NAMES[providerType]} returned HTTP ${status}. ${snippet}`,
      recoveryHint: 'Retry in a few moments or verify the provider service status.',
    };
  }
}
