import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFile, spawn } from 'child_process';
import { app } from 'electron';
import { autoUpdater, type UpdateInfo } from 'electron-updater';
import {
  Channels,
  ProtocolVersion,
  ResponseEnvelope,
  UpdateProtocol,
} from '@ag/protocol';
import { IService, ILifecycleService, IIpcService } from './IService';
import { ServiceIds } from './ServiceIds';
import { IpcContext } from '../ipc/IpcContext';
import { WindowService } from './WindowService';

const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const DISMISS_SUPPRESSION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const clean = v.trim().replace(/^v/i, '');
    const [core, pre] = clean.split('-', 2);
    const nums = core.split('.').map((n) => parseInt(n, 10) || 0);
    return { major: nums[0] || 0, minor: nums[1] || 0, patch: nums[2] || 0, pre: pre || '' };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

export function isPrereleaseVersion(v: string): boolean {
  return v.trim().includes('-');
}

export function isTrustedUpdateUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol === 'https:') return true;
    // Allow loopback HTTP only when explicitly testing a controlled local release server
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Development feeds are an opt-in test hook. Packaged clients always use the
 * GitHub release provider embedded by electron-builder and its SHA-512 checks. */
export function resolveCustomUpdateFeed(isPackaged: boolean, rawFeed: string | undefined): string {
  return isPackaged ? '' : (rawFeed || '').trim();
}

export type UpdateErrorClassification =
  | 'no_published_releases'
  | 'network_error'
  | 'auth_error'
  | 'invalid_feed'
  | 'malformed_metadata'
  | 'generic_error';

export function classifyUpdateError(err: unknown): {
  kind: UpdateErrorClassification;
  message: string;
  recoveryHint: string;
} {
  const raw = String((err as any)?.message || err || '').trim();
  const lower = raw.toLowerCase();

  // GitHub updater throws "No published versions on GitHub" when no release has been published yet.
  // Never misclassify missing releases as "You are up to date."
  if (
    lower.includes('no published versions on github') ||
    lower.includes('unable to find latest version on github')
  ) {
    return {
      kind: 'no_published_releases',
      message: 'No published release available.',
      recoveryHint: 'No release has been published to the configured update channel yet.',
    };
  }

  if (
    /enotfound|econnrefused|econnreset|etimedout|err_internet_disconnected|err_name_not_resolved|fetch failed|network/i.test(
      raw
    )
  ) {
    return {
      kind: 'network_error',
      message: 'Unable to reach the update server due to a network error.',
      recoveryHint: 'Check your internet connection and retry from Settings → About → Updates.',
    };
  }

  if (/\b(401|403)\b|unauthorized|forbidden|authentication|rate limit/i.test(raw)) {
    return {
      kind: 'auth_error',
      message: 'Update server rejected the request due to authentication or permissions.',
      recoveryHint: 'Verify update feed access permissions and try again later.',
    };
  }

  if (/sha-?512|integrity|malformed|invalid.*metadata|parse|yaml/i.test(raw)) {
    return {
      kind: 'malformed_metadata',
      message: 'Release metadata is malformed or failed integrity validation.',
      recoveryHint: 'Do not install unverified updates. Retry later or contact release support.',
    };
  }

  if (/https|feed|404|500|502|503|504/i.test(raw)) {
    return {
      kind: 'invalid_feed',
      message: raw || 'Configured update feed is unavailable.',
      recoveryHint: 'Verify the update feed configuration or try again later.',
    };
  }

  return {
    kind: 'generic_error',
    message: raw || 'Unable to check for updates.',
    recoveryHint: 'Retry from Settings → About → Updates.',
  };
}

export class UpdateService implements IService, ILifecycleService, IIpcService {
  public readonly id = ServiceIds.Update;
  public readonly dependencies = [ServiceIds.Window];

  private preferencesPath: string;
  private preferences: UpdateProtocol.UpdatePreferences = {
    autoCheckEnabled: true,
    channel: 'stable',
  };
  private state: UpdateProtocol.UpdateStateSnapshot;
  private startupTimer: NodeJS.Timeout | null = null;
  private periodicTimer: NodeJS.Timeout | null = null;
  private activeAbortController: AbortController | null = null;

