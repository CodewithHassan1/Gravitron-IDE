import { app, dialog } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Channels } from '@ag/protocol';
import type { IService, IIpcService, IpcHandlerRegistration } from './IService';
import { ServiceId, ServiceIds } from './ServiceIds';
import {
  ALLOWED_EXTENSION_PERMISSIONS,
  DefaultDockerIsolationChecker,
  DockerIsolationChecker,
  ExtensionCommandExecutionResult,
  ExtensionHostLogEntry,
  ExtensionHostNotification,
  ExtensionIsolationAvailability,
  ExtensionIsolationBackend,
  ExtensionPermission,
  IsolatedExtensionInstance,
  SUPPORTED_EXTENSION_API_VERSION,
} from './ExtensionHostRunner';

import {
  abortAllEgressRequests,
  abortEgressForExtension,
  EgressFetchRequest,
  EgressFetchResult,
  executeGuardedEgressFetch,
  normalizeAllowedDomain,
} from './ExtensionEgressGuard';
import { getOpenVsxExtension, searchOpenVsx } from './OpenVsxRegistry';

export type ExtensionRuntimeStatus =
  | 'stopped'
  | 'running'
  | 'failed'
  | 'unsupported'
  | 'blocked_isolation_unavailable';

export interface ExtensionCommandContribution {
  command: string;
  title: string;
  category?: string;
}

export interface ExtensionAuditEntry {
  timestamp: number;
  action:
    | 'install'
    | 'uninstall'
    | 'activate'
    | 'deactivate'
    | 'crash'
    | 'network_grant'
    | 'network_revoke'
    | 'egress_allowed'
    | 'egress_denied'
    | 'isolation_blocked';
  extensionId: string;
  detail: string;
  host?: string;
  networkMode?: 'none' | 'egress_proxy_approved';
}

export interface InstalledExtensionRecord {
  id: string;
  name: string;
  displayName: string;
  publisher: string;
  version: string;
  description: string;
  categories: string[];
  permissions: ExtensionPermission[];
  invalidPermissions?: string[];
  unsupportedContributions?: string[];
  apiVersion?: string;
  main?: string;
  installPath: string;
  enabled: boolean;
  installedAt: number;
  commands: ExtensionCommandContribution[];
  registeredCommands: string[];
  runtimeStatus: ExtensionRuntimeStatus;
  backend: ExtensionIsolationBackend;
  networkRequested: boolean;
  networkApproved: boolean;
  networkActive: boolean;
  allowedDomains: string[];
  activatedAt?: number;
  workspaceMounted?: string | null;
  lastError?: string;
  error?: string;
}

interface ExtensionStateFile {
  disabledIds: string[];
  approvedNetworkIds: string[];
  allowedDomainsById: Record<string, string[]>;
  globalNetworkAllowRules?: string[];
  globalNetworkDenyRules?: string[];
}

interface ExtensionRuntimeState {
  status: ExtensionRuntimeStatus;
  instance?: IsolatedExtensionInstance;
  registeredCommands: string[];
  activatedAt?: number;
  workspaceMounted?: string | null;
  lastError?: string;
  logs: ExtensionHostLogEntry[];
  notifications: ExtensionHostNotification[];
}

export interface ExtensionServiceOptions {
  extensionsDir?: string;
  stateFilePath?: string;
  dockerChecker?: DockerIsolationChecker;
  activationTimeoutMs?: number;
  commandTimeoutMs?: number;
  egressTestOverrides?: {
    allowHttp?: boolean;
    allowLoopbackForTest?: boolean;
    lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  };
}

const UNSUPPORTED_VSCODE_CONTRIBUTION_KEYS = [
  'views',
  'viewsContainers',
  'webviews',
  'customEditors',
  'debuggers',
  'authentication',
  'menus',
  'keybindings',
  'languages',
  'grammars',
  'themes',
  'configuration',
  'taskDefinitions',
];

const ALLOWED_PERMISSION_SET = new Set<string>(ALLOWED_EXTENSION_PERMISSIONS);

function isSupportedApiVersion(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed === '1.0' || trimmed === '1.0.0' || trimmed === '^1.0.0' || trimmed === '^1.0';
}

function resolveSafeMainPath(extDir: string, mainField: unknown): { relativePosix?: string; error?: string } {
  if (typeof mainField !== 'string' || !mainField.trim()) {
    return { error: 'Manifest must declare a "main" entrypoint script (e.g., "index.js").' };
  }
  const raw = mainField.trim();
  if (raw.includes('\0') || path.isAbsolute(raw)) {
    return { error: 'Manifest "main" must be a relative path inside the extension directory.' };
  }
  const resolvedRoot = path.resolve(extDir);
  const resolvedMain = path.resolve(resolvedRoot, raw);
  if (resolvedMain !== resolvedRoot && !resolvedMain.startsWith(resolvedRoot + path.sep)) {
    return { error: 'Manifest "main" escapes the extension directory.' };
  }
  if (!fs.existsSync(resolvedMain)) {
    return { error: `Extension entrypoint not found: ${raw}` };
  }
  const stat = fs.statSync(resolvedMain);
  if (!stat.isFile()) {
    return { error: `Extension entrypoint is not a file: ${raw}` };
  }
  const realRoot = fs.realpathSync(resolvedRoot);
  const realMain = fs.realpathSync(resolvedMain);
  if (realMain !== realRoot && !realMain.startsWith(realRoot + path.sep)) {
    return { error: 'Extension entrypoint symlink escapes the extension directory.' };
  }
  const rel = path.relative(realRoot, realMain).split(path.sep).join('/');
  return { relativePosix: rel };
}

