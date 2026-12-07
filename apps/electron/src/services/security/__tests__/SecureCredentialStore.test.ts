import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { SecureCredentialStore } from '../SecureCredentialStore';

describe('SecureCredentialStore', () => {
  let tmpDir: string;
  let customConfigPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secure-cred-test-'));
    customConfigPath = path.join(tmpDir, 'ai-credentials.json');
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  it('initializes with default supported providers and no configured keys', () => {
    const store = new SecureCredentialStore(customConfigPath);
    const config = store.getProviderConfig();

    expect(config.activeProvider).toBe('gemini');
    expect(config.providers.length).toBe(3);

    const anthropic = config.providers.find((p) => p.type === 'anthropic');
    expect(anthropic).toBeDefined();
    expect(anthropic?.isConfigured).toBe(false);
    expect(anthropic?.defaultModel).toBe('claude-3-5-sonnet-20241022');

    const gemini = config.providers.find((p) => p.type === 'gemini');
    expect(gemini).toBeDefined();
    expect(gemini?.isConfigured).toBe(false);
  });

  it('securely stores, persists, and retrieves API keys without leaking in getProviderConfig', () => {
    const store1 = new SecureCredentialStore(customConfigPath);

    const setResult = store1.setProviderConfig({
      providerType: 'openai',
      apiKey: 'sk-test-secret-key-12345',
      model: 'gpt-4o-mini',
    });

    expect(setResult.success).toBe(true);
    expect(setResult.isConfigured).toBe(true);

    // API key should be retrievable internally for worker execution
    expect(store1.getApiKey('openai')).toBe('sk-test-secret-key-12345');
    expect(store1.getModel('openai')).toBe('gpt-4o-mini');
    expect(store1.getActiveProvider()).toBe('openai');

    // Public renderer config MUST NOT leak the raw API key
    const config = store1.getProviderConfig();
    expect(config.activeProvider).toBe('openai');
    const openai = config.providers.find((p) => p.type === 'openai');
    expect(openai?.isConfigured).toBe(true);
    expect((openai as any).apiKey).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain('sk-test-secret-key-12345');

    // Reload in a fresh store instance from disk
    const store2 = new SecureCredentialStore(customConfigPath);
    expect(store2.getActiveProvider()).toBe('openai');
    expect(store2.getApiKey('openai')).toBe('sk-test-secret-key-12345');
    expect(store2.getModel('openai')).toBe('gpt-4o-mini');
  });

  it('falls back to environment variables when no key is explicitly stored in file', () => {
    process.env.GEMINI_API_KEY = 'gemini-env-secret-key';
    const store = new SecureCredentialStore(customConfigPath);

    const config = store.getProviderConfig();
    const gemini = config.providers.find((p) => p.type === 'gemini');
    expect(gemini?.isConfigured).toBe(true);
    expect(store.getApiKey('gemini')).toBe('gemini-env-secret-key');
  });

  it('handles clearing of API keys by setting empty string', () => {
    const store = new SecureCredentialStore(customConfigPath);
    store.setProviderConfig({
      providerType: 'anthropic',
      apiKey: 'sk-ant-test-key',
    });
    expect(store.getApiKey('anthropic')).toBe('sk-ant-test-key');

    store.setProviderConfig({
      providerType: 'anthropic',
      apiKey: '',
    });
    expect(store.getApiKey('anthropic')).toBeUndefined();
    expect(store.getProviderConfig().providers.find((p) => p.type === 'anthropic')?.isConfigured).toBe(
      false
    );
  });

  it('fails closed in production when safeStorage encryption is unavailable and never persists plaintext secrets', () => {
    const prevProd = process.env.IS_PACKAGED;
    try {
      process.env.IS_PACKAGED = 'true';
      const store = new SecureCredentialStore(customConfigPath);
      expect(() =>
        (store as any).encryptString('sk-should-fail-in-prod-without-safeStorage')
      ).toThrow('Electron safeStorage');
      expect(fs.existsSync(customConfigPath)).toBe(false);
    } finally {
      if (prevProd !== undefined) process.env.IS_PACKAGED = prevProd;
      else delete process.env.IS_PACKAGED;
    }
  });

  it('persists fallbackEncryptedOAuthToken and refreshToken across restarts and isolates per user', () => {
    const store1 = new SecureCredentialStore(customConfigPath);
    store1.setActiveUserId('user-alpha');
    store1.saveOAuthConnection({
      providerType: 'gemini',
      status: 'connected',
      authMethod: 'google_cloud_adc',
      accessLayer: 'official_third_party_subscription',
      accountIdentity: 'alpha@gmail.com',
      projectId: 'proj-alpha',
      availableModels: ['gemini-3.5-flash-lite'],
      accessToken: 'ya29.fallback-access-alpha',
      refreshToken: '1//fallback-refresh-alpha',
      expiresAt: Date.now() + 3600_000,
    });

    // Reload for same user on restart
    const store2 = new SecureCredentialStore(customConfigPath);
    store2.setActiveUserId('user-alpha');
    const credAlpha = store2.getExecutionCredential('gemini');
    expect(credAlpha.kind).toBe('oauth_bearer');
    if (credAlpha.kind === 'oauth_bearer') {
      expect(credAlpha.token).toBe('ya29.fallback-access-alpha');
      expect(credAlpha.refreshToken).toBe('1//fallback-refresh-alpha');
      expect(credAlpha.projectId).toBe('proj-alpha');
    }

    // Switching account isolates credentials completely
    store2.setActiveUserId('user-beta');
    expect(store2.getExecutionCredential('gemini').kind).toBe('blocked');
    store2.setActiveUserId('user-alpha');
    expect(store2.getExecutionCredential('gemini').kind).toBe('oauth_bearer');
  });

  it('defers encryptedOAuthToken and refreshToken decryption until Electron app.whenReady and preserves them across early saves', async () => {
    let electronReady = false;
    vi.resetModules();
    vi.doMock('electron', () => ({
      app: {
        isPackaged: false,
        isReady: () => electronReady,
        getPath: () => tmpDir,
      },
      safeStorage: {
        isEncryptionAvailable: () => electronReady,
        encryptString: (plain: string) => Buffer.from(`MOCKSAFE:${plain}`, 'utf8'),
        decryptString: (buf: Buffer) => {
          const s = buf.toString('utf8');
          if (!s.startsWith('MOCKSAFE:')) throw new Error('Invalid ciphertext');
          return s.slice('MOCKSAFE:'.length);
        },
      },
    }));

    try {
      const { SecureCredentialStore: MockedStore } = await import('../SecureCredentialStore');

      // Initial session while Electron IS ready encrypts OAuth tokens using safeStorage
      electronReady = true;
      const writer = new MockedStore(customConfigPath);
      writer.saveOAuthConnection({
        providerType: 'gemini',
        status: 'connected',
        authMethod: 'google_cloud_adc',
        accessLayer: 'official_third_party_subscription',
        accountIdentity: 'safe@gmail.com',
        projectId: 'proj-safe-1',
        availableModels: ['gemini-3.5-flash-lite'],
        accessToken: 'ya29.safestorage-access',
        refreshToken: '1//safestorage-refresh',
        expiresAt: Date.now() + 3600_000,
      });

      const onDisk = JSON.parse(fs.readFileSync(customConfigPath, 'utf8'));
      expect(onDisk.providers.gemini.encryptedOAuthToken).toBeTruthy();
      expect(onDisk.providers.gemini.encryptedOAuthRefreshToken).toBeTruthy();
      expect(JSON.stringify(onDisk)).not.toContain('ya29.safestorage-access');

      // Simulated cold restart BEFORE app.whenReady() (electronReady === false)
      electronReady = false;
      const restarted = new MockedStore(customConfigPath);
      expect((restarted as any).pendingEncryptedReload).toBe(true);

      // An early save before app.whenReady() MUST NOT overwrite encrypted OAuth tokens
      restarted.setProviderConfig({ providerType: 'openai', model: 'gpt-4o' });
      const stillOnDisk = JSON.parse(fs.readFileSync(customConfigPath, 'utf8'));
      expect(stillOnDisk.providers.gemini.encryptedOAuthToken).toBe(
        onDisk.providers.gemini.encryptedOAuthToken
      );
      expect(stillOnDisk.providers.gemini.encryptedOAuthRefreshToken).toBe(
        onDisk.providers.gemini.encryptedOAuthRefreshToken
      );

      // Once Electron is ready, ensureLoaded() / getExecutionCredential() restores OAuth tokens
      electronReady = true;
      const restored = restarted.getExecutionCredential('gemini');
      expect(restored.kind).toBe('oauth_bearer');
      if (restored.kind === 'oauth_bearer') {
        expect(restored.token).toBe('ya29.safestorage-access');
        expect(restored.refreshToken).toBe('1//safestorage-refresh');
        expect(restored.projectId).toBe('proj-safe-1');
      }
    } finally {
      vi.doUnmock('electron');
      vi.resetModules();
    }
  });
});
