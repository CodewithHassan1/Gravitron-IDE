import { ChildProcess, execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  EgressFetchRequest,
  EgressFetchResult,
} from './ExtensionEgressGuard';

export const EXTENSION_HOST_IMAGE = 'node:22-bookworm-slim';
export const SUPPORTED_EXTENSION_API_VERSION = '1.0';
export type ExtensionIsolationBackend = 'windows_appcontainer' | 'docker_isolated';
export const ALLOWED_EXTENSION_PERMISSIONS = [
  'commands',
  'workspace:read',
  'notifications',
  'network:access',
] as const;

export type ExtensionPermission = (typeof ALLOWED_EXTENSION_PERMISSIONS)[number];

export interface ExtensionHostLogEntry {
  timestamp: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface ExtensionHostNotification {
  timestamp: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface ExtensionCommandExecutionResult {
  ok: boolean;
  command: string;
  result?: unknown;
  error?: string;
  code?: string;
  notifications: ExtensionHostNotification[];
  logs: ExtensionHostLogEntry[];
  durationMs: number;
  backend: ExtensionIsolationBackend;
}

export interface ExtensionIsolationAvailability {
  available: boolean;
  backend: ExtensionIsolationBackend;
  image: string;
  dockerVersion?: string;
  launcherPath?: string;
  reason?: string;
}

export interface ExtensionHostLaunchOptions {
  extensionId: string;
  extensionDir: string;
  mainRelativePath: string;
  permissions: ExtensionPermission[];
  backend?: ExtensionIsolationBackend;
  windowsLauncherPath?: string;
  networkApproved?: boolean;
  allowedDomains?: string[];
  onEgressFetch?: (req: EgressFetchRequest) => Promise<EgressFetchResult>;
  workspacePath?: string;
  activationTimeoutMs?: number;
  commandTimeoutMs?: number;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void;
}

export interface DockerIsolationChecker {
  checkAvailability(): Promise<ExtensionIsolationAvailability>;
}

const RPC_PREFIX = '@@GRAVITRON_EXT_MSG@@';

/**
 * Bootstrap script executed inside the non-root Docker container.
 * Exposes ONLY the bounded Gravitron Extension API v1 to the extension entrypoint
 * and communicates over newline-delimited JSON frames prefixed with RPC_PREFIX.
 */
const CONTAINER_BOOTSTRAP_SCRIPT = `
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const PREFIX = ${JSON.stringify(RPC_PREFIX)};
const EXT_ID = process.env.GRAVITRON_EXTENSION_ID || 'unknown';
const API_VERSION = process.env.GRAVITRON_API_VERSION || '1.0';
const MAIN_REL = process.env.GRAVITRON_EXTENSION_MAIN || 'index.js';
const PERMS = new Set((process.env.GRAVITRON_PERMISSIONS || '').split(',').filter(Boolean));
const HAS_WORKSPACE = process.env.GRAVITRON_HAS_WORKSPACE === '1';
const EXT_ROOT = process.env.GRAVITRON_EXT_ROOT || '/ext';
const WS_ROOT = process.env.GRAVITRON_WS_ROOT || '/workspace';
const MAX_READ_BYTES = 512 * 1024;
const IS_WIN = process.platform === 'win32';

function isWithinRoot(candidate, root) {
  const c = IS_WIN ? candidate.toLowerCase() : candidate;
  const r = IS_WIN ? root.toLowerCase() : root;
  return c === r || c.startsWith(r + path.sep);
}

function assertNoSymlinkEscape(targetPath, rootDir) {
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(targetPath);
  if (!isWithinRoot(targetAbs, rootAbs)) {
    throw Object.assign(new Error('Path traversal outside authorized root is denied.'), { code: 'PATH_OUTSIDE_WORKSPACE' });
  }
  if (!IS_WIN) {
    const rootReal = fs.realpathSync(rootAbs);
    const targetReal = fs.realpathSync(targetAbs);
    if (!isWithinRoot(targetReal, rootReal)) {
      throw Object.assign(new Error('Symlink escape outside authorized root is denied.'), { code: 'PATH_OUTSIDE_WORKSPACE' });
    }
    return targetReal;
  }
  // On Windows AppContainer, ancestor directories above rootAbs (e.g. C:\\) are intentionally
  // inaccessible to lstat. Walk relative segments inside rootAbs and verify every symlink target
  // resolves strictly inside rootAbs.
  const rel = path.relative(rootAbs, targetAbs);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = rootAbs;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(cur);
      const resolvedLink = path.resolve(path.dirname(cur), linkTarget);
      if (!isWithinRoot(resolvedLink, rootAbs)) {
        throw Object.assign(new Error('Symlink escape outside authorized root is denied.'), { code: 'PATH_OUTSIDE_WORKSPACE' });
      }
      cur = resolvedLink;
    }
  }
  return cur;
}

function sendFrame(obj) {
  try {
    process.stdout.write(PREFIX + JSON.stringify(obj) + '\\n');
  } catch (err) {
    process.stdout.write(PREFIX + JSON.stringify({ type: 'error', error: 'Serialization error: ' + String(err) }) + '\\n');
  }
}

const commands = new Map();
const pendingEgress = new Map();
let egressSeq = 0;
let activeLogs = [];
let activeNotifications = [];
let extModule = null;

function guardedEgressFetch(url, init) {
  if (!PERMS.has('network:access')) {
    return Promise.reject(Object.assign(new Error('Permission denied: extension does not declare "network:access" permission.'), { code: 'PERMISSION_DENIED' }));
  }
  return new Promise((resolve, reject) => {
    const reqId = 'egress-' + (++egressSeq);
    const timer = setTimeout(() => {
      pendingEgress.delete(reqId);
      reject(Object.assign(new Error('Egress fetch timed out waiting for host guard.'), { code: 'ETIMEDOUT' }));
    }, 12000);
    pendingEgress.set(reqId, { resolve, reject, timer });
    sendFrame({
      type: 'egressFetch',
      reqId,
      url: String(url || ''),
      method: init && init.method ? String(init.method) : 'GET',
      headers: init && init.headers && typeof init.headers === 'object' ? init.headers : undefined,
      body: init && init.body !== undefined ? String(init.body) : undefined,
    });
  });
}

function pushLog(level, message) {
  const entry = { timestamp: Date.now(), level, message: String(message).slice(0, 2000) };
  activeLogs.push(entry);
  if (activeLogs.length > 100) activeLogs.shift();
}

function pushNotification(level, message) {
  if (!PERMS.has('notifications')) {
    throw Object.assign(new Error('Permission denied: extension does not declare "notifications" permission.'), { code: 'PERMISSION_DENIED' });
  }
  const entry = { timestamp: Date.now(), level, message: String(message).slice(0, 1000) };
  activeNotifications.push(entry);
  if (activeNotifications.length > 50) activeNotifications.shift();
}

function safeResolveWorkspaceFile(relPath) {
  if (!PERMS.has('workspace:read')) {
    throw Object.assign(new Error('Permission denied: extension does not declare "workspace:read" permission.'), { code: 'PERMISSION_DENIED' });
  }
  if (!HAS_WORKSPACE || !fs.existsSync(WS_ROOT)) {
    throw Object.assign(new Error('No authorized workspace is mounted for this extension.'), { code: 'WORKSPACE_UNAVAILABLE' });
  }
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\\0')) {
    throw Object.assign(new Error('Invalid relative workspace file path.'), { code: 'INVALID_PATH' });
  }
  const normalized = relPath.replace(/\\\\/g, '/');
  if (path.posix.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) {
    throw Object.assign(new Error('Workspace file path must be relative to the workspace root.'), { code: 'PATH_OUTSIDE_WORKSPACE' });
  }
  const candidate = path.resolve(WS_ROOT, normalized);
  if (!isWithinRoot(candidate, path.resolve(WS_ROOT))) {
    throw Object.assign(new Error('Path traversal outside workspace root is denied.'), { code: 'PATH_OUTSIDE_WORKSPACE' });
  }
  if (!fs.existsSync(candidate)) {
    throw Object.assign(new Error('Workspace file not found: ' + relPath), { code: 'ENOENT' });
  }
  const realCandidate = assertNoSymlinkEscape(candidate, WS_ROOT);
  const stat = fs.statSync(realCandidate);
  if (!stat.isFile()) {
    throw Object.assign(new Error('Target path is not a regular file: ' + relPath), { code: 'EISDIR' });
  }
  if (stat.size > MAX_READ_BYTES) {
    throw Object.assign(new Error('File exceeds 512 KB extension read limit.'), { code: 'FILE_TOO_LARGE' });
  }
  return fs.readFileSync(realCandidate, 'utf8');
}

const apiContext = Object.freeze({
  apiVersion: API_VERSION,
  extensionId: EXT_ID,
  permissions: Object.freeze(Array.from(PERMS)),
  commands: Object.freeze({
    registerCommand(commandId, handler) {
      if (!PERMS.has('commands')) {
        throw Object.assign(new Error('Permission denied: extension does not declare "commands" permission.'), { code: 'PERMISSION_DENIED' });
      }
      if (typeof commandId !== 'string' || !commandId.trim()) {
        throw new Error('registerCommand requires a non-empty command string.');
      }
      if (typeof handler !== 'function') {
        throw new Error('registerCommand requires a handler function.');
      }
      commands.set(commandId.trim(), handler);
      return { dispose: () => commands.delete(commandId.trim()) };
    }
  }),
  workspace: Object.freeze({
    readFile: (relativePath) => safeResolveWorkspaceFile(relativePath),
  }),
  network: Object.freeze({
    fetch: (url, init) => guardedEgressFetch(url, init),
  }),
  notifications: Object.freeze({
    info: (msg) => pushNotification('info', msg),
    warn: (msg) => pushNotification('warn', msg),
    error: (msg) => pushNotification('error', msg),
  }),
  logger: Object.freeze({
    info: (msg) => pushLog('info', msg),
    warn: (msg) => pushLog('warn', msg),
    error: (msg) => pushLog('error', msg),
  }),
});

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string' || typeof msg.reqId !== 'string') {
    sendFrame({ type: 'error', error: 'Malformed host message.' });
    return;
  }

  if (msg.type === 'egressResponse') {
    const pending = pendingEgress.get(msg.reqId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingEgress.delete(msg.reqId);
      const res = msg.result || {};
      if (res.ok) {
        pending.resolve(res);
      } else {
        pending.reject(Object.assign(new Error(res.error || 'Egress request denied.'), { code: res.code || 'EGRESS_DENIED' }));
      }
    }
    return;
  }

  activeLogs = [];
  activeNotifications = [];

  if (msg.type === 'activate') {
    try {
      const entryPath = path.resolve(EXT_ROOT, MAIN_REL);
      const entryReal = assertNoSymlinkEscape(entryPath, EXT_ROOT);
      if (IS_WIN) {
        const Module = require('module');
        const m = new Module(entryReal);
        m.filename = entryReal;
        m.paths = Module._nodeModulePaths(path.dirname(entryReal));
        const source = fs.readFileSync(entryReal, 'utf8');
        m._compile(source, entryReal);
        extModule = m.exports;
      } else {
        extModule = require(entryReal);
      }
      if (!extModule || typeof extModule.activate !== 'function') {
        throw new Error('Extension entrypoint must export an activate(context) function.');
      }
      await Promise.resolve(extModule.activate(apiContext));
      sendFrame({
        type: 'response',
        reqId: msg.reqId,
        ok: true,
        registeredCommands: Array.from(commands.keys()),
        notifications: activeNotifications,
        logs: activeLogs,
      });
    } catch (err) {
      sendFrame({
        type: 'response',
        reqId: msg.reqId,
        ok: false,
        error: err && err.message ? String(err.message) : String(err),
        code: (err && err.code) || 'ACTIVATION_ERROR',
        notifications: activeNotifications,
        logs: activeLogs,
      });
    }
    return;
  }

  if (msg.type === 'executeCommand') {
    try {
      const cmdId = typeof msg.command === 'string' ? msg.command.trim() : '';
      const handler = commands.get(cmdId);
      if (!handler) {
        throw Object.assign(new Error('Command "' + cmdId + '" is not registered by extension "' + EXT_ID + '".'), { code: 'COMMAND_NOT_FOUND' });
      }
      const args = Array.isArray(msg.args) ? msg.args : [];
      const result = await Promise.resolve(handler(...args));
      sendFrame({
        type: 'response',
        reqId: msg.reqId,
        ok: true,
        result: result === undefined ? null : result,
        notifications: activeNotifications,
        logs: activeLogs,
      });
    } catch (err) {
      sendFrame({
        type: 'response',
        reqId: msg.reqId,
        ok: false,
        error: err && err.message ? String(err.message) : String(err),
        code: (err && err.code) || 'COMMAND_ERROR',
        notifications: activeNotifications,
        logs: activeLogs,
      });
    }
    return;
  }

  if (msg.type === 'deactivate') {
    try {
      if (extModule && typeof extModule.deactivate === 'function') {
        await Promise.resolve(extModule.deactivate());
      }
      sendFrame({ type: 'response', reqId: msg.reqId, ok: true, notifications: activeNotifications, logs: activeLogs });
    } catch (err) {
      sendFrame({
        type: 'response',
        reqId: msg.reqId,
        ok: false,
        error: err && err.message ? String(err.message) : String(err),
        code: 'DEACTIVATION_ERROR',
      });
    }
    process.exit(0);
  }

  sendFrame({ type: 'response', reqId: msg.reqId, ok: false, error: 'Unsupported message type: ' + msg.type, code: 'INVALID_MESSAGE' });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    sendFrame({ type: 'error', error: 'Invalid JSON received on host stdin.' });
    return;
  }
  void handleMessage(parsed);
});

process.on('uncaughtException', (err) => {
  sendFrame({ type: 'crash', error: err && err.message ? String(err.message) : String(err) });
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  sendFrame({ type: 'crash', error: reason && reason.message ? String(reason.message) : String(reason) });
  process.exit(1);
});

sendFrame({ type: 'ready' });
`;

function execFileAsync(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err, { stdout, stderr }));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export function resolveWindowsAppContainerLauncher(): string | null {
  if (process.platform !== 'win32') return null;
  const candidates: string[] = [];
  if (process.env.GRAVITRON_EXT_SANDBOX_EXE) {
    candidates.push(process.env.GRAVITRON_EXT_SANDBOX_EXE);
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'extension-sandbox', 'gravitron-ext-sandbox.exe'));
  }
  candidates.push(
    path.resolve(__dirname, '../../resources/extension-sandbox/gravitron-ext-sandbox.exe'),
    path.resolve(__dirname, '../../../resources/extension-sandbox/gravitron-ext-sandbox.exe'),
    path.resolve(process.cwd(), 'resources/extension-sandbox/gravitron-ext-sandbox.exe'),
    path.resolve(process.cwd(), 'apps/electron/resources/extension-sandbox/gravitron-ext-sandbox.exe')
  );
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) {
        return c;
      }
    } catch {
      // continue
    }
  }
  return null;
}

