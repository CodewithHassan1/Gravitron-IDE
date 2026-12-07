import { ProviderFactory } from '@ag/ai-providers';
import {
AgentProtocol,
type CloudProviderId,
type ConnectedProviderAccountSummary,
type ConnectProviderRequestPayload,
type DiscoveredModelMetadata,
type GoogleCloudProjectInfo,
type ProviderAccessLayer,
type ProviderAuthMethod,
type ProviderConnectionInfo,
type ProviderConnectionStatus,
type ProviderUsageSummary,
type ProviderVerificationState,
type SubscriptionEntitlementInfo,
} from '@ag/protocol';
import * as crypto from 'crypto';
import { app,safeStorage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import {
GOOGLE_AI_ENTITLEMENT_MATRIX,
resolveGoogleSubscriptionEntitlement,
resolveOpenAISubscriptionEntitlement,
} from './ProviderSubscriptionMatrix';
import {
discoverAnthropicModels,
discoverGeminiModels,
discoverGoogleQuotaAndUsage,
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

interface PersistedOAuthAccountRecord {
  meta: StoredConnectionMeta;
  baseURL?: string;
  model?: string;
  encryptedOAuthToken?: string;
  fallbackEncryptedOAuthToken?: string;
  encryptedOAuthRefreshToken?: string;
  fallbackEncryptedOAuthRefreshToken?: string;
  oauthExpiresAt?: number;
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
  providerAccounts?: Partial<Record<CloudProviderId, Record<string, PersistedOAuthAccountRecord>>>;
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
  private oauthAccountPool = new Map<
    CloudProviderId,
    Map<
      string,
      {
        accessToken: string;
        refreshToken?: string;
        expiresAt?: number;
        meta: StoredConnectionMeta;
        baseURL?: string;
        model?: string;
      }
    >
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
    this.oauthAccountPool.clear();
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
          const appNotReady = Boolean(app?.isReady && !app.isReady());
          const safeStorageReady = Boolean(
            safeStorage?.isEncryptionAvailable && safeStorage.isEncryptionAvailable()
          );

          if (
            (p === 'gemini' || p === 'openai' || p === 'anthropic') &&
            (data?.encryptedOAuthToken ||
              data?.fallbackEncryptedOAuthToken ||
              data?.encryptedOAuthRefreshToken ||
              data?.fallbackEncryptedOAuthRefreshToken)
          ) {
            const needsSafeStorageForOAuth = Boolean(
              data.encryptedOAuthToken || data.encryptedOAuthRefreshToken
            );
            if (needsSafeStorageForOAuth && (appNotReady || !safeStorageReady)) {
              // Chromium OSCrypt / DPAPI initializes at app.whenReady(); defer OAuth decryption until ready
              this.pendingEncryptedReload = true;
            } else {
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
          }
          if (data?.encryptedKey) {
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

      const appNotReady = Boolean(app?.isReady && !app.isReady());
      const safeStorageReady = Boolean(
        safeStorage?.isEncryptionAvailable && safeStorage.isEncryptionAvailable()
      );
      if (config.providerAccounts) {
        for (const [provKey, acctMap] of Object.entries(config.providerAccounts)) {
          if (provKey !== 'gemini' && provKey !== 'openai' && provKey !== 'anthropic') continue;
          if (!acctMap || typeof acctMap !== 'object') continue;
          const pool = new Map<
            string,
            {
              accessToken: string;
              refreshToken?: string;
              expiresAt?: number;
              meta: StoredConnectionMeta;
              baseURL?: string;
              model?: string;
            }
          >();
          for (const [identityKey, rec] of Object.entries(acctMap)) {
            if (!rec?.meta) continue;
            const needsSafe = Boolean(rec.encryptedOAuthToken || rec.encryptedOAuthRefreshToken);
            if (needsSafe && (appNotReady || !safeStorageReady)) {
              this.pendingEncryptedReload = true;
              continue;
            }
            const access = rec.encryptedOAuthToken
              ? this.decryptString(rec.encryptedOAuthToken, true)
              : rec.fallbackEncryptedOAuthToken
                ? this.decryptString(rec.fallbackEncryptedOAuthToken, false)
                : null;
            const refresh = rec.encryptedOAuthRefreshToken
              ? this.decryptString(rec.encryptedOAuthRefreshToken, true)
              : rec.fallbackEncryptedOAuthRefreshToken
                ? this.decryptString(rec.fallbackEncryptedOAuthRefreshToken, false)
                : null;
            if (access) {
              pool.set(identityKey, {
                accessToken: access,
                refreshToken: refresh || undefined,
                expiresAt: rec.oauthExpiresAt,
                meta: { ...rec.meta, accessLayer: rec.meta.accessLayer ?? null },
                baseURL: rec.baseURL,
                model: rec.model,
              });
            }
          }
          if (pool.size > 0) {
            this.oauthAccountPool.set(provKey, pool);
          }
        }
      }

      // Backfill active OAuth connection into pool for seamless upgrade from single-account files
      for (const p of ['gemini', 'openai', 'anthropic'] as CloudProviderId[]) {
        const meta = this.connectionMeta.get(p);
        const tok = this.inMemoryOAuthTokens.get(p);
        if (meta?.status === 'connected' && tok?.accessToken) {
          const identityKey = (meta.accountIdentity || 'default-oauth-account').trim().toLowerCase();
          let pool = this.oauthAccountPool.get(p);
          if (!pool) {
            pool = new Map();
            this.oauthAccountPool.set(p, pool);
          }
          if (!pool.has(identityKey)) {
            pool.set(identityKey, {
              accessToken: tok.accessToken,
              refreshToken: tok.refreshToken,
              expiresAt: tok.expiresAt,
              meta: { ...meta },
              baseURL: this.providerBaseUrls.get(p),
              model: this.providerModels.get(p),
            });
          }
        }
      }
    } catch (err: any) {
      console.warn('[SecureCredentialStore] Failed to load configuration from disk:', err.message);
    }
  }

  private saveToDisk(): void {
    if (!this.configFilePath) return;
    if (this.pendingEncryptedReload) {
      this.ensureLoaded();
    }

    let previousDiskProviders: StoredConfigFile['providers'] | undefined;
    let previousDiskProviderAccounts: StoredConfigFile['providerAccounts'] | undefined;
    if (this.pendingEncryptedReload && fs.existsSync(this.configFilePath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(this.configFilePath, 'utf8')) as StoredConfigFile;
        previousDiskProviders = prev.providers;
        previousDiskProviderAccounts = prev.providerAccounts;
      } catch {
        previousDiskProviders = undefined;
        previousDiskProviderAccounts = undefined;
      }
    }

    try {
      const dir = path.dirname(this.configFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const providersData: StoredConfigFile['providers'] = {};
      for (const key of Object.keys(SUPPORTED_PROVIDERS) as AgentProtocol.SupportedProviderType[]) {
        const prevEntry = previousDiskProviders?.[key];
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

        if (
          keyVal ||
          oauthVal ||
          modelVal ||
          baseUrlVal ||
          connMeta ||
          prevEntry?.encryptedKey ||
          prevEntry?.encryptedOAuthToken ||
          prevEntry?.encryptedOAuthRefreshToken
        ) {
          providersData[key] = {
            model: modelVal,
            baseURL: baseUrlVal,
            oauthExpiresAt: oauthVal?.expiresAt ?? prevEntry?.oauthExpiresAt,
            connection: connMeta,
          };
          if (oauthVal?.accessToken) {
            const enc = this.encryptString(oauthVal.accessToken);
            if (enc.isSafeStorage) {
              providersData[key]!.encryptedOAuthToken = enc.ciphertext;
            } else {
              providersData[key]!.fallbackEncryptedOAuthToken = enc.ciphertext;
            }
          } else if (prevEntry?.encryptedOAuthToken) {
            providersData[key]!.encryptedOAuthToken = prevEntry.encryptedOAuthToken;
          } else if (prevEntry?.fallbackEncryptedOAuthToken) {
            providersData[key]!.fallbackEncryptedOAuthToken = prevEntry.fallbackEncryptedOAuthToken;
          }

          if (oauthVal?.refreshToken) {
            const enc = this.encryptString(oauthVal.refreshToken);
            if (enc.isSafeStorage) {
              providersData[key]!.encryptedOAuthRefreshToken = enc.ciphertext;
            } else {
              providersData[key]!.fallbackEncryptedOAuthRefreshToken = enc.ciphertext;
            }
          } else if (prevEntry?.encryptedOAuthRefreshToken) {
            providersData[key]!.encryptedOAuthRefreshToken = prevEntry.encryptedOAuthRefreshToken;
          } else if (prevEntry?.fallbackEncryptedOAuthRefreshToken) {
            providersData[key]!.fallbackEncryptedOAuthRefreshToken =
              prevEntry.fallbackEncryptedOAuthRefreshToken;
          }

          if (keyVal) {
            const { ciphertext, isSafeStorage } = this.encryptString(keyVal);
            if (isSafeStorage) {
              providersData[key]!.encryptedKey = ciphertext;
            } else {
              providersData[key]!.fallbackEncryptedKey = ciphertext;
            }
          } else if (prevEntry?.encryptedKey) {
            providersData[key]!.encryptedKey = prevEntry.encryptedKey;
          } else if (prevEntry?.fallbackEncryptedKey) {
            providersData[key]!.fallbackEncryptedKey = prevEntry.fallbackEncryptedKey;
          }
        }
      }

      const serializedAccounts: StoredConfigFile['providerAccounts'] = {};
      for (const p of ['gemini', 'openai', 'anthropic'] as CloudProviderId[]) {
        const pool = this.oauthAccountPool.get(p);
        const prevPool = previousDiskProviderAccounts?.[p];
        if (pool && pool.size > 0) {
          const outMap: Record<string, PersistedOAuthAccountRecord> = {};
          for (const [identityKey, acct] of pool.entries()) {
            const encAccess = this.encryptString(acct.accessToken);
            const rec: PersistedOAuthAccountRecord = {
              meta: acct.meta,
              baseURL: acct.baseURL,
              model: acct.model,
              oauthExpiresAt: acct.expiresAt,
              ...(encAccess.isSafeStorage
                ? { encryptedOAuthToken: encAccess.ciphertext }
                : { fallbackEncryptedOAuthToken: encAccess.ciphertext }),
            };
            if (acct.refreshToken) {
              const encRefresh = this.encryptString(acct.refreshToken);
              if (encRefresh.isSafeStorage) {
                rec.encryptedOAuthRefreshToken = encRefresh.ciphertext;
              } else {
                rec.fallbackEncryptedOAuthRefreshToken = encRefresh.ciphertext;
              }
            }
            outMap[identityKey] = rec;
          }
          serializedAccounts[p] = outMap;
        } else if (this.pendingEncryptedReload && prevPool) {
          serializedAccounts[p] = prevPool;
        }
      }

      const payload: StoredConfigFile = {
        activeProvider: this.activeProvider,
        providers: providersData,
        ...(Object.keys(serializedAccounts).length > 0
          ? { providerAccounts: serializedAccounts }
          : {}),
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
      const discovered = meta?.availableModels ?? [];
      return {
        type,
        name: def.name,
        defaultModel: discovered[0] || def.defaultModel,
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

  private computeVerificationState(
    meta: StoredConnectionMeta | undefined,
    status: ProviderConnectionStatus,
    authMethod: ProviderAuthMethod | null,
    storedOAuth: { accessToken: string; refreshToken?: string; expiresAt?: number } | undefined,
    storedExplicitKey: string | undefined
  ): ProviderVerificationState {
    const hasAccountOrCred = Boolean(
      meta?.accountIdentity || storedOAuth?.accessToken || storedExplicitKey || authMethod
    );
    const accountAuthenticated = Boolean(
      meta?.accountIdentity || storedOAuth?.accessToken || (authMethod === 'api_key' && storedExplicitKey)
    );

    const subscriptionTierStatus: ProviderVerificationState['subscriptionTierStatus'] =
      !hasAccountOrCred || status === 'not_connected'
        ? 'not_connected'
        : meta?.subscription?.thirdPartyExecutionPermitted
          ? 'verified'
          : meta?.subscription?.executionRoute === 'consumer_subscription'
            ? 'consumer_restricted'
            : 'unverified';

    const hasAvailableModels = Boolean(meta?.availableModels && meta.availableModels.length > 0);
    const modelAccessStatus: ProviderVerificationState['modelAccessStatus'] =
      !hasAccountOrCred || status === 'not_connected'
        ? 'not_connected'
        : status === 'unsupported_subscription_auth'
          ? 'restricted'
          : status === 'connected' && hasAvailableModels
            ? 'verified'
            : 'unverified';

    const syncStatus = meta?.usage?.syncStatus;
    const quotaStatus: ProviderVerificationState['quotaStatus'] =
      !hasAccountOrCred || status === 'not_connected'
        ? 'not_connected'
        : status === 'usage_limit_reached' || syncStatus === 'exhausted'
          ? 'exhausted'
          : syncStatus === 'retrieved'
            ? 'retrieved'
            : syncStatus === 'partial'
              ? 'partial'
              : 'unavailable';

    const tierId = meta?.subscription?.tierId || '';
    const origin = meta?.subscription?.origin || '';
    const isTrialOrPromotional =
      tierId.includes('trial') || origin.startsWith('partner_');

    const gcpProjectVerified = tierId === 'gemini_oauth_project';

    return {
      accountAuthenticated,
      subscriptionTierStatus,
      gcpProjectVerified,
      modelAccessStatus,
      quotaStatus,
      isTrialOrPromotional,
    };
  }

  public getProviderConnections(): ProviderConnectionInfo[] {
    this.ensureLoaded();
    return (['gemini', 'openai', 'anthropic'] as CloudProviderId[]).map((providerType) => {
      const storedExplicitKey = this.inMemoryKeys.get(providerType)?.trim() || undefined;
      const storedOAuth = this.inMemoryOAuthTokens.get(providerType);
      const meta = this.connectionMeta.get(providerType);
      const hasCredential = Boolean(storedExplicitKey || storedOAuth?.accessToken);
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
          : storedExplicitKey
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

      // Reconcile any active exhaustedModels entries whose resetAt window has elapsed
      let usage = meta?.usage;
      const nowMs = Date.now();
      const activeExhausted = new Map<string, { resetAt?: string; reason: string; metric?: string }>();
      if (usage?.exhaustedModels) {
        for (const [mId, ex] of Object.entries(usage.exhaustedModels)) {
          const resetMs = ex.resetAt ? Date.parse(ex.resetAt) : NaN;
          if (!Number.isFinite(resetMs) || resetMs > nowMs) {
            activeExhausted.set(mId, ex);
          }
        }
      }

      const discoveredModelsMeta = meta?.discoveredModelsMeta?.map((dm) => {
        const ex = activeExhausted.get(dm.id);
        if (ex) {
          return {
            ...dm,
            quotaExhausted: true,
            quotaResetAt: ex.resetAt,
            restrictionReason: ex.reason,
          };
        }
        return dm;
      });

      const verificationState = this.computeVerificationState(
        meta,
        status,
        authMethod,
        storedOAuth,
        storedExplicitKey
      );
      const pool = this.oauthAccountPool.get(providerType);
      const activeIdentityKey = (meta?.accountIdentity || '').trim().toLowerCase();
      const connectedAccounts: ConnectedProviderAccountSummary[] | undefined =
        pool && pool.size > 0
          ? Array.from(pool.entries())
              .map(([normKey, acct]) => ({
                accountIdentity: acct.meta.accountIdentity || normKey,
                organizationName: acct.meta.organizationName,
                projectId: acct.meta.projectId,
                authMethod: acct.meta.authMethod || 'google_ai_oauth',
                availableModelCount: acct.meta.availableModels?.length ?? 0,
                lastValidatedAt: acct.meta.lastValidatedAt,
                active: Boolean(
                  status === 'connected' &&
                    ((activeIdentityKey && normKey === activeIdentityKey) ||
                      (!activeIdentityKey && pool.size === 1))
                ),
              }))
              .sort((a, b) => Number(b.active) - Number(a.active))
          : undefined;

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
        verificationState,
        keyHint: authMethod === 'api_key' ? this.maskKeyHint(storedExplicitKey) : undefined,
        projectId: meta?.projectId,
        eligibleProjects: meta?.eligibleProjects,
        connectedAccounts,
        availableModels: meta?.availableModels ?? [],
        discoveredModelsMeta,
        usage,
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
          const usage = await discoverGoogleQuotaAndUsage({
            accessToken: existingOAuth.accessToken,
            projectId: resolvedProject,
            availableModels: discoveryRes.models,
            serviceUsageBaseUrl: baseURL?.trim(),
            monitoringBaseUrl: baseURL?.trim(),
          });
          this.providerModels.set('gemini', discoveryRes.models[0]);
          const updatedMeta: StoredConnectionMeta = {
            status: usage.syncStatus === 'exhausted' ? 'usage_limit_reached' : 'connected',
            authMethod: 'google_cloud_adc',
            accessLayer: subscription.executionRoute,
            accountIdentity: existingMeta?.accountIdentity,
            organizationName: existingMeta?.organizationName,
            projectId: resolvedProject,
            eligibleProjects: existingMeta?.eligibleProjects,
            subscription,
            availableModels: discoveryRes.models,
            discoveredModelsMeta: discoveryRes.modelsMeta,
            usage,
            lastValidatedAt: Date.now(),
          };
          this.connectionMeta.set('gemini', updatedMeta);
          this.syncActiveAccountToPool('gemini');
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

    const apiUsage: ProviderUsageSummary | undefined =
      providerType === 'gemini' && validation.status === 'connected'
        ? {
            source: 'unavailable',
            syncStatus: 'unavailable',
            lastSyncedAt: Date.now(),
            summaryText:
              'Connected via Gemini Developer API key. Google enforces RPM/TPM/RPD limits per project (view real-time charts in Google AI Studio; API keys do not expose Service Usage counters).',
            fiveHourWindowStatus: 'Not applicable to API-key billing',
            weeklyWindowStatus: 'Not applicable to API-key billing',
            aiCreditsStatus: 'Not applicable to API-key billing',
          }
        : undefined;

    this.connectionMeta.set(providerType, {
      status: validation.status,
      authMethod: 'api_key',
      accessLayer: 'developer_api',
      subscription: apiSubscription,
      availableModels: validation.availableModels,
      discoveredModelsMeta: validation.modelsMeta,
      usage: apiUsage,
      accountIdentity: validation.accountIdentity,
      projectId: projectId?.trim(),
      lastValidatedAt: Date.now(),
      error: validation.error,
      recoveryHint: validation.recoveryHint,
    });
    this.saveToDisk();

    return this.getProviderConnections().find((c) => c.providerType === providerType)!;
  }

  private syncActiveAccountToPool(providerType: CloudProviderId): void {
    const tok = this.inMemoryOAuthTokens.get(providerType);
    const meta = this.connectionMeta.get(providerType);
    if (!tok?.accessToken || !meta || meta.status === 'not_connected') return;
    const identityKey = (meta.accountIdentity || 'default-oauth-account').trim().toLowerCase();
    let pool = this.oauthAccountPool.get(providerType);
    if (!pool) {
      pool = new Map();
      this.oauthAccountPool.set(providerType, pool);
    }
    const existingAcct = pool.get(identityKey);
    pool.set(identityKey, {
      accessToken: tok.accessToken,
      refreshToken: tok.refreshToken || existingAcct?.refreshToken,
      expiresAt: tok.expiresAt,
      meta: { ...meta },
      baseURL: this.providerBaseUrls.get(providerType),
      model: this.providerModels.get(providerType),
    });
  }

  public hasActiveOrStoredCredential(providerType: CloudProviderId): boolean {
    this.ensureLoaded();
    const meta = this.connectionMeta.get(providerType);
    const hasActiveOAuth = Boolean(
      this.inMemoryOAuthTokens.get(providerType)?.accessToken && meta?.status === 'connected'
    );
    const hasPoolAccount = (this.oauthAccountPool.get(providerType)?.size ?? 0) > 0;
    const hasApiKey = Boolean(this.inMemoryKeys.get(providerType)?.trim());
    return hasActiveOAuth || hasPoolAccount || hasApiKey;
  }

  public disconnectProvider(
    providerType: CloudProviderId,
    accountIdentity?: string
  ): ProviderConnectionInfo[] {
    this.ensureLoaded();
    const normTarget = accountIdentity?.trim().toLowerCase();
    const pool = this.oauthAccountPool.get(providerType);
    if (normTarget && pool && pool.size > 0) {
      pool.delete(normTarget);
      const currentIdentity = (this.connectionMeta.get(providerType)?.accountIdentity || '')
        .trim()
        .toLowerCase();
      if (currentIdentity === normTarget) {
        const nextEntry = pool.values().next().value;
        if (nextEntry) {
          this.inMemoryOAuthTokens.set(providerType, {
            accessToken: nextEntry.accessToken,
            refreshToken: nextEntry.refreshToken,
            expiresAt: nextEntry.expiresAt,
          });
          this.connectionMeta.set(providerType, { ...nextEntry.meta });
          if (nextEntry.baseURL) {
            this.providerBaseUrls.set(providerType, nextEntry.baseURL);
          } else {
            this.providerBaseUrls.delete(providerType);
          }
          if (nextEntry.model) {
            this.providerModels.set(providerType, nextEntry.model);
          }
        } else {
          this.oauthAccountPool.delete(providerType);
          this.inMemoryOAuthTokens.delete(providerType);
          this.providerBaseUrls.delete(providerType);
          this.connectionMeta.delete(providerType);
        }
      }
      this.saveToDisk();
      return this.getProviderConnections();
    }

    this.inMemoryKeys.delete(providerType);
    this.inMemoryOAuthTokens.delete(providerType);
    this.oauthAccountPool.delete(providerType);
    this.providerModels.delete(providerType);
    this.providerBaseUrls.delete(providerType);
    this.connectionMeta.delete(providerType);
    this.saveToDisk();
    return this.getProviderConnections();
  }

  public switchProviderAccount(
    providerType: CloudProviderId,
    accountIdentity: string
  ): ProviderConnectionInfo[] {
    this.ensureLoaded();
    const normTarget = accountIdentity.trim().toLowerCase();
    const pool = this.oauthAccountPool.get(providerType);
    const target = pool?.get(normTarget);
    if (!target) {
      return this.getProviderConnections();
    }
    this.inMemoryOAuthTokens.set(providerType, {
      accessToken: target.accessToken,
      refreshToken: target.refreshToken,
      expiresAt: target.expiresAt,
    });
    this.connectionMeta.set(providerType, { ...target.meta });
    if (target.baseURL) {
      this.providerBaseUrls.set(providerType, target.baseURL);
    } else {
      this.providerBaseUrls.delete(providerType);
    }
    if (target.model && target.meta.availableModels.includes(target.model)) {
      this.providerModels.set(providerType, target.model);
    } else if (target.meta.availableModels.length > 0) {
      const currentModel = this.providerModels.get(providerType);
      if (!currentModel || !target.meta.availableModels.includes(currentModel)) {
        this.providerModels.set(providerType, target.meta.availableModels[0]);
      }
    }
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
    } else {
      this.providerBaseUrls.delete(params.providerType);
    }
    if (
      params.status === 'connected' &&
      params.availableModels.length > 0 &&
      params.subscription?.thirdPartyExecutionPermitted !== false
    ) {
      const existingModel = this.providerModels.get(params.providerType);
      if (!existingModel || !params.availableModels.includes(existingModel)) {
        this.providerModels.set(params.providerType, params.availableModels[0]);
      }
    }

    const nextMeta: StoredConnectionMeta = {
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
    };
    this.connectionMeta.set(params.providerType, nextMeta);

    if (params.status === 'connected' && params.accessToken) {
      const identityKey = (params.accountIdentity || 'default-oauth-account').trim().toLowerCase();
      let pool = this.oauthAccountPool.get(params.providerType);
      if (!pool) {
        pool = new Map();
        this.oauthAccountPool.set(params.providerType, pool);
      }
      const existingAcct = pool.get(identityKey);
      pool.set(identityKey, {
        accessToken: params.accessToken,
        refreshToken: params.refreshToken || existingAcct?.refreshToken,
        expiresAt: params.expiresAt,
        meta: { ...nextMeta },
        baseURL: params.baseURL?.trim() || undefined,
        model: this.providerModels.get(params.providerType),
      });
    }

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

      const staleWithoutExpiry =
        !oauth.expiresAt &&
        (!meta?.lastValidatedAt || meta.lastValidatedAt <= Date.now() - 45 * 60_000);
      const needsRefresh = Boolean(
        oauth.refreshToken &&
          ((oauth.expiresAt && oauth.expiresAt <= Date.now() + 30_000) || staleWithoutExpiry)
      );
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

    const apiKey =
      this.inMemoryKeys.get(providerType)?.trim() ||
      (process.env.VITEST || process.env.NODE_ENV === 'test'
        ? this.getApiKey(providerType)
        : undefined);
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

      const pool = this.oauthAccountPool.get(providerType);
      const identityKey = (meta.accountIdentity || 'default-oauth-account').trim().toLowerCase();
      const existingAcct = pool?.get(identityKey);
      if (existingAcct) {
        existingAcct.accessToken = accessToken;
        existingAcct.refreshToken = refreshToken || existingAcct.refreshToken;
        existingAcct.expiresAt = expiresAt;
        existingAcct.meta = { ...meta };
      }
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
    const nextUsage: ProviderUsageSummary | undefined = prev?.usage
      ? {
          ...prev.usage,
          ...(status === 'usage_limit_reached'
            ? {
                syncStatus: 'exhausted',
                syncError: error,
              }
            : {}),
        }
      : status === 'usage_limit_reached'
        ? {
            source: 'runtime_error',
            syncStatus: 'exhausted',
            lastSyncedAt: Date.now(),
            summaryText: error,
          }
        : undefined;

    this.connectionMeta.set(providerType, {
      authMethod: prev?.authMethod ?? null,
      accessLayer: prev?.accessLayer ?? null,
      accountIdentity: prev?.accountIdentity,
      organizationName: prev?.organizationName,
      projectId: prev?.projectId,
      eligibleProjects: prev?.eligibleProjects,
      subscription: prev?.subscription,
      availableModels: prev?.availableModels ?? [],
      discoveredModelsMeta: prev?.discoveredModelsMeta,
      usage: nextUsage,
      status,
      lastValidatedAt: Date.now(),
      error,
      recoveryHint,
    });
    this.saveToDisk();
    return this.getProviderConnections().find((c) => c.providerType === providerType)!;
  }

  public markModelQuotaExhausted(
    providerType: CloudProviderId,
    modelId: string,
    details: {
      reason: string;
      resetAt?: string;
      metric?: string;
      markProviderLimit?: boolean;
    }
  ): ProviderConnectionInfo {
    this.ensureLoaded();
    const prev = this.connectionMeta.get(providerType);
    const nowMs = Date.now();
    const prevUsage: ProviderUsageSummary = prev?.usage || {
      source: 'runtime_error',
      syncStatus: 'exhausted',
      lastSyncedAt: nowMs,
      summaryText: details.reason,
    };

    const exhaustedModels = {
      ...(prevUsage.exhaustedModels || {}),
      [modelId]: {
        reason: details.reason,
        resetAt: details.resetAt,
        metric: details.metric,
      },
    };

    const quotaGroups = prevUsage.quotaGroups?.map((g) => {
      const matchesMetric = details.metric && g.metric === details.metric;
      const matchesModel = !g.modelIds?.length || g.modelIds.includes(modelId);
      if (matchesMetric || (matchesModel && !details.metric)) {
        return {
          ...g,
          remaining: 0,
          remainingPercent: 0,
          exhausted: true,
          resetAt: details.resetAt || g.resetAt,
        };
      }
      return g;
    });

    const discoveredModelsMeta = prev?.discoveredModelsMeta?.map((m) =>
      m.id === modelId
        ? {
            ...m,
            quotaExhausted: true,
            quotaResetAt: details.resetAt,
            restrictionReason: details.reason,
          }
        : m
    );

    const nextStatus: ProviderConnectionStatus = details.markProviderLimit
      ? 'usage_limit_reached'
      : prev?.status || 'usage_limit_reached';

    this.connectionMeta.set(providerType, {
      authMethod: prev?.authMethod ?? null,
      accessLayer: prev?.accessLayer ?? null,
      accountIdentity: prev?.accountIdentity,
      organizationName: prev?.organizationName,
      projectId: prev?.projectId,
      eligibleProjects: prev?.eligibleProjects,
      subscription: prev?.subscription,
      availableModels: prev?.availableModels ?? [],
      discoveredModelsMeta,
      usage: {
        ...prevUsage,
        syncStatus: 'exhausted',
        lastSyncedAt: nowMs,
        resetAt: details.resetAt || prevUsage.resetAt,
        syncError: details.reason,
        exhaustedModels,
        quotaGroups,
      },
      status: nextStatus,
      lastValidatedAt: nowMs,
      error: details.markProviderLimit ? details.reason : prev?.error,
      recoveryHint: details.markProviderLimit
        ? 'Wait for quota reset, switch to another model/provider, or connect a Developer API key explicitly.'
        : prev?.recoveryHint,
    });
    this.saveToDisk();
    return this.getProviderConnections().find((c) => c.providerType === providerType)!;
  }

  public validateModelExecution(
    providerType: AgentProtocol.SupportedProviderType,
    modelId: string
  ): { allowed: boolean; reason?: string } {
    if (providerType === 'local') return { allowed: true };
    this.ensureLoaded();
    const meta = this.connectionMeta.get(providerType as CloudProviderId);
    if (!meta) return { allowed: true };

    if (meta.status === 'unsupported_subscription_auth') {
      return {
        allowed: false,
        reason:
          meta.error ||
          meta.subscription?.explanation ||
          `Account authentication for ${providerType} does not authorize direct model execution.`,
      };
    }

    if (meta.usage?.exhaustedModels && meta.usage.exhaustedModels[modelId]) {
      const ex = meta.usage.exhaustedModels[modelId];
      const resetMs = ex.resetAt ? Date.parse(ex.resetAt) : NaN;
      if (!Number.isFinite(resetMs) || resetMs > Date.now()) {
        return {
          allowed: false,
          reason: `Model '${modelId}' quota is exhausted (${ex.reason})${ex.resetAt ? ` until ${ex.resetAt}` : ''}.`,
        };
      }
    }

    if (meta.discoveredModelsMeta && meta.discoveredModelsMeta.length > 0) {
      const foundMeta = meta.discoveredModelsMeta.find((m) => m.id === modelId);
      if (foundMeta && !foundMeta.available) {
        return {
          allowed: false,
          reason:
            foundMeta.unavailableReason ||
            `Model '${modelId}' is restricted or unsupported for chat execution on your connected account.`,
        };
      }
      if (!foundMeta && meta.availableModels.length > 0 && !meta.availableModels.includes(modelId)) {
        return {
          allowed: false,
          reason: `Model '${modelId}' is not included in the verified model catalogue (${meta.availableModels.slice(0, 6).join(', ')}).`,
        };
      }
    } else if (meta.availableModels && meta.availableModels.length > 0 && !meta.availableModels.includes(modelId)) {
      return {
        allowed: false,
        reason: `Model '${modelId}' is not included in the verified model catalogue for your connected account.`,
      };
    }

    return { allowed: true };
  }

  public async refreshProviderModels(
    providerType?: CloudProviderId,
    endpoints?: {
      serviceUsageBaseUrl?: string;
      monitoringBaseUrl?: string;
    }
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
          if (pt === 'gemini' && cred.kind === 'oauth_bearer') {
            meta.usage = await discoverGoogleQuotaAndUsage({
              accessToken: cred.token,
              projectId: cred.projectId || meta.projectId,
              availableModels: discoveryRes.models,
              serviceUsageBaseUrl: endpoints?.serviceUsageBaseUrl || cred.baseURL,
              monitoringBaseUrl: endpoints?.monitoringBaseUrl || cred.baseURL,
              signal: controller.signal,
            });
            meta.status =
              meta.usage.syncStatus === 'exhausted' ? 'usage_limit_reached' : 'connected';
          } else if (meta.status === 'usage_limit_reached') {
            // Retain exhaustion if still inside window; clear stale expired entries
            const nowMs = Date.now();
            const remainingExhausted: Record<string, { resetAt?: string; reason: string; metric?: string }> = {};
            if (meta.usage?.exhaustedModels) {
              for (const [mId, ex] of Object.entries(meta.usage.exhaustedModels)) {
                const resetMs = ex.resetAt ? Date.parse(ex.resetAt) : NaN;
                if (Number.isFinite(resetMs) && resetMs > nowMs) {
                  remainingExhausted[mId] = ex;
                }
              }
            }
            if (Object.keys(remainingExhausted).length === 0) {
              meta.status = 'connected';
              if (meta.usage) {
                meta.usage.exhaustedModels = undefined;
                meta.usage.syncStatus = 'unavailable';
              }
            }
          }
          meta.lastValidatedAt = Date.now();
          meta.error = undefined;
          const currentModel = this.providerModels.get(pt);
          if (!currentModel || !discoveryRes.models.includes(currentModel)) {
            this.providerModels.set(pt, discoveryRes.models[0]);
          }
          this.connectionMeta.set(pt, meta);
        } else if (!discoveryRes.ok && meta) {
          const classified = this.classifyProviderHttpError(
            pt,
            discoveryRes.status,
            discoveryRes.errorBody || ''
          );
          meta.status = classified.status;
          meta.error = classified.error;
          meta.recoveryHint = classified.recoveryHint;
          meta.lastValidatedAt = Date.now();
          this.connectionMeta.set(pt, meta);
        }
      } catch {
        // Non-fatal: preserve existing valid credentials and cached models
      } finally {
        clearTimeout(timer);
      }
    }

    for (const pt of targets) {
      this.syncActiveAccountToPool(pt);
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
    modelsMeta?: DiscoveredModelMetadata[];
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
          status: res.models.length > 0 ? 'connected' : 'requires_attention',
          availableModels: res.models,
          modelsMeta: res.modelsMeta,
          accountIdentity: 'Gemini Developer API Key',
          ...(res.models.length === 0
            ? { error: 'Gemini API key authenticated, but no chat-capable models were returned.' }
            : {}),
        };
      }

      if (providerType === 'openai') {
        const res = await discoverOpenAIModels({ credential: apiKey, baseURL, signal: controller.signal });
        if (!res.ok) {
          return this.classifyProviderHttpError(providerType, res.status, res.errorBody || '');
        }
        return {
          status: res.models.length > 0 ? 'connected' : 'requires_attention',
          availableModels: res.models,
          modelsMeta: res.modelsMeta,
          accountIdentity: 'OpenAI API Organization',
          ...(res.models.length === 0
            ? { error: 'OpenAI API key authenticated, but no chat-capable models were returned.' }
            : {}),
        };
      }

      // Anthropic
      const res = await discoverAnthropicModels({ apiKey, baseURL, signal: controller.signal });
      if (!res.ok) {
        return this.classifyProviderHttpError(providerType, res.status, res.errorBody || '');
      }
      return {
        status: res.models.length > 0 ? 'connected' : 'requires_attention',
        availableModels: res.models,
        modelsMeta: res.modelsMeta,
        accountIdentity: 'Anthropic Console API Key',
        ...(res.models.length === 0
          ? { error: 'Anthropic API key authenticated, but no models were returned.' }
          : {}),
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