  constructor(
    private windowService: WindowService,
    private getActiveWork?: () => UpdateProtocol.ActiveWorkSummary
  ) {
    const userData = app?.getPath ? app.getPath('userData') : process.cwd();
    this.preferencesPath = path.join(userData, 'update-preferences.json');
    this.loadPreferences();
    this.state = {
      currentVersion: this.getCurrentVersion(),
      channel: this.preferences.channel,
      status: 'idle',
      autoCheckEnabled: this.preferences.autoCheckEnabled,
      popupVisible: false,
    };
  }

  private getCurrentVersion(): string {
    return process.env.GRAVITRON_APP_VERSION || app?.getVersion?.() || '1.0.0';
  }

  private loadPreferences(): void {
    try {
      if (fs.existsSync(this.preferencesPath)) {
        const raw = JSON.parse(fs.readFileSync(this.preferencesPath, 'utf8'));
        this.preferences = {
          autoCheckEnabled: raw.autoCheckEnabled !== false,
          channel: raw.channel === 'beta' ? 'beta' : 'stable',
          dismissedVersion: typeof raw.dismissedVersion === 'string' ? raw.dismissedVersion : undefined,
          dismissedAt: typeof raw.dismissedAt === 'number' ? raw.dismissedAt : undefined,
        };
      }
    } catch {
      // keep defaults
    }
  }

  private savePreferences(): void {
    try {
      fs.mkdirSync(path.dirname(this.preferencesPath), { recursive: true });
      fs.writeFileSync(this.preferencesPath, JSON.stringify(this.preferences, null, 2), 'utf8');
    } catch {
      // ignore write errors
    }
  }

  private updateState(patch: Partial<UpdateProtocol.UpdateStateSnapshot>): void {
    this.state = {
      ...this.state,
      ...patch,
      currentVersion: this.getCurrentVersion(),
      channel: this.preferences.channel,
      autoCheckEnabled: this.preferences.autoCheckEnabled,
    };
    try {
      this.windowService.broadcast(Channels.Update.OnStateChanged, this.state);
    } catch {
      // ignore broadcast errors before window ready
    }
  }

  public async initialize(): Promise<void> {
    this.configureAutoUpdater();
  }

  private configureAutoUpdater(): void {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.allowPrerelease = this.preferences.channel === 'beta';

    const customFeed = resolveCustomUpdateFeed(app.isPackaged, process.env.GRAVITRON_UPDATE_FEED_URL);
    if (customFeed) {
      if (!isTrustedUpdateUrl(customFeed)) {
        console.warn('[UpdateService] Rejected insecure GRAVITRON_UPDATE_FEED_URL (HTTPS required).');
      } else {
        autoUpdater.setFeedURL({
          provider: 'generic',
          url: customFeed,
          channel: this.preferences.channel === 'beta' ? 'beta' : 'latest',
        });
      }
    }

    autoUpdater.removeAllListeners();

    autoUpdater.on('checking-for-update', () => {
      this.updateState({ status: 'checking', error: undefined, recoveryHint: undefined });
    });

    autoUpdater.on('update-available', (info: UpdateInfo) => {
      this.handleAvailableUpdateInfo(info, false);
    });

    autoUpdater.on('update-not-available', () => {
      this.updateState({
        status: 'not_available',
        lastCheckedAt: Date.now(),
        availableRelease: undefined,
        popupVisible: false,
        error: undefined,
        recoveryHint: `You are up to date (v${this.getCurrentVersion()}).`,
      });
    });

    autoUpdater.on('download-progress', (p) => {
      const remainingBytes = Math.max(0, (p.total || 0) - (p.transferred || 0));
      const etaSeconds =
        p.bytesPerSecond && p.bytesPerSecond > 0
          ? Math.round(remainingBytes / p.bytesPerSecond)
          : undefined;
      this.updateState({
        status: 'downloading',
        progress: {
          percent: Math.min(100, Math.max(0, Math.round(p.percent || 0))),
          transferredBytes: p.transferred || 0,
          totalBytes: p.total || 0,
          bytesPerSecond: p.bytesPerSecond || undefined,
          etaSeconds,
        },
      });
    });

    autoUpdater.on('update-downloaded', async (event) => {
      await this.handleDownloadedArtifact(event.downloadedFile, event.sha512);
    });

    autoUpdater.on('error', (err) => {
      const classified = classifyUpdateError(err);
      if (classified.kind === 'no_published_releases') {
        this.updateState({
          status: 'no_published_release',
          lastCheckedAt: Date.now(),
          availableRelease: undefined,
          popupVisible: false,
          error: undefined,
          recoveryHint: classified.recoveryHint,
        });
        return;
      }
      this.updateState({
        status: 'error',
        error: classified.message,
        recoveryHint: classified.recoveryHint,
      });
    });
  }