export class WindowsAppContainerIsolationChecker implements DockerIsolationChecker {
  constructor(private readonly launcherOverride?: string) {}

  public async checkAvailability(): Promise<ExtensionIsolationAvailability> {
    if (process.platform !== 'win32') {
      return {
        available: false,
        backend: 'windows_appcontainer',
        image: 'windows-appcontainer',
        reason: 'Windows AppContainer isolation is only available on Windows.',
      };
    }
    const launcher = this.launcherOverride || resolveWindowsAppContainerLauncher();
    if (!launcher || !fs.existsSync(launcher)) {
      return {
        available: false,
        backend: 'windows_appcontainer',
        image: 'windows-appcontainer',
        reason: 'Bundled Windows AppContainer sandbox launcher (gravitron-ext-sandbox.exe) was not found.',
      };
    }
    try {
      const res = await execFileAsync(launcher, ['--probe'], 5000);
      const parsed = JSON.parse(res.stdout.trim() || '{}');
      if (parsed?.ok) {
        return {
          available: true,
          backend: 'windows_appcontainer',
          image: 'windows-appcontainer',
          launcherPath: launcher,
        };
      }
      return {
        available: false,
        backend: 'windows_appcontainer',
        image: 'windows-appcontainer',
        launcherPath: launcher,
        reason: parsed?.reason || 'Windows AppContainer probe returned ok=false.',
      };
    } catch (err: any) {
      return {
        available: false,
        backend: 'windows_appcontainer',
        image: 'windows-appcontainer',
        launcherPath: launcher,
        reason: err?.stderr?.trim() || err?.message || 'Windows AppContainer probe failed.',
      };
    }
  }
}