export class ExtensionService implements IService, IIpcService {
  public readonly id = ServiceIds.Extensions;
  public readonly dependencies: readonly ServiceId[] = [];

  private extensionsDir: string;
  private stateFilePath: string;
  private auditFilePath: string;
  private dockerChecker: DockerIsolationChecker;
  private activationTimeoutMs: number;
  private commandTimeoutMs: number;
  private egressTestOverrides?: ExtensionServiceOptions['egressTestOverrides'];
  private runtimes = new Map<string, ExtensionRuntimeState>();

  constructor(options: ExtensionServiceOptions = {}) {
    this.extensionsDir = options.extensionsDir ?? path.join(os.homedir(), '.gravitron', 'extensions');
    if (options.stateFilePath) {
      this.stateFilePath = options.stateFilePath;
    } else {
      let userData = os.tmpdir();
      try {
        if (app?.getPath) {
          userData = app.getPath('userData');
        }
      } catch {
        userData = os.tmpdir();
      }
      this.stateFilePath = path.join(userData, 'extensions-state.json');
    }
    this.auditFilePath = path.join(path.dirname(this.stateFilePath), 'extensions-audit.jsonl');
    this.dockerChecker = options.dockerChecker ?? new DefaultDockerIsolationChecker();
    this.activationTimeoutMs = options.activationTimeoutMs ?? 15000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 15000;
    this.egressTestOverrides = options.egressTestOverrides;
  }

  public async initialize(): Promise<void> {}
  public async start(): Promise<void> {}

  public async stop(): Promise<void> {
    const activeIds = Array.from(this.runtimes.keys());
    await Promise.all(activeIds.map((id) => this.deactivateExtension(id).catch(() => undefined)));
  }

  public dispose(): void {
    for (const rt of this.runtimes.values()) {
      if (rt.instance) {
        void rt.instance.forceStop();
      }
    }
    this.runtimes.clear();
  }