  private handleAvailableUpdateInfo(info: UpdateInfo, manualCheck: boolean): void {
    const version = String(info.version || '').trim();
    const current = this.getCurrentVersion();
    if (!version || compareSemver(version, current) <= 0) {
      this.updateState({
        status: 'not_available',
        lastCheckedAt: Date.now(),
        popupVisible: false,
        error: undefined,
        recoveryHint: `You are up to date (v${current}).`,
      });
      return;
    }

    if (this.preferences.channel === 'stable' && isPrereleaseVersion(version)) {
      this.updateState({
        status: 'not_available',
        lastCheckedAt: Date.now(),
        popupVisible: false,
        error: undefined,
        recoveryHint: `You are up to date (v${current}).`,
      });
      return;
    }

    const firstFile = Array.isArray(info.files) && info.files.length > 0 ? info.files[0] : undefined;
    const notesRaw = typeof info.releaseNotes === 'string'
      ? info.releaseNotes
      : Array.isArray(info.releaseNotes)
        ? info.releaseNotes.map((n: any) => n?.note || '').join('\n')
        : '';
    const releaseNotes = notesRaw
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*]\s*/, '').trim())
      .filter(Boolean)
      .slice(0, 6);

    const release: UpdateProtocol.UpdateReleaseInfo = {
      version,
      channel: this.preferences.channel,
      releaseDate: info.releaseDate,
      releaseNotes:
        releaseNotes.length > 0
          ? releaseNotes
          : ['Stability, performance, and security improvements for Gravitron IDE.'],
      downloadUrl: firstFile?.url || '',
      sha512: firstFile?.sha512 || (info as any).sha512 || '',
      sizeBytes: firstFile?.size,
      requiresRestart: true,
      isPrerelease: isPrereleaseVersion(version),
    };

    const isDismissed =
      !manualCheck &&
      this.preferences.dismissedVersion === version &&
      this.preferences.dismissedAt &&
      Date.now() - this.preferences.dismissedAt < DISMISS_SUPPRESSION_MS;

    this.updateState({
      status: 'available',
      lastCheckedAt: Date.now(),
      availableRelease: release,
      popupVisible: !isDismissed,
      error: undefined,
      recoveryHint: undefined,
    });
  }

  public async start(): Promise<void> {
    if (this.preferences.autoCheckEnabled && (app.isPackaged || resolveCustomUpdateFeed(false, process.env.GRAVITRON_UPDATE_FEED_URL))) {
      this.startupTimer = setTimeout(() => {
        void this.checkForUpdates(false);
      }, 8_000);
      this.periodicTimer = setInterval(() => {
        void this.checkForUpdates(false);
      }, DEFAULT_CHECK_INTERVAL_MS);
    }
  }

  public async stop(): Promise<void> {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.activeAbortController?.abort();
  }

  public async dispose(): Promise<void> {
    await this.stop();
  }

  public async health(): Promise<boolean> {
    return true;
  }

  public getState(): UpdateProtocol.UpdateStateSnapshot {
    return {
      ...this.state,
      activeWork: this.getActiveWork?.(),
    };
  }

  public async checkForUpdates(manual = true): Promise<UpdateProtocol.UpdateStateSnapshot> {
    if (this.state.status === 'downloading' || this.state.status === 'verifying') {
      return this.getState();
    }

    const customFeed = resolveCustomUpdateFeed(app.isPackaged, process.env.GRAVITRON_UPDATE_FEED_URL);
    if (!app.isPackaged && !customFeed) {
      this.updateState({
        status: 'not_available',
        lastCheckedAt: Date.now(),
        error: undefined,
        recoveryHint:
          'Automatic update checks run against packaged releases. Set GRAVITRON_UPDATE_FEED_URL to test in development.',
      });
      return this.getState();
    }

    this.updateState({ status: 'checking', error: undefined, recoveryHint: undefined });

    try {
      // Use direct generic YAML feed parser when custom local/https feed is configured
      // so both local two-version verification and generic HTTPS feeds work deterministically.
      if (customFeed) {
        if (!isTrustedUpdateUrl(customFeed)) {
          throw new Error('Update feed URL must use HTTPS.');
        }
        const ymlName = this.preferences.channel === 'beta' ? 'beta.yml' : 'latest.yml';
        const feedUrl = `${customFeed.replace(/\/+$/, '')}/${ymlName}`;
        const res = await fetch(feedUrl);
        if (!res.ok) {
          throw new Error(`Update server returned HTTP ${res.status} for ${ymlName}`);
        }
        const ymlText = await res.text();
        const parsed = this.parseUpdateYml(ymlText, customFeed);
        if (!parsed || !parsed.version || !parsed.sha512 || !parsed.downloadUrl) {
          throw new Error('Release metadata is invalid or missing SHA-512 integrity digest.');
        }
        if (!isTrustedUpdateUrl(parsed.downloadUrl)) {
          throw new Error('Update artifact URL is not HTTPS.');
        }
        this.handleAvailableUpdateInfo(
          {
            version: parsed.version,
            files: [{ url: parsed.downloadUrl, sha512: parsed.sha512, size: parsed.sizeBytes }],
            path: parsed.downloadUrl,
            sha512: parsed.sha512,
            releaseDate: parsed.releaseDate || new Date().toISOString(),
            releaseNotes: parsed.releaseNotes.join('\n'),
          } as UpdateInfo,
          manual
        );
        return this.getState();
      }

      const result = await autoUpdater.checkForUpdates();
      if (!result || !result.updateInfo) {
        this.updateState({
          status: 'no_published_release',
          lastCheckedAt: Date.now(),
          error: undefined,
          recoveryHint: 'No published release metadata was returned by the update server.',
        });
      }
    } catch (err: any) {
      const classified = classifyUpdateError(err);
      if (classified.kind === 'no_published_releases') {
        this.updateState({
          status: 'no_published_release',
          lastCheckedAt: Date.now(),
          availableRelease: undefined,
          popupVisible: false,
          error: undefined,
          recoveryHint: classified.recoveryHint,
        });
      } else {
        this.updateState({
          status: 'error',
          lastCheckedAt: Date.now(),
          error: classified.message,
          recoveryHint: classified.recoveryHint,
        });
      }
    }
    return this.getState();
  }

  private parseUpdateYml(
    ymlText: string,
    baseFeedUrl: string
  ): UpdateProtocol.UpdateReleaseInfo | null {
    const versionMatch = ymlText.match(/^version:\s*['"]?([^\s'"]+)['"]?/m);
    const shaMatch = ymlText.match(/^\s*sha512:\s*['"]?([A-Za-z0-9+/=]+)['"]?/m);
    const pathMatch = ymlText.match(/^path:\s*['"]?([^\r\n'"]+)['"]?/m) || ymlText.match(/^\s*-\s*url:\s*['"]?([^\r\n'"]+)['"]?/m);
    const sizeMatch = ymlText.match(/^\s*size:\s*(\d+)/m);
    const dateMatch = ymlText.match(/^releaseDate:\s*['"]?([^\r\n'"]+)['"]?/m);

    if (!versionMatch || !shaMatch || !pathMatch) return null;
    const rawPath = pathMatch[1].trim();
    const downloadUrl = /^https?:\/\//i.test(rawPath)
      ? rawPath
      : `${baseFeedUrl.replace(/\/+$/, '')}/${encodeURIComponent(rawPath)}`;

    return {
      version: versionMatch[1].trim(),
      channel: this.preferences.channel,
      releaseDate: dateMatch?.[1]?.trim(),
      releaseNotes: ['New release available for Gravitron IDE.'],
      downloadUrl,
      sha512: shaMatch[1].trim(),
      sizeBytes: sizeMatch ? parseInt(sizeMatch[1], 10) : undefined,
      requiresRestart: true,
      isPrerelease: isPrereleaseVersion(versionMatch[1].trim()),
    };
  }

  public async downloadUpdate(): Promise<UpdateProtocol.UpdateStateSnapshot> {
    if (!this.state.availableRelease) {
      this.updateState({
        status: 'error',
        error: 'No validated update is currently available to download.',
      });
      return this.getState();
    }

    const customFeed = resolveCustomUpdateFeed(app.isPackaged, process.env.GRAVITRON_UPDATE_FEED_URL);
    if (customFeed) {
      return await this.downloadAndVerifyFromCustomFeed(this.state.availableRelease);
    }

    this.updateState({
      status: 'downloading',
      progress: { percent: 0, transferredBytes: 0, totalBytes: this.state.availableRelease.sizeBytes || 0 },
      error: undefined,
    });
    try {
      await autoUpdater.downloadUpdate();
    } catch (err: any) {
      this.updateState({
        status: 'error',
        error: err?.message || 'Update download failed.',
        recoveryHint: 'Retry the download or check your internet connection.',
      });
    }
    return this.getState();
  }

  private async downloadAndVerifyFromCustomFeed(
    release: UpdateProtocol.UpdateReleaseInfo
  ): Promise<UpdateProtocol.UpdateStateSnapshot> {
    if (!isTrustedUpdateUrl(release.downloadUrl)) {
      this.updateState({
        status: 'error',
        error: 'Blocked non-HTTPS update artifact URL.',
      });
      return this.getState();
    }

    this.activeAbortController?.abort();
    const controller = new AbortController();
    this.activeAbortController = controller;

    const updatesDir = path.join(app.getPath('userData'), 'pending-updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    const targetFile = path.join(updatesDir, `Gravitron-IDE-Setup-${release.version}.exe`);
    const tmpFile = `${targetFile}.part`;

    this.updateState({
      status: 'downloading',
      progress: { percent: 0, transferredBytes: 0, totalBytes: release.sizeBytes || 0 },
      error: undefined,
      recoveryHint: undefined,
    });

    try {
      const res = await fetch(release.downloadUrl, { signal: controller.signal });
      if (!res.ok || !res.body) {
        throw new Error(`Failed to download update package (HTTP ${res.status}).`);
      }

      const totalBytes =
        Number(res.headers.get('content-length') || 0) || release.sizeBytes || 0;
      let transferredBytes = 0;
      const startedAt = Date.now();

      const out = fs.createWriteStream(tmpFile);
      const reader = res.body.getReader();

      try {
        let reading = true;
        while (reading) {
          const { done, value } = await reader.read();
          if (done) {
            reading = false;
            break;
          }
          if (value) {
            out.write(Buffer.from(value));
            transferredBytes += value.byteLength;
            const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
            const bytesPerSecond = Math.round(transferredBytes / elapsedSec);
            const percent = totalBytes > 0 ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100)) : 0;
            const etaSeconds =
              totalBytes > 0 && bytesPerSecond > 0
                ? Math.round((totalBytes - transferredBytes) / bytesPerSecond)
                : undefined;
            this.updateState({
              status: 'downloading',
              progress: { percent, transferredBytes, totalBytes, bytesPerSecond, etaSeconds },
            });
          }
        }
      } finally {
        await new Promise<void>((resolve) => out.end(resolve));
      }

      fs.renameSync(tmpFile, targetFile);
      await this.handleDownloadedArtifact(targetFile, release.sha512);
    } catch (err: any) {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // Ignore cleanup failure
      }
      if (controller.signal.aborted) {
        this.updateState({ status: 'cancelled', progress: undefined });
      } else {
        this.updateState({
          status: 'error',
          error: err?.message || 'Failed to download update package.',
          recoveryHint: 'Check your connection and click Retry.',
        });
      }
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }

    return this.getState();
  }

  public cancelDownload(): UpdateProtocol.UpdateStateSnapshot {
    this.activeAbortController?.abort();
    this.updateState({ status: 'cancelled', progress: undefined });
    return this.getState();
  }

  private async handleDownloadedArtifact(
    filePath: string,
    expectedSha512?: string
  ): Promise<void> {
    this.updateState({ status: 'verifying' });

    const expected = expectedSha512 || this.state.availableRelease?.sha512;
    if (!expected) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup failure
      }
      this.updateState({
        status: 'error',
        error: 'Missing SHA-512 digest in release metadata. Update rejected for security.',
      });
      return;
    }

    const actualSha512 = await this.computeFileSha512(filePath);
    const expectedBuf = Buffer.from(expected, 'base64');
    const actualBuf = Buffer.from(actualSha512, 'base64');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup failure
      }
      this.updateState({
        status: 'error',
        error: 'Downloaded update failed SHA-512 integrity verification (corrupted or tampered file).',
        recoveryHint: 'The tampered file was deleted. Retry downloading from the official source.',
      });
      return;
    }

    const sig = await this.verifyAuthenticodeSignature(filePath);
    const requireSig = process.env.GRAVITRON_REQUIRE_SIGNATURE === 'true';
    const expectedPublisher = (process.env.GRAVITRON_EXPECTED_PUBLISHER || '').trim();

    if ((requireSig || expectedPublisher) && (!sig.signed || !sig.trustedPublisher)) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup failure
      }
      this.updateState({
        status: 'error',
        signatureVerification: sig,
        error: `Update signature verification failed: ${sig.statusMessage}`,
        recoveryHint: 'Only properly signed packages from the expected publisher may be installed.',
      });
      return;
    }

    this.updateState({
      status: 'ready',
      downloadedFilePath: filePath,
      signatureVerification: sig,
      activeWork: this.getActiveWork?.(),
      popupVisible: true,
    });
  }

  private computeFileSha512(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha512');
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('base64')));
      stream.on('error', reject);
    });
  }

  private verifyAuthenticodeSignature(
    filePath: string
  ): Promise<UpdateProtocol.SignatureVerificationResult> {
    if (process.platform !== 'win32') {
      return Promise.resolve({
        checked: false,
        signed: false,
        trustedPublisher: false,
        statusMessage: 'Authenticode check applies to Windows builds only.',
      });
    }
    const expectedPublisher = (process.env.GRAVITRON_EXPECTED_PUBLISHER || '').trim();
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'param($p) $s = Get-AuthenticodeSignature -FilePath $p; [PSCustomObject]@{ Status = [string]$s.Status; StatusMessage = $s.StatusMessage; Subject = $s.SignerCertificate.Subject } | ConvertTo-Json -Compress',
          filePath,
        ],
        { timeout: 15_000 },
        (err, stdout) => {
          if (err) {
            resolve({
              checked: true,
              signed: false,
              trustedPublisher: false,
              statusMessage: `Signature inspection failed: ${err.message}`,
            });
            return;
          }
          try {
            const parsed = JSON.parse(stdout.trim() || '{}');
            const isValid = parsed.Status === 'Valid';
            const subject = typeof parsed.Subject === 'string' ? parsed.Subject : undefined;
            const publisherOk =
              isValid && (!expectedPublisher || Boolean(subject && subject.includes(expectedPublisher)));
            resolve({
              checked: true,
              signed: isValid,
              trustedPublisher: publisherOk,
              publisherSubject: subject,
              statusMessage: parsed.StatusMessage || parsed.Status || 'Unknown signature status',
            });
          } catch {
            resolve({
              checked: true,
              signed: false,
              trustedPublisher: false,
              statusMessage: 'Unable to parse Authenticode signature output.',
            });
          }
        }
      );
    });
  }

  public installAndRestart(options?: { force?: boolean }): {
    installing: boolean;
    deferred?: boolean;
    activeWork?: UpdateProtocol.ActiveWorkSummary;
    error?: string;
  } {
    if (this.state.status !== 'ready') {
      return { installing: false, error: 'Update is not ready to install.' };
    }

    const activeWork = this.getActiveWork?.();
    if (activeWork?.hasActiveWork && !options?.force) {
      this.updateState({ activeWork });
      return { installing: false, deferred: true, activeWork };
    }

    this.updateState({ status: 'installing' });

    if (this.state.downloadedFilePath && resolveCustomUpdateFeed(app.isPackaged, process.env.GRAVITRON_UPDATE_FEED_URL)) {
      const installerPath = this.state.downloadedFilePath;
      if (!fs.existsSync(installerPath)) {
        this.updateState({ status: 'error', error: 'Downloaded installer file is missing.' });
        return { installing: false, error: 'Downloaded installer file is missing.' };
      }
      const child = spawn(installerPath, ['/S'], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      setTimeout(() => app.quit(), 400);
      return { installing: true };
    }

    setImmediate(() => {
      autoUpdater.quitAndInstall(false, true);
    });
    return { installing: true };
  }

  public dismissPopup(rememberVersion = true): UpdateProtocol.UpdateStateSnapshot {
    if (rememberVersion && this.state.availableRelease?.version) {
      this.preferences.dismissedVersion = this.state.availableRelease.version;
      this.preferences.dismissedAt = Date.now();
      this.savePreferences();
    }
    this.updateState({ popupVisible: false });
    return this.getState();
  }

  public setPreferences(
    patch: Partial<Pick<UpdateProtocol.UpdatePreferences, 'autoCheckEnabled' | 'channel'>>
  ): UpdateProtocol.UpdateStateSnapshot {
    if (typeof patch.autoCheckEnabled === 'boolean') {
      this.preferences.autoCheckEnabled = patch.autoCheckEnabled;
    }
    if (patch.channel === 'stable' || patch.channel === 'beta') {
      this.preferences.channel = patch.channel;
      autoUpdater.allowPrerelease = patch.channel === 'beta';
    }
    this.savePreferences();
    this.updateState({});
    return this.getState();
  }

  public registerHandlers(): Array<{
    channel: string;
    handler: (payload: any, ctx: IpcContext) => Promise<any>;
  }> {
    return [
      {
        channel: Channels.Update.GetStateRequest,
        handler: async (_payload: void, ctx: IpcContext) => {
          const response: ResponseEnvelope<UpdateProtocol.UpdateStateSnapshot> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: this.getState(),
          };
          return response;
        },
      },
      {
        channel: Channels.Update.CheckForUpdatesRequest,
        handler: async (payload: { manual?: boolean }, ctx: IpcContext) => {
          const state = await this.checkForUpdates(payload?.manual !== false);
          const response: ResponseEnvelope<UpdateProtocol.UpdateStateSnapshot> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: state,
          };
          return response;
        },
      },
      {
        channel: Channels.Update.DownloadUpdateRequest,
        handler: async (_payload: void, ctx: IpcContext) => {
          const state = await this.downloadUpdate();
          const response: ResponseEnvelope<UpdateProtocol.UpdateStateSnapshot> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: state,
          };
          return response;
        },
      },
      {
        channel: Channels.Update.CancelDownloadRequest,
        handler: async (_payload: void, ctx: IpcContext) => {
          const state = this.cancelDownload();
          const response: ResponseEnvelope<UpdateProtocol.UpdateStateSnapshot> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: state,
          };
          return response;
        },
      },
      {
        channel: Channels.Update.InstallAndRestartRequest,
        handler: async (payload: { force?: boolean }, ctx: IpcContext) => {
          const result = this.installAndRestart(payload);
          const response: ResponseEnvelope<typeof result> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: result,
          };
          return response;
        },
      },
      {
        channel: Channels.Update.DismissUpdateRequest,
        handler: async (payload: { rememberVersion?: boolean }, ctx: IpcContext) => {
          const state = this.dismissPopup(payload?.rememberVersion !== false);
          const response: ResponseEnvelope<UpdateProtocol.UpdateStateSnapshot> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: state,
          };
          return response;
        },
      },
      {
        channel: Channels.Update.SetPreferencesRequest,
        handler: async (
          payload: Partial<Pick<UpdateProtocol.UpdatePreferences, 'autoCheckEnabled' | 'channel'>>,
          ctx: IpcContext
        ) => {
          const state = this.setPreferences(payload || {});
          const response: ResponseEnvelope<UpdateProtocol.UpdateStateSnapshot> = {
            version: ProtocolVersion.V1,
            requestId: ctx.requestId,
            payload: state,
          };
          return response;
        },
      },
    ];
  }
}