export class DefaultDockerIsolationChecker implements DockerIsolationChecker {
  public async checkAvailability(): Promise<ExtensionIsolationAvailability> {
    // On Windows, prefer the bundled zero-Docker Windows AppContainer sandbox first.
    if (process.platform === 'win32' && process.env.GRAVITRON_FORCE_DOCKER_EXT_HOST !== '1') {
      const winChecker = new WindowsAppContainerIsolationChecker();
      const winStatus = await winChecker.checkAvailability();
      if (winStatus.available) {
        return winStatus;
      }
    }

    try {
      const info = await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], 5000);
      const dockerVersion = info.stdout.trim();
      if (!dockerVersion) {
        return {
          available: false,
          backend: 'docker_isolated',
          image: EXTENSION_HOST_IMAGE,
          reason: 'Docker daemon returned an empty version response.',
        };
      }
      try {
        await execFileAsync('docker', ['image', 'inspect', EXTENSION_HOST_IMAGE], 5000);
      } catch {
        return {
          available: false,
          backend: 'docker_isolated',
          image: EXTENSION_HOST_IMAGE,
          dockerVersion,
          reason: `Required isolation image "${EXTENSION_HOST_IMAGE}" is not available locally.`,
        };
      }
      return {
        available: true,
        backend: 'docker_isolated',
        image: EXTENSION_HOST_IMAGE,
        dockerVersion,
      };
    } catch (err: any) {
      return {
        available: false,
        backend: 'docker_isolated',
        image: EXTENSION_HOST_IMAGE,
        reason: err?.stderr?.trim() || err?.message || 'Docker daemon is unavailable.',
      };
    }
  }
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Manages a single Docker-isolated extension host container for one extension.
 * Enforces non-root execution, read-only rootfs, network=none, resource caps,
 * read-only extension mount, optional read-only workspace mount, message validation,
 * and guaranteed container cleanup on stop/crash/timeout.
 */
