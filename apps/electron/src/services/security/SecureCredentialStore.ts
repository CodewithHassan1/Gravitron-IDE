import { safeStorage, app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import {
  AgentProtocol,
  type CloudProviderId,
  type ConnectProviderRequestPayload,
  type ProviderAuthMethod,
  type ProviderConnectionInfo,
  type ProviderConnectionStatus,
} from '@ag/protocol';
import { ProviderFactory } from '@ag/ai-providers';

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
    defaultModel: 'gemini-3.5-flash',
    supportedModels: [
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
  availableModels: string[];
  accountIdentity?: string;
  projectId?: string;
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
        connection?: StoredConnectionMeta;
      }
    >
  >;
}

const PROVIDER_POLICY_NOTES: Record<CloudProviderId, string> = {
  gemini:
    'Requires a Gemini Developer API key (Google AI Studio) or Google Cloud project credentials. Consumer Google AI Pro/Ultra subscriptions and Gravitron Google Sign-In do not grant Gemini API access.',
  openai:
    'Requires an OpenAI Platform API key. ChatGPT Plus/Pro consumer plans do not automatically grant API access unless using an eligible official participating-app OAuth integration.',
  anthropic:
    'Requires an Anthropic Console API key. Claude Pro/Max consumer subscriptions cannot be used as third-party API credentials per Anthropic policy.',
};

const PROVIDER_DISPLAY_NAMES: Record<CloudProviderId, string> = {
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
};

const PROVIDER_SUPPORTED_AUTH_METHODS: Record<CloudProviderId, ProviderAuthMethod[]> = {
  gemini: ['api_key', 'google_cloud_adc'],
  openai: ['api_key', 'chatgpt_oauth'],
  anthropic: ['api_key'],
};

export class SecureCredentialStore {
  private readonly customPath?: string;
  private readonly baseDir: string;
  private activeUserId = 'local-guest';
  private configFilePath: string;
  private inMemoryKeys = new Map<AgentProtocol.SupportedProviderType, string>();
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
            this.connectionMeta.set(p, data.connection);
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

        if (keyVal || modelVal || baseUrlVal || connMeta) {
          providersData[key] = {
            model: modelVal,
            baseURL: baseUrlVal,
            connection: connMeta,
          };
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
      return {
        type,
        name: def.name,
        defaultModel: def.defaultModel,
        supportedModels: def.supportedModels,
        isConfigured: hasKey,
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
    const keyToUse = (apiKey && apiKey.trim()) || this.getApiKey(providerType);
    const modelToUse = model || this.getModel(providerType);
    const baseUrlToUse = (baseURL && baseURL.trim()) || this.getBaseURL(providerType);

    if (!keyToUse) {
      return {
        success: false,
        providerType,
        model: modelToUse,
        latencyMs: 0,
        error: `No API key provided or configured for ${providerType}.`,
      };
    }

    const startTime = Date.now();
    try {
      const provider = ProviderFactory.createProvider(providerType, {
        apiKey: keyToUse,
        baseURL: baseUrlToUse,
        timeoutMs: 15000,
        maxRetries: 1,
      });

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
      const meta = this.connectionMeta.get(providerType);
      const status: ProviderConnectionStatus = meta?.status
        ? meta.status
        : storedKey
          ? 'requires_attention'
          : 'not_connected';

      return {
        providerType,
        displayName: PROVIDER_DISPLAY_NAMES[providerType],
        status,
        authMethod: meta?.authMethod ?? (storedKey ? 'api_key' : null),
        supportedAuthMethods: PROVIDER_SUPPORTED_AUTH_METHODS[providerType],
        accountIdentity: meta?.accountIdentity,
        keyHint: this.maskKeyHint(storedKey),
        projectId: meta?.projectId,
        availableModels: meta?.availableModels?.length
          ? meta.availableModels
          : status === 'connected'
            ? SUPPORTED_PROVIDERS[providerType].supportedModels
            : [],
        lastValidatedAt: meta?.lastValidatedAt,
        error: meta?.error,
        recoveryHint: meta?.recoveryHint,
        policyNote: PROVIDER_POLICY_NOTES[providerType],
        ...(providerType === 'openai'
          ? {
              chatgptPlanEligibility: process.env.OPENAI_CHATGPT_OAUTH_CLIENT_ID
                ? 'available'
                : 'unavailable_pending_approval',
            }
          : {}),
      };
    });
  }