  private loadState(): ExtensionStateFile {
    try {
      if (fs.existsSync(this.stateFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
        return {
          disabledIds: Array.isArray(parsed?.disabledIds) ? parsed.disabledIds : [],
          approvedNetworkIds: Array.isArray(parsed?.approvedNetworkIds) ? parsed.approvedNetworkIds : [],
          allowedDomainsById:
            parsed?.allowedDomainsById && typeof parsed.allowedDomainsById === 'object'
              ? parsed.allowedDomainsById
              : {},
          globalNetworkAllowRules: Array.isArray(parsed?.globalNetworkAllowRules)
            ? parsed.globalNetworkAllowRules
            : [],
          globalNetworkDenyRules: Array.isArray(parsed?.globalNetworkDenyRules)
            ? parsed.globalNetworkDenyRules
            : [],
        };
      }
    } catch {
      // ignore corrupt state
    }
    return { disabledIds: [], approvedNetworkIds: [], allowedDomainsById: {} };
  }

  private appendAudit(entry: Omit<ExtensionAuditEntry, 'timestamp'>): void {
    try {
      const dir = path.dirname(this.auditFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const record: ExtensionAuditEntry = { timestamp: Date.now(), ...entry };
      fs.appendFileSync(this.auditFilePath, JSON.stringify(record) + '\n', 'utf8');
    } catch {
      // Do not fail extension operation if audit disk write fails
    }
  }

  public async getAuditLog(limit = 50): Promise<ExtensionAuditEntry[]> {
    try {
      if (!fs.existsSync(this.auditFilePath)) return [];
      const lines = fs
        .readFileSync(this.auditFilePath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const slice = lines.slice(-Math.max(1, Math.min(limit, 200)));
      const entries: ExtensionAuditEntry[] = [];
      for (const line of slice) {
        try {
          entries.push(JSON.parse(line));
        } catch {
          // skip corrupt line
        }
      }
      return entries.reverse();
    } catch {
      return [];
    }
  }

  private saveState(state: ExtensionStateFile): void {
    const dir = path.dirname(this.stateFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.stateFilePath, JSON.stringify(state, null, 2), 'utf8');
  }

  private parseManifest(
    extDir: string,
    disabledIds: Set<string>,
    approvedNetworkIds: Set<string> = new Set(),
    allowedDomainsById: Record<string, string[]> = {}
  ): InstalledExtensionRecord | null {
    const pkgPath = path.join(extDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const name = String(pkg.name || '').trim();
      const version = String(pkg.version || '').trim();
      if (!name || !version) {
        return {
          id: path.basename(extDir),
          name: path.basename(extDir),
          displayName: path.basename(extDir),
          publisher: 'unknown',
          version: '0.0.0',
          description: 'Invalid extension manifest (missing name or version).',
          categories: [],
          permissions: [],
          installPath: extDir,
          enabled: false,
          installedAt: 0,
          commands: [],
          registeredCommands: [],
          runtimeStatus: 'failed',
          backend: 'docker_isolated',
          networkRequested: false,
          networkApproved: false,
          networkActive: false,
          allowedDomains: [],
          error: 'Invalid package.json: missing name or version',
          lastError: 'Invalid package.json: missing name or version',
        };
      }

      const publisher = String(pkg.publisher || 'local').trim();
      const id = `${publisher}.${name}`;
      const commands: ExtensionCommandContribution[] = Array.isArray(pkg.contributes?.commands)
        ? pkg.contributes.commands
            .filter((c: any) => c && typeof c.command === 'string' && typeof c.title === 'string')
            .map((c: any) => ({
              command: c.command.trim(),
              title: c.title.trim(),
              category: typeof c.category === 'string' ? c.category : displayNameFallback(pkg.displayName, name),
            }))
        : [];

      const rawApiVersion =
        typeof pkg.gravitronApiVersion === 'string'
          ? pkg.gravitronApiVersion.trim()
          : typeof pkg.engines?.gravitron === 'string'
            ? pkg.engines.gravitron.trim()
            : undefined;

      const unsupportedContributions: string[] = [];
      if (pkg.contributes && typeof pkg.contributes === 'object') {
        for (const key of UNSUPPORTED_VSCODE_CONTRIBUTION_KEYS) {
          if (pkg.contributes[key] !== undefined) {
            unsupportedContributions.push(key);
          }
        }
      }

      const validPermissions: ExtensionPermission[] = [];
      const invalidPermissions: string[] = [];
      if (Array.isArray(pkg.permissions)) {
        for (const p of pkg.permissions) {
          if (typeof p !== 'string') continue;
          const trimmed = p.trim();
          if (ALLOWED_PERMISSION_SET.has(trimmed)) {
            if (!validPermissions.includes(trimmed as ExtensionPermission)) {
              validPermissions.push(trimmed as ExtensionPermission);
            }
          } else {
            invalidPermissions.push(trimmed);
          }
        }
      } else if (commands.length > 0 && isSupportedApiVersion(rawApiVersion)) {
        validPermissions.push('commands');
      }

      const mainCheck = resolveSafeMainPath(extDir, pkg.main);

      let compatibilityError: string | undefined;
      let isUnsupported = false;

      if (!rawApiVersion) {
        isUnsupported = true;
        compatibilityError = pkg.engines?.vscode
          ? `Unsupported VS Code extension (engines.vscode=${String(pkg.engines.vscode)}). Gravitron requires gravitronApiVersion "${SUPPORTED_EXTENSION_API_VERSION}".`
          : `Missing gravitronApiVersion. Gravitron Extension Host supports API v${SUPPORTED_EXTENSION_API_VERSION}.`;
      } else if (!isSupportedApiVersion(rawApiVersion)) {
        isUnsupported = true;
        compatibilityError = `Unsupported gravitronApiVersion "${rawApiVersion}". Supported version: "${SUPPORTED_EXTENSION_API_VERSION}".`;
      } else if (invalidPermissions.length > 0) {
        isUnsupported = true;
        compatibilityError = `Unsupported or disallowed permission(s): ${invalidPermissions.join(', ')}. Allowed: ${ALLOWED_EXTENSION_PERMISSIONS.join(', ')}.`;
      } else if (mainCheck.error) {
        compatibilityError = mainCheck.error;
      }

      const rt = this.runtimes.get(id);
      let runtimeStatus: ExtensionRuntimeStatus = 'stopped';
      let lastError: string | undefined = rt?.lastError;

      if (isUnsupported) {
        runtimeStatus = 'unsupported';
        lastError = compatibilityError;
      } else if (compatibilityError) {
        runtimeStatus = 'failed';
        lastError = compatibilityError;
      } else if (rt) {
        runtimeStatus = rt.status;
      }

      const stat = fs.statSync(pkgPath);
      const networkRequested = validPermissions.includes('network:access');
      const networkApproved = networkRequested && approvedNetworkIds.has(id);
      const networkActive = Boolean(rt?.status === 'running' && rt.instance?.isNetworkEnabled());
      const allowedDomains = Array.isArray(allowedDomainsById[id]) ? allowedDomainsById[id] : [];
      return {
        id,
        name,
        displayName: String(pkg.displayName || name),
        publisher,
        version,
        description: String(pkg.description || 'Local Gravitron extension package.'),
        categories: Array.isArray(pkg.categories) ? pkg.categories.map(String) : ['Other'],
        permissions: validPermissions,
        invalidPermissions: invalidPermissions.length > 0 ? invalidPermissions : undefined,
        unsupportedContributions: unsupportedContributions.length > 0 ? unsupportedContributions : undefined,
        apiVersion: rawApiVersion,
        main: mainCheck.relativePosix,
        installPath: extDir,
        enabled: !disabledIds.has(id),
        installedAt: stat.mtimeMs,
        commands,
        registeredCommands: rt?.registeredCommands ?? [],
        runtimeStatus,
        backend: rt?.instance?.getBackend() ?? (process.platform === 'win32' ? 'windows_appcontainer' : 'docker_isolated'),
        networkRequested,
        networkApproved,
        networkActive,
        allowedDomains,
        activatedAt: rt?.activatedAt,
        workspaceMounted: rt?.workspaceMounted ?? null,
        lastError,
        error: compatibilityError,
      };
    } catch (err: any) {
      return {
        id: path.basename(extDir),
        name: path.basename(extDir),
        displayName: path.basename(extDir),
        publisher: 'unknown',
        version: '0.0.0',
        description: 'Failed to parse extension manifest.',
        categories: [],
        permissions: [],
        installPath: extDir,
        enabled: false,
        installedAt: 0,
        commands: [],
        registeredCommands: [],
        runtimeStatus: 'failed',
        backend: 'docker_isolated',
        networkRequested: false,
        networkApproved: false,
        networkActive: false,
        allowedDomains: [],
        error: err?.message || 'Manifest parse error',
        lastError: err?.message || 'Manifest parse error',
      };
    }
  }

  public async getHostStatus(): Promise<
    ExtensionIsolationAvailability & {
      apiVersion: string;
      runningCount: number;
      runningExtensionIds: string[];
    }
  > {
    const availability = await this.dockerChecker.checkAvailability();
    const runningExtensionIds: string[] = [];
    for (const [id, rt] of this.runtimes.entries()) {
      if (rt.status === 'running' && rt.instance?.isRunning()) {
        runningExtensionIds.push(id);
      }
    }
    return {
      ...availability,
      apiVersion: SUPPORTED_EXTENSION_API_VERSION,
      runningCount: runningExtensionIds.length,
      runningExtensionIds,
    };
  }

  public async listExtensions(): Promise<{ extensions: InstalledExtensionRecord[]; extensionsDir: string }> {
    const state = this.loadState();
    const disabled = new Set(state.disabledIds);
    const approvedNet = new Set(state.approvedNetworkIds);
    const extensions: InstalledExtensionRecord[] = [];

    if (fs.existsSync(this.extensionsDir)) {
      for (const entry of fs.readdirSync(this.extensionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const parsed = this.parseManifest(
          path.join(this.extensionsDir, entry.name),
          disabled,
          approvedNet,
          state.allowedDomainsById
        );
        if (parsed) extensions.push(parsed);
      }
    }

    extensions.sort((a, b) => a.displayName.localeCompare(b.displayName));
    return { extensions, extensionsDir: this.extensionsDir };
  }

  public async installFromFolder(folderPath?: string): Promise<{ installed?: InstalledExtensionRecord; cancelled?: boolean }> {
    let targetDir = folderPath;
    if (!targetDir) {
      const picked = await dialog.showOpenDialog({
        title: 'Select Extension Folder (containing package.json)',
        properties: ['openDirectory'],
      });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { cancelled: true };
      }
      targetDir = picked.filePaths[0];
    }

    const resolvedSrc = path.resolve(targetDir);
    const pkgPath = path.join(resolvedSrc, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      throw new Error('Selected folder does not contain a package.json extension manifest.');
    }

    let pkg: any;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (err: any) {
      throw new Error(`Invalid package.json JSON: ${err?.message || 'parse error'}`);
    }

    const name = String(pkg.name || '').trim();
    const version = String(pkg.version || '').trim();
    const publisher = String(pkg.publisher || 'local').trim();
    if (!name || !version) {
      throw new Error('Extension package.json must specify both "name" and "version".');
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(name) || !/^[a-zA-Z0-9._-]+$/.test(publisher)) {
      throw new Error('Extension "name" and "publisher" may only contain letters, digits, ".", "_", and "-".');
    }

    const id = `${publisher}.${name}`;

    // Reject duplicate extension IDs cleanly rather than silently overwriting
    const existing = (await this.listExtensions()).extensions.find((e) => e.id === id);
    if (existing) {
      throw new Error(
        `Duplicate extension ID "${id}" is already installed (v${existing.version}). Uninstall it before reinstalling.`
      );
    }

    // Validate entrypoint containment if API version is supported (reject traversal on install)
    const rawApiVersion =
      typeof pkg.gravitronApiVersion === 'string'
        ? pkg.gravitronApiVersion.trim()
        : typeof pkg.engines?.gravitron === 'string'
          ? pkg.engines.gravitron.trim()
          : undefined;
    if (isSupportedApiVersion(rawApiVersion)) {
      const mainCheck = resolveSafeMainPath(resolvedSrc, pkg.main);
      if (mainCheck.error) {
        throw new Error(`Invalid extension manifest: ${mainCheck.error}`);
      }
      if (Array.isArray(pkg.permissions)) {
        const badPerms = pkg.permissions.filter(
          (p: unknown) => typeof p !== 'string' || !ALLOWED_PERMISSION_SET.has(p.trim())
        );
        if (badPerms.length > 0) {
          throw new Error(
            `Manifest declares unsupported permission(s): ${badPerms.join(', ')}. Allowed: ${ALLOWED_EXTENSION_PERMISSIONS.join(', ')}.`
          );
        }
      }
    }

    const safeSlug = `${publisher}.${name}-${version}`.replace(/[^a-zA-Z0-9._-]/g, '_');
    const resolvedRoot = path.resolve(this.extensionsDir);
    const destDir = path.resolve(resolvedRoot, safeSlug);
    if (!destDir.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Unsafe extension destination path rejected.');
    }

    if (!fs.existsSync(resolvedRoot)) fs.mkdirSync(resolvedRoot, { recursive: true });
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.cpSync(resolvedSrc, destDir, { recursive: true });

    const state = this.loadState();
    state.disabledIds = state.disabledIds.filter((x) => x !== id);
    // Network permission is NEVER auto-approved on install
    state.approvedNetworkIds = state.approvedNetworkIds.filter((x) => x !== id);
    this.saveState(state);

    const installed = this.parseManifest(destDir, new Set(state.disabledIds), new Set(state.approvedNetworkIds));
    if (!installed) throw new Error('Failed to verify installed extension manifest.');
    this.appendAudit({
      action: 'install',
      extensionId: installed.id,
      detail: `Installed v${installed.version} (permissions: ${installed.permissions.join(', ') || 'none'})`,
    });
    return { installed };
  }

  public async activateExtension(
    id: string,
    workspacePath?: string
  ): Promise<{
    ok: boolean;
    extension?: InstalledExtensionRecord;
    error?: string;
    code?: string;
    notifications?: ExtensionHostNotification[];
    logs?: ExtensionHostLogEntry[];
  }> {
    const list = await this.listExtensions();
    const target = list.extensions.find((e) => e.id === id);
    if (!target) {
      return { ok: false, error: `Extension "${id}" is not installed.`, code: 'NOT_INSTALLED' };
    }
    if (!target.enabled) {
      return {
        ok: false,
        extension: target,
        error: `Extension "${id}" is disabled. Enable it before starting.`,
        code: 'EXTENSION_DISABLED',
      };
    }
    if (target.runtimeStatus === 'unsupported' || target.error || !target.main) {
      return {
        ok: false,
        extension: target,
        error: target.error || `Extension "${id}" is not compatible with Gravitron Extension API v${SUPPORTED_EXTENSION_API_VERSION}.`,
        code: 'UNSUPPORTED_EXTENSION',
      };
    }

    // Check Docker isolation availability — FAIL CLOSED, never fall back to host execution.
    const isolation = await this.dockerChecker.checkAvailability();
    if (!isolation.available) {
      const reason = `Docker isolation unavailable (fail-closed, host execution refused): ${isolation.reason || 'Docker daemon not reachable.'}`;
      this.runtimes.set(id, {
        status: 'blocked_isolation_unavailable',
        registeredCommands: [],
        lastError: reason,
        logs: [],
        notifications: [],
      });
      this.appendAudit({
        action: 'isolation_blocked',
        extensionId: id,
        detail: reason,
      });
      const updated = (await this.listExtensions()).extensions.find((e) => e.id === id);
      return {
        ok: false,
        extension: updated,
        error: reason,
        code: 'ISOLATION_UNAVAILABLE',
      };
    }

    // Stop any previous instance for this extension
    await this.deactivateExtension(id);

    // Validate optional workspacePath
    let validatedWorkspace: string | undefined;
    if (workspacePath && typeof workspacePath === 'string' && workspacePath.trim()) {
      const resolvedWs = path.resolve(workspacePath.trim());
      if (fs.existsSync(resolvedWs) && fs.statSync(resolvedWs).isDirectory()) {
        validatedWorkspace = fs.realpathSync(resolvedWs);
      }
    }

    const networkApproved = target.networkRequested && target.networkApproved;
    const instance = new IsolatedExtensionInstance({
      extensionId: target.id,
      extensionDir: target.installPath,
      mainRelativePath: target.main,
      permissions: target.permissions,
      backend: isolation.backend,
      windowsLauncherPath: isolation.launcherPath,
      networkApproved,
      allowedDomains: target.allowedDomains,
      onEgressFetch: async (req: EgressFetchRequest): Promise<EgressFetchResult> => {
        // Re-check live persisted state on every request so revocation and global deny rules are instant
        const liveState = this.loadState();
        const isStillApproved =
          target.networkRequested && liveState.approvedNetworkIds.includes(target.id);
        const liveDomains = Array.from(
          new Set([
            ...(liveState.allowedDomainsById[target.id] || []),
            ...(liveState.globalNetworkAllowRules || []),
          ])
        );
        const liveDeniedDomains = liveState.globalNetworkDenyRules || [];
        return await executeGuardedEgressFetch(req, {
          extensionId: target.id,
          networkApproved: isStillApproved,
          allowedDomains: liveDomains,
          deniedDomains: liveDeniedDomains,
          allowHttp: this.egressTestOverrides?.allowHttp,
          allowLoopbackForTest: this.egressTestOverrides?.allowLoopbackForTest,
          lookupFn: this.egressTestOverrides?.lookupFn,
          onAudit: (entry) => {
            this.appendAudit({
              action: entry.decision === 'allowed' ? 'egress_allowed' : 'egress_denied',
              extensionId: entry.extensionId,
              host: entry.host,
              detail: entry.reason,
              networkMode: isStillApproved ? 'egress_proxy_approved' : 'none',
            });
          },
        });
      },
      workspacePath: target.permissions.includes('workspace:read') ? validatedWorkspace : undefined,
      activationTimeoutMs: this.activationTimeoutMs,
      commandTimeoutMs: this.commandTimeoutMs,
      onExit: ({ code, signal, stderr }) => {
        const current = this.runtimes.get(id);
        if (current && current.instance === instance) {
          const crashDetail =
            stderr || `Isolated extension host crashed (exit code=${code}, signal=${signal}).`;
          this.runtimes.set(id, {
            status: 'failed',
            registeredCommands: [],
            lastError: crashDetail,
            logs: current.logs,
            notifications: current.notifications,
          });
          this.appendAudit({
            action: 'crash',
            extensionId: id,
            detail: crashDetail,
          });
        }
      },
    });

    try {
      const activation = await instance.startAndActivate();
      this.runtimes.set(id, {
        status: 'running',
        instance,
        registeredCommands: activation.registeredCommands,
        activatedAt: Date.now(),
        workspaceMounted: target.permissions.includes('workspace:read') ? (validatedWorkspace ?? null) : null,
        lastError: undefined,
        logs: activation.logs,
        notifications: activation.notifications,
      });
      this.appendAudit({
        action: 'activate',
        extensionId: id,
        detail: `Activated in ${instance.getBackend()} host (OS network denied; ${activation.registeredCommands.length} commands)`,
        networkMode: instance.isNetworkEnabled() ? 'egress_proxy_approved' : 'none',
      });
      const updated = (await this.listExtensions()).extensions.find((e) => e.id === id);
      return {
        ok: true,
        extension: updated,
        notifications: activation.notifications,
        logs: activation.logs,
      };
    } catch (err: any) {
      await instance.forceStop();
      const errMsg = err?.message || 'Failed to activate extension inside isolated host.';
      this.runtimes.set(id, {
        status: 'failed',
        registeredCommands: [],
        lastError: errMsg,
        logs: [],
        notifications: [],
      });
      const updated = (await this.listExtensions()).extensions.find((e) => e.id === id);
      return {
        ok: false,
        extension: updated,
        error: errMsg,
        code: 'ACTIVATION_FAILED',
      };
    }
  }

  public async deactivateExtension(id: string): Promise<{ extensions: InstalledExtensionRecord[] }> {
    const rt = this.runtimes.get(id);
    if (rt?.instance) {
      await rt.instance.stop();
    }
    this.runtimes.delete(id);
    return { extensions: (await this.listExtensions()).extensions };
  }

  public async executeCommand(
    extensionId: string,
    command: string,
    args: unknown[] = []
  ): Promise<ExtensionCommandExecutionResult> {
    const started = Date.now();
    if (!extensionId || !command) {
      return {
        ok: false,
        command: command || '',
        error: 'Both extensionId and command are required.',
        code: 'INVALID_REQUEST',
        notifications: [],
        logs: [],
        durationMs: 0,
        backend: 'docker_isolated',
      };
    }

    const list = await this.listExtensions();
    const target = list.extensions.find((e) => e.id === extensionId);
    if (!target) {
      return {
        ok: false,
        command,
        error: `Extension "${extensionId}" is not installed.`,
        code: 'NOT_INSTALLED',
        notifications: [],
        logs: [],
        durationMs: Date.now() - started,
        backend: 'docker_isolated',
      };
    }
    if (!target.enabled) {
      return {
        ok: false,
        command,
        error: `Extension "${extensionId}" is disabled and cannot execute commands.`,
        code: 'EXTENSION_DISABLED',
        notifications: [],
        logs: [],
        durationMs: Date.now() - started,
        backend: 'docker_isolated',
      };
    }
    if (target.runtimeStatus === 'unsupported' || target.error) {
      return {
        ok: false,
        command,
        error: target.error || `Extension "${extensionId}" is unsupported.`,
        code: 'UNSUPPORTED_EXTENSION',
        notifications: [],
        logs: [],
        durationMs: Date.now() - started,
        backend: 'docker_isolated',
      };
    }

    const rt = this.runtimes.get(extensionId);
    if (!rt || rt.status !== 'running' || !rt.instance?.isRunning()) {
      return {
        ok: false,
        command,
        error: `Extension "${extensionId}" is not running. Start it in the isolated extension host first.`,
        code: 'EXTENSION_NOT_RUNNING',
        notifications: [],
        logs: [],
        durationMs: Date.now() - started,
        backend: 'docker_isolated',
      };
    }

    const res = await rt.instance.executeCommand(command, args, this.commandTimeoutMs);
    if (!rt.instance.isRunning()) {
      this.runtimes.set(extensionId, {
        status: 'failed',
        registeredCommands: [],
        lastError: res.error || 'Extension host crashed during command execution.',
        logs: [...rt.logs, ...res.logs].slice(-100),
        notifications: [...rt.notifications, ...res.notifications].slice(-50),
      });
    } else {
      rt.logs = [...rt.logs, ...res.logs].slice(-100);
      rt.notifications = [...rt.notifications, ...res.notifications].slice(-50);
    }
    return res;
  }

  public async setEnabled(id: string, enabled: boolean): Promise<{ extensions: InstalledExtensionRecord[] }> {
    const state = this.loadState();
    const set = new Set(state.disabledIds);
    if (enabled) {
      set.delete(id);
    } else {
      set.add(id);
      await this.deactivateExtension(id);
    }
    state.disabledIds = Array.from(set);
    this.saveState(state);
    return { extensions: (await this.listExtensions()).extensions };
  }

  public async setNetworkPermission(
    id: string,
    approved: boolean,
    allowedDomains?: string[]
  ): Promise<{ extensions: InstalledExtensionRecord[]; restartedOffline?: boolean }> {
    const list = await this.listExtensions();
    const target = list.extensions.find((e) => e.id === id);
    if (!target) {
      throw new Error(`Extension '${id}' is not installed.`);
    }
    if (approved && !target.networkRequested) {
      throw new Error(`Extension '${id}' does not declare 'network:access' in its manifest.`);
    }

    const normalizedDomains = Array.isArray(allowedDomains)
      ? Array.from(
          new Set(
            allowedDomains
              .map((d) => normalizeAllowedDomain(String(d)))
              .filter((d): d is string => Boolean(d))
          )
        )
      : target.allowedDomains || [];

    const state = this.loadState();
    const set = new Set(state.approvedNetworkIds);
    if (approved) {
      set.add(id);
      state.allowedDomainsById[id] = normalizedDomains;
    } else {
      set.delete(id);
      delete state.allowedDomainsById[id];
    }
    state.approvedNetworkIds = Array.from(set);
    this.saveState(state);

    this.appendAudit({
      action: approved ? 'network_grant' : 'network_revoke',
      extensionId: id,
      detail: approved
        ? `Approved main-process egress guard (container stays --network none; allowed domains: ${normalizedDomains.join(', ') || 'none'})`
        : 'Revoked egress permission; container terminated/restarted offline (--network none)',
      networkMode: approved ? 'egress_proxy_approved' : 'none',
    });

    // If revoking, immediately abort any in-flight egress requests and restart container offline
    let restartedOffline = false;
    if (!approved) {
      abortEgressForExtension(id);
    }
    const rt = this.runtimes.get(id);
    if (!approved && rt?.status === 'running' && rt.instance?.isNetworkEnabled()) {
      const prevWs = rt.workspaceMounted || undefined;
      await this.deactivateExtension(id);
      if (target.enabled) {
        const reAct = await this.activateExtension(id, prevWs);
        restartedOffline = Boolean(reAct.ok);
      }
    }

    return { extensions: (await this.listExtensions()).extensions, restartedOffline };
  }

  public async uninstall(id: string): Promise<{ extensions: InstalledExtensionRecord[] }> {
    await this.deactivateExtension(id);
    const list = await this.listExtensions();
    const target = list.extensions.find((e) => e.id === id);
    if (!target) {
      throw new Error(`Extension '${id}' is not installed.`);
    }
    const resolvedRoot = path.resolve(this.extensionsDir);
    const resolvedTarget = path.resolve(target.installPath);
    if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Refusing to remove extension outside managed extensions directory.');
    }
    fs.rmSync(resolvedTarget, { recursive: true, force: true });

    const state = this.loadState();
    state.disabledIds = state.disabledIds.filter((x) => x !== id);
    state.approvedNetworkIds = state.approvedNetworkIds.filter((x) => x !== id);
    this.saveState(state);
    this.appendAudit({
      action: 'uninstall',
      extensionId: id,
      detail: `Uninstalled v${target.version} and removed managed directory`,
    });
    return { extensions: (await this.listExtensions()).extensions };
  }

  public async getGlobalNetworkPolicy(): Promise<{
    allowRules: string[];
    denyRules: string[];
  }> {
    const state = this.loadState();
    return {
      allowRules: Array.isArray(state.globalNetworkAllowRules)
        ? [...state.globalNetworkAllowRules]
        : [],
      denyRules: Array.isArray(state.globalNetworkDenyRules)
        ? [...state.globalNetworkDenyRules]
        : [],
    };
  }

  public async setGlobalNetworkPolicy(params: {
    allowRules?: string[];
    denyRules?: string[];
  }): Promise<{ allowRules: string[]; denyRules: string[]; rejected: string[] }> {
    const state = this.loadState();
    const rejected: string[] = [];
    const normalizeList = (raw?: string[], fallback: string[] = []): string[] => {
      if (!Array.isArray(raw)) return fallback;
      const out = new Set<string>();
      for (const item of raw) {
        const norm = normalizeAllowedDomain(String(item || ''));
        if (norm) out.add(norm);
        else if (String(item || '').trim()) rejected.push(String(item).trim());
      }
      return Array.from(out);
    };

    const prevDenyCount = (state.globalNetworkDenyRules || []).length;
    const nextAllow = normalizeList(params.allowRules, state.globalNetworkAllowRules || []);
    const nextDeny = normalizeList(params.denyRules, state.globalNetworkDenyRules || []);
    state.globalNetworkAllowRules = nextAllow;
    state.globalNetworkDenyRules = nextDeny;
    this.saveState(state);

    // If deny rules changed, abort active in-flight egress requests immediately
    if (nextDeny.length >= prevDenyCount && nextDeny.length > 0) {
      abortAllEgressRequests();
    }
    this.appendAudit({
      action: 'network_grant',
      extensionId: 'global-policy',
      detail: `Updated global network policy (allow=${nextAllow.length}, deny=${nextDeny.length})`,
    });
    return { allowRules: nextAllow, denyRules: nextDeny, rejected };
  }

  public registerHandlers(): IpcHandlerRegistration[] {
    return [
      {
        channel: Channels.Extensions.MarketplaceSearchRequest,
        handler: async (p?: { query?: string; category?: string; sortBy?: 'relevance' | 'downloadCount' | 'timestamp' | 'rating'; offset?: number; size?: number; refresh?: boolean }) =>
          await searchOpenVsx(p || {}),
      },
      {
        channel: Channels.Extensions.MarketplaceDetailRequest,
        handler: async (p: { namespace: string; name: string }) =>
          await getOpenVsxExtension(p?.namespace, p?.name),
      },
      {
        channel: Channels.Extensions.ListRequest,
        handler: async () => await this.listExtensions(),
      },
      {
        channel: Channels.Extensions.InstallFolderRequest,
        handler: async (p?: { folderPath?: string }) => await this.installFromFolder(p?.folderPath),
      },
      {
        channel: Channels.Extensions.SetEnabledRequest,
        handler: async (p: { id: string; enabled: boolean }) => await this.setEnabled(p.id, p.enabled),
      },
      {
        channel: Channels.Extensions.UninstallRequest,
        handler: async (p: { id: string }) => await this.uninstall(p.id),
      },
      {
        channel: Channels.Extensions.ActivateRequest,
        handler: async (p: { id: string; workspacePath?: string }) =>
          await this.activateExtension(p?.id, p?.workspacePath),
      },
      {
        channel: Channels.Extensions.DeactivateRequest,
        handler: async (p: { id: string }) => await this.deactivateExtension(p?.id),
      },
      {
        channel: Channels.Extensions.ExecuteCommandRequest,
        handler: async (p: { id: string; command: string; args?: unknown[] }) =>
          await this.executeCommand(p?.id, p?.command, p?.args),
      },
      {
        channel: Channels.Extensions.GetHostStatusRequest,
        handler: async () => await this.getHostStatus(),
      },
      {
        channel: Channels.Extensions.SetNetworkPermissionRequest,
        handler: async (p: { id: string; approved: boolean; allowedDomains?: string[] }) =>
          await this.setNetworkPermission(p.id, Boolean(p.approved), p.allowedDomains),
      },
      {
        channel: Channels.Extensions.GetAuditLogRequest,
        handler: async (p?: { limit?: number }) => await this.getAuditLog(p?.limit),
      },
      {
        channel: Channels.Extensions.GetNetworkPolicyRequest,
        handler: async () => await this.getGlobalNetworkPolicy(),
      },
      {
        channel: Channels.Extensions.SetNetworkPolicyRequest,
        handler: async (p: { allowRules?: string[]; denyRules?: string[] }) =>
          await this.setGlobalNetworkPolicy(p || {}),
      },
    ];
  }
}

function displayNameFallback(displayName: unknown, name: string): string {
  return typeof displayName === 'string' && displayName.trim() ? displayName.trim() : name;
}