export class IsolatedExtensionInstance {
  private proc: ChildProcess | null = null;
  private containerName: string;
  private backend: ExtensionIsolationBackend;
  private tempBootstrapDir: string | null = null;
  private pending = new Map<string, PendingRpc>();
  private stdoutBuf = '';
  private stderrBuf = '';
  private disposed = false;
  private crashed = false;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private registeredCommands: string[] = [];

  constructor(private readonly options: ExtensionHostLaunchOptions) {
    const safeId = options.extensionId.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 32);
    const rand = crypto.randomBytes(4).toString('hex');
    this.backend = options.backend || 'docker_isolated';
    this.containerName =
      this.backend === 'windows_appcontainer'
        ? `Gravitron.Ext.${safeId.replace(/[^a-zA-Z0-9.-]/g, '')}.${rand}`
        : `gravitron-ext-${safeId}-${rand}`;
  }

  public getBackend(): ExtensionIsolationBackend {
    return this.backend;
  }

  public getContainerName(): string {
    return this.containerName;
  }

  public getRegisteredCommands(): string[] {
    return [...this.registeredCommands];
  }

  public isRunning(): boolean {
    return this.proc !== null && !this.disposed && !this.crashed && this.proc.exitCode === null;
  }

  public isNetworkEnabled(): boolean {
    return (
      this.options.permissions.includes('network:access') &&
      this.options.networkApproved === true
    );
  }

  public async startAndActivate(): Promise<{
    registeredCommands: string[];
    notifications: ExtensionHostNotification[];
    logs: ExtensionHostLogEntry[];
  }> {
    const extReal = fs.realpathSync(this.options.extensionDir);
    const networkEnabled = this.isNetworkEnabled();

    let wsReal: string | null = null;
    if (
      this.options.permissions.includes('workspace:read') &&
      this.options.workspacePath &&
      fs.existsSync(this.options.workspacePath)
    ) {
      const wsStat = fs.statSync(this.options.workspacePath);
      if (wsStat.isDirectory()) {
        wsReal = fs.realpathSync(this.options.workspacePath);
      }
    }

    const readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    let proc: ChildProcess;
    if (this.backend === 'windows_appcontainer') {
      const launcher = this.options.windowsLauncherPath || resolveWindowsAppContainerLauncher();
      if (!launcher || !fs.existsSync(launcher)) {
        throw new Error(
          'Windows AppContainer sandbox launcher (gravitron-ext-sandbox.exe) is missing; refusing unsandboxed execution.'
        );
      }
      this.tempBootstrapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitron-ext-boot-'));
      const bootFile = path.join(this.tempBootstrapDir, 'bootstrap.js');
      fs.writeFileSync(bootFile, CONTAINER_BOOTSTRAP_SCRIPT, 'utf8');

      const winArgs: string[] = [
        '--profile',
        this.containerName,
        '--runtime',
        process.execPath,
        '--bootstrap',
        bootFile,
        '--ext-dir',
        extReal,
        '--ext-id',
        this.options.extensionId,
        '--api-version',
        SUPPORTED_EXTENSION_API_VERSION,
        '--main-rel',
        this.options.mainRelativePath,
        '--permissions',
        this.options.permissions.join(','),
        '--network-mode',
        networkEnabled ? 'egress_proxy_approved' : 'none',
        '--memory-mb',
        '256',
        '--max-pids',
        '32',
      ];
      if (wsReal) {
        winArgs.push('--ws-dir', wsReal);
      }
      proc = spawn(launcher, winArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else {
      const args: string[] = [
        'run',
        '--rm',
        '-i',
        '--name',
        this.containerName,
        '--user',
        '1000:1000',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,noexec,nosuid,size=32m',
        '--network',
        'none',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--memory',
        '256m',
        '--cpus',
        '0.5',
        '--pids-limit',
        '32',
        '--workdir',
        '/ext',
        '-e',
        `GRAVITRON_EXTENSION_ID=${this.options.extensionId}`,
        '-e',
        `GRAVITRON_API_VERSION=${SUPPORTED_EXTENSION_API_VERSION}`,
        '-e',
        `GRAVITRON_EXTENSION_MAIN=${this.options.mainRelativePath}`,
        '-e',
        `GRAVITRON_PERMISSIONS=${this.options.permissions.join(',')}`,
        '-e',
        `GRAVITRON_NETWORK_MODE=${networkEnabled ? 'egress_proxy_approved' : 'none'}`,
        '-v',
        `${extReal}:/ext:ro`,
      ];
      if (wsReal) {
        args.push('-v', `${wsReal}:/workspace:ro`);
      }
      args.push('-e', `GRAVITRON_HAS_WORKSPACE=${wsReal ? '1' : '0'}`);
      args.push(EXTENSION_HOST_IMAGE, 'node', '-e', CONTAINER_BOOTSTRAP_SCRIPT);

      proc = spawn('docker', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }
    this.proc = proc;

    proc.stdout?.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8');
      let nlIdx = this.stdoutBuf.indexOf('\n');
      while (nlIdx !== -1) {
        const line = this.stdoutBuf.slice(0, nlIdx).replace(/\r$/, '');
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
        this.handleStdoutLine(line);
        nlIdx = this.stdoutBuf.indexOf('\n');
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrBuf += chunk.toString('utf8');
      if (this.stderrBuf.length > 8192) {
        this.stderrBuf = this.stderrBuf.slice(-8192);
      }
    });

    proc.on('error', (err) => {
      this.failAllPending(new Error(`Docker extension host process error: ${err.message}`));
      this.readyReject?.(err);
      this.readyReject = null;
      this.readyResolve = null;
    });

    proc.on('exit', (code, signal) => {
      const wasDisposed = this.disposed;
      this.proc = null;
      const errMsg = this.stderrBuf.trim() || `Extension host exited unexpectedly (code=${code}, signal=${signal}).`;
      this.failAllPending(new Error(errMsg));
      this.readyReject?.(new Error(errMsg));
      this.readyReject = null;
      this.readyResolve = null;
      if (!wasDisposed) {
        this.options.onExit?.({ code, signal, stderr: this.stderrBuf.trim() });
      }
    });

    const activationTimeoutMs = this.options.activationTimeoutMs ?? 15000;
    const readyTimer = setTimeout(() => {
      this.readyReject?.(new Error('Timed out waiting for isolated extension host container to initialize.'));
    }, activationTimeoutMs);

    try {
      await readyPromise;
    } catch (err) {
      clearTimeout(readyTimer);
      await this.forceStop();
      throw err;
    }
    clearTimeout(readyTimer);

    const res = await this.sendRpc({ type: 'activate' }, activationTimeoutMs);
    if (!res?.ok) {
      await this.forceStop();
      throw new Error(res?.error || 'Extension activation failed inside isolated host.');
    }

    this.registeredCommands = Array.isArray(res.registeredCommands)
      ? res.registeredCommands.filter((c: unknown): c is string => typeof c === 'string')
      : [];

    return {
      registeredCommands: [...this.registeredCommands],
      notifications: Array.isArray(res.notifications) ? res.notifications : [],
      logs: Array.isArray(res.logs) ? res.logs : [],
    };
  }

  public async executeCommand(
    command: string,
    args: unknown[] = [],
    timeoutMs?: number
  ): Promise<ExtensionCommandExecutionResult> {
    const started = Date.now();
    if (!this.isRunning()) {
      return {
        ok: false,
        command,
        error: 'Extension host is not running.',
        code: 'HOST_NOT_RUNNING',
        notifications: [],
        logs: [],
        durationMs: Date.now() - started,
        backend: this.backend,
      };
    }

    const effectiveTimeout = timeoutMs ?? this.options.commandTimeoutMs ?? 15000;
    try {
      const res = await this.sendRpc({ type: 'executeCommand', command, args }, effectiveTimeout);
      return {
        ok: Boolean(res?.ok),
        command,
        result: res?.result,
        error: res?.ok ? undefined : String(res?.error || 'Command failed.'),
        code: res?.code,
        notifications: Array.isArray(res?.notifications) ? res.notifications : [],
        logs: Array.isArray(res?.logs) ? res.logs : [],
        durationMs: Date.now() - started,
        backend: this.backend,
      };
    } catch (err: any) {
      const isTimeout = err?.code === 'ETIMEDOUT';
      if (isTimeout) {
        await this.forceStop();
      }
      return {
        ok: false,
        command,
        error: err?.message || 'Extension command execution failed.',
        code: err?.code || 'HOST_CRASHED',
        notifications: [],
        logs: [],
        durationMs: Date.now() - started,
        backend: this.backend,
      };
    }
  }

  public async stop(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.proc && this.proc.exitCode === null) {
      try {
        await this.sendRpc({ type: 'deactivate' }, 3000);
      } catch {
        // Proceed to force cleanup
      }
    }
    await this.forceStop();
  }

  public async forceStop(): Promise<void> {
    this.disposed = true;
    this.failAllPending(new Error('Extension host stopped.'));
    const activeProc = this.proc;
    this.proc = null;
    if (activeProc && activeProc.exitCode === null) {
      const exited = new Promise<void>((resolve) => {
        activeProc.once('exit', () => resolve());
      });
      try {
        // Close stdin first so Windows AppContainer child exits cleanly and launcher runs defer ACL cleanup
        activeProc.stdin?.end();
      } catch {
        // ignore
      }
      if (this.backend === 'windows_appcontainer') {
        // Wait briefly for graceful exit + ACL cleanup, then force kill (Job Object kills process tree)
        await Promise.race([
          exited,
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
        if (activeProc.exitCode === null) {
          try {
            activeProc.kill();
          } catch {
            // ignore
          }
          await Promise.race([
            exited,
            new Promise<void>((resolve) => setTimeout(resolve, 1000)),
          ]);
        }
      } else {
        try {
          activeProc.kill();
        } catch {
          // ignore
        }
      }
    }
    if (this.backend === 'docker_isolated') {
      try {
        await execFileAsync('docker', ['rm', '-f', this.containerName], 5000);
      } catch {
        // Container may already be removed via --rm
      }
    }
    if (this.tempBootstrapDir) {
      const dir = this.tempBootstrapDir;
      this.tempBootstrapDir = null;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  private handleStdoutLine(line: string): void {
    if (!line.startsWith(RPC_PREFIX)) {
      return;
    }
    const jsonPart = line.slice(RPC_PREFIX.length);
    let msg: any;
    try {
      msg = JSON.parse(jsonPart);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

    if (msg.type === 'ready') {
      this.readyResolve?.();
      this.readyResolve = null;
      this.readyReject = null;
      return;
    }

    if (msg.type === 'crash') {
      this.crashed = true;
      const err = Object.assign(
        new Error(`Extension host crashed: ${String(msg.error || 'unknown error')}`),
        { code: 'HOST_CRASHED' }
      );
      this.failAllPending(err);
      void this.forceStop();
      return;
    }

    if (msg.type === 'egressFetch' && typeof msg.reqId === 'string') {
      const reqId = msg.reqId;
      const sendEgressResult = (result: EgressFetchResult) => {
        if (this.proc && this.proc.stdin && this.proc.exitCode === null) {
          try {
            this.proc.stdin.write(JSON.stringify({ type: 'egressResponse', reqId, result }) + '\n');
          } catch {
            // ignore closed stdin
          }
        }
      };
      if (!this.options.onEgressFetch) {
        sendEgressResult({
          ok: false,
          code: 'NETWORK_NOT_APPROVED',
          error: 'Host egress guard is disabled for this extension.',
        });
        return;
      }
      void this.options
        .onEgressFetch({
          url: String(msg.url || ''),
          method: typeof msg.method === 'string' ? msg.method : 'GET',
          headers: msg.headers && typeof msg.headers === 'object' ? msg.headers : undefined,
          body: typeof msg.body === 'string' ? msg.body : undefined,
        })
        .then(sendEgressResult)
        .catch((err: any) =>
          sendEgressResult({
            ok: false,
            code: err?.code || 'EGRESS_ERROR',
            error: err?.message || 'Host egress guard error.',
          })
        );
      return;
    }

    if (msg.type === 'response' && typeof msg.reqId === 'string') {
      const pending = this.pending.get(msg.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(msg.reqId);
        pending.resolve(msg);
      }
    }
  }

  private sendRpc(payload: Record<string, unknown>, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin || this.proc.exitCode !== null) {
        reject(new Error('Extension host stdin is closed.'));
        return;
      }
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(
          Object.assign(new Error(`Extension host request timed out after ${timeoutMs}ms.`), {
            code: 'ETIMEDOUT',
          })
        );
      }, timeoutMs);

      this.pending.set(reqId, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ ...payload, reqId }) + '\n');
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(err);
      }
    });
  }

  private failAllPending(err: Error): void {
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }
}