  public async connectProvider(
    payload: ConnectProviderRequestPayload
  ): Promise<ProviderConnectionInfo> {
    this.ensureLoaded();
    const { providerType, authMethod, apiKey, baseURL, projectId, model } = payload;

    if (authMethod === 'chatgpt_oauth') {
      if (providerType !== 'openai' || !process.env.OPENAI_CHATGPT_OAUTH_CLIENT_ID) {
        const meta: StoredConnectionMeta = {
          status: 'unsupported_subscription_auth',
          authMethod: 'chatgpt_oauth',
          availableModels: [],
          lastValidatedAt: Date.now(),
          error:
            'Official "Sign in with ChatGPT" participating-app OAuth is not available/approved for this Gravitron build.',
          recoveryHint: 'Use an OpenAI Platform API key to connect OpenAI models.',
        };
        this.connectionMeta.set(providerType, meta);
        this.saveToDisk();
        return this.getProviderConnections().find((c) => c.providerType === providerType)!;
      }
    }

    if (authMethod === 'google_cloud_adc' && providerType === 'gemini') {
      const meta: StoredConnectionMeta = {
        status: 'requires_attention',
        authMethod: 'google_cloud_adc',
        projectId: projectId?.trim() || process.env.GOOGLE_CLOUD_PROJECT,
        availableModels: [],
        lastValidatedAt: Date.now(),
        error:
          'Google Cloud ADC / Vertex AI requires an authorized ADC environment; use a Gemini Developer API key for direct desktop access.',
        recoveryHint: 'Obtain a Gemini Developer API key from Google AI Studio and connect via API Key.',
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

    this.connectionMeta.set(providerType, {
      status: validation.status,
      authMethod: 'api_key',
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
    this.providerModels.delete(providerType);
    this.providerBaseUrls.delete(providerType);
    this.connectionMeta.delete(providerType);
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
        const base = (baseURL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
        const res = await fetch(`${base}/v1beta/models?key=${encodeURIComponent(apiKey)}`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          return this.classifyProviderHttpError(providerType, res.status, await res.text().catch(() => ''));
        }
        const json = (await res.json()) as {
          models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
        };
        const discovered = (json.models || [])
          .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
          .map((m) => String(m.name || '').replace(/^models\//, ''))
          .filter((id) => id.length > 0);
        return {
          status: 'connected',
          availableModels: discovered.length ? discovered : SUPPORTED_PROVIDERS.gemini.supportedModels,
          accountIdentity: 'Gemini Developer API Key',
        };
      }

      if (providerType === 'openai') {
        const base = (baseURL || 'https://api.openai.com/v1').replace(/\/+$/, '');
        const res = await fetch(`${base}/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        });
        if (!res.ok) {
          return this.classifyProviderHttpError(providerType, res.status, await res.text().catch(() => ''));
        }
        const json = (await res.json()) as { data?: Array<{ id?: string; owned_by?: string }> };
        const discovered = (json.data || [])
          .map((m) => String(m.id || ''))
          .filter((id) => /^(gpt-|o1|o3|o4|codex)/i.test(id))
          .sort();
        return {
          status: 'connected',
          availableModels: discovered.length ? discovered : SUPPORTED_PROVIDERS.openai.supportedModels,
          accountIdentity: 'OpenAI API Organization',
        };
      }

      // Anthropic
      const base = (baseURL || 'https://api.anthropic.com').replace(/\/+$/, '');
      const res = await fetch(`${base}/v1/models`, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        return this.classifyProviderHttpError(providerType, res.status, await res.text().catch(() => ''));
      }
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const discovered = (json.data || [])
        .map((m) => String(m.id || ''))
        .filter((id) => id.length > 0);
      return {
        status: 'connected',
        availableModels: discovered.length ? discovered : SUPPORTED_PROVIDERS.anthropic.supportedModels,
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
