import { IProcess } from './types';
import { IExecutionBackend, ExecutionBackendCapabilities } from './IExecutionBackend';
import { NodePTYAdapter } from './NodePTYAdapter';
import * as pty from 'node-pty';
import { ExecutionBackendKind, ExecutionContext } from '@ag/protocol';
import * as child_process from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as util from 'util';
import { createHash, randomUUID } from 'crypto';

const execFileAsync = util.promisify(child_process.execFile);

export const DEFAULT_ISOLATION_IMAGE = 'node:22-bookworm-slim';
export const DEFAULT_ISOLATION_USER = '1000:1000';
export const DEFAULT_ISOLATION_MEMORY_MB = 512;
export const DEFAULT_ISOLATION_CPUS = 1;
export const DEFAULT_ISOLATION_PIDS_LIMIT = 64;

const SENSITIVE_ENV_KEY_PATTERN =
  /(_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|APIKEY|AUTH|COOKIE|PRIVATE|CREDENTIAL|AWS_|GCP_|GOOGLE_|OPENAI_|ANTHROPIC_|GEMINI_|GITHUB_TOKEN)/i;

export interface IsolatedContainerSpec {
  containerName: string;
  image: string;
  hostWorkspacePath: string;
  containerWorkdir: string;
  user: string;
  networkMode: 'none' | 'bridge';
  memoryLimitMb: number;
  cpuLimit: number;
  pidsLimit: number;
  readOnlyRootFs: boolean;
  args: string[];
}

function isRootUserSpec(user: string): boolean {
  const trimmed = user.trim().toLowerCase();
  if (!trimmed) return true;
  const uidPart = trimmed.split(':')[0];
  return uidPart === '0' || uidPart === 'root';
}

export function resolveContainerWorkdir(
  realHostWorkspaceRoot: string,
  requestedCwd?: string
): string {
  if (!requestedCwd || !requestedCwd.trim()) {
    return '/workspace';
  }
  const trimmed = requestedCwd.trim();

  // If already a POSIX container path inside /workspace
  if (trimmed === '/workspace' || trimmed.startsWith('/workspace/')) {
    const normalizedPosix = path.posix.normalize(trimmed);
    if (normalizedPosix !== '/workspace' && !normalizedPosix.startsWith('/workspace/')) {
      throw new Error(`ISOLATION_PATH_VIOLATION: Container workdir '${trimmed}' escapes /workspace.`);
    }
    return normalizedPosix;
  }

  // Otherwise resolve relative to host workspace root and reject traversal/symlink escapes
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(realHostWorkspaceRoot, trimmed);
  const realCandidate = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
  const rel = path.relative(realHostWorkspaceRoot, realCandidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`ISOLATION_PATH_VIOLATION: Working directory '${trimmed}' escapes mounted workspace.`);
  }
  if (!rel || rel === '.') {
    return '/workspace';
  }
  const posixRel = rel.split(path.sep).join('/');
  return path.posix.join('/workspace', posixRel);
}

export function buildIsolatedDockerRunSpec(context: ExecutionContext): IsolatedContainerSpec {
  if (context.target.kind !== 'docker' || context.target.mode !== 'isolated_sandbox') {
    throw new Error('ISOLATION_CONFIG_ERROR: Expected docker isolated_sandbox execution target.');
  }

  const rawHostWs = context.target.hostWorkspacePath || context.workspaceId;
  if (!rawHostWs || typeof rawHostWs !== 'string' || !rawHostWs.trim()) {
    throw new Error('ISOLATION_CONFIG_ERROR: hostWorkspacePath is required for isolated execution.');
  }

  const resolvedWs = path.resolve(rawHostWs.trim());
  if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
    throw new Error(
      `ISOLATION_CONFIG_ERROR: Workspace directory '${resolvedWs}' does not exist; failing closed.`
    );
  }
  const realHostWorkspacePath = fs.realpathSync(resolvedWs);
  const containerWorkdir = resolveContainerWorkdir(
    realHostWorkspacePath,
    context.target.containerWorkdir || context.target.workingDirectory || context.cwd
  );

  const user = (context.target.user || DEFAULT_ISOLATION_USER).trim();
  if (isRootUserSpec(user)) {
    throw new Error('ISOLATION_POLICY_VIOLATION: Root execution inside isolated container is forbidden.');
  }

  const image = (context.target.image || DEFAULT_ISOLATION_IMAGE).trim();
  if (!image || /\s/.test(image)) {
    throw new Error(`ISOLATION_CONFIG_ERROR: Invalid container image '${image}'.`);
  }

  const networkMode: 'none' | 'bridge' =
    context.target.networkMode === 'bridge' ? 'bridge' : 'none';
  const memoryLimitMb = Math.min(
    2048,
    Math.max(64, Math.floor(context.target.memoryLimitMb ?? DEFAULT_ISOLATION_MEMORY_MB))
  );
  const cpuLimit = Math.min(4, Math.max(0.25, Number(context.target.cpuLimit ?? DEFAULT_ISOLATION_CPUS)));
  const pidsLimit = Math.min(
    256,
    Math.max(16, Math.floor(context.target.pidsLimit ?? DEFAULT_ISOLATION_PIDS_LIMIT))
  );
  const readOnlyRootFs = context.target.readOnlyRootFs !== false;

  const containerName = `gravitron-iso-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const wsHash = createHash('sha256')
    .update(
      process.platform === 'win32' ? realHostWorkspacePath.toLowerCase() : realHostWorkspacePath
    )
    .digest('hex')
    .slice(0, 16);

  const args: string[] = [
    'run',
    '--rm',
    '--init',
    '--name',
    containerName,
    '--label',
    'gravitron.isolated=true',
    '--label',
    `gravitron.workspace=${wsHash}`,
    '--user',
    user,
    '--cap-drop=ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--network',
    networkMode,
    '--memory',
    `${memoryLimitMb}m`,
    '--memory-swap',
    `${memoryLimitMb}m`,
    '--cpus',
    String(cpuLimit),
    '--pids-limit',
    String(pidsLimit),
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    '--mount',
    `type=bind,src=${realHostWorkspacePath},dst=/workspace`,
    '--workdir',
    containerWorkdir,
    '-e',
    'HOME=/tmp',
    '-e',
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    '-e',
    'TERM=xterm-256color',
  ];

  if (readOnlyRootFs) {
    args.push('--read-only');
  }

  // Forward only explicitly provided, non-sensitive environment variables (never host process.env)
  if (context.target.environment) {
    for (const [k, v] of Object.entries(context.target.environment)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
      if (SENSITIVE_ENV_KEY_PATTERN.test(k)) continue;
      args.push('-e', `${k}=${v}`);
    }
  }

  args.push(image);
  args.push(context.shell.executable);
  args.push(...context.shell.args);

  return {
    containerName,
    image,
    hostWorkspacePath: realHostWorkspacePath,
    containerWorkdir,
    user,
    networkMode,
    memoryLimitMb,
    cpuLimit,
    pidsLimit,
    readOnlyRootFs,
    args,
  };
}

class IsolatedDockerProcessAdapter implements IProcess {
  public readonly pid: number;
  private dataListeners = new Set<(data: Uint8Array) => void>();
  private exitListeners = new Set<(exitCode: number) => void>();
  private exited = false;

  constructor(
    private readonly child: child_process.ChildProcess,
    public readonly containerName: string
  ) {
    this.pid = child.pid ?? -1;

    child.stdout?.on('data', (chunk: Buffer) => {
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (const listener of this.dataListeners) {
        listener(bytes);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (const listener of this.dataListeners) {
        listener(bytes);
      }
    });

    child.on('exit', (code) => {
      if (this.exited) return;
      this.exited = true;
      const exitCode = typeof code === 'number' ? code : 1;
      for (const listener of this.exitListeners) {
        listener(exitCode);
      }
      // Best-effort cleanup of container in case --rm did not complete
      void this.forceRemoveContainer();
    });

    child.on('error', (err) => {
      const bytes = new TextEncoder().encode(`\n[DockerBackend error]: ${err.message}\n`);
      for (const listener of this.dataListeners) {
        listener(bytes);
      }
      if (!this.exited) {
        this.exited = true;
        for (const listener of this.exitListeners) {
          listener(1);
        }
      }
    });
  }

  private async forceRemoveContainer(): Promise<void> {
    try {
      await execFileAsync('docker', ['rm', '-f', this.containerName], {
        timeout: 10_000,
        windowsHide: true,
      });
    } catch {
      // Container already removed via --rm
    }
  }

  public write(data: string): void {
    if (!this.exited && this.child.stdin && !this.child.stdin.destroyed) {
      this.child.stdin.write(data);
    }
  }

  public resize(_cols: number, _rows: number): void {
    // Non-TTY isolated command runner
  }

  public kill(_signal?: string): void {
    // Force-remove the container first so every child process inside it is killed by Docker daemon
    try {
      child_process.execFileSync('docker', ['rm', '-f', this.containerName], {
        timeout: 8_000,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      // Fallback to async removal if sync timed out or container already gone
      void this.forceRemoveContainer();
    }
    try {
      if (!this.child.killed) {
        this.child.kill('SIGKILL');
      }
    } catch {
      // Ignore if already exited
    }
  }

  public onData(listener: (data: Uint8Array) => void): { dispose: () => void } {
    this.dataListeners.add(listener);
    return {
      dispose: () => {
        this.dataListeners.delete(listener);
      },
    };
  }

  public onExit(listener: (exitCode: number) => void): {
    dispose: () => void;
  } {
    this.exitListeners.add(listener);
    return {
      dispose: () => {
        this.exitListeners.delete(listener);
      },
    };
  }
}

export class DockerBackend implements IExecutionBackend {
  public readonly kind: ExecutionBackendKind = 'docker';

  public readonly capabilities: ExecutionBackendCapabilities = {
    supportsResize: true,
    supportsSignals: true,
    supportsReconnect: true,
    supportsPersistentSessions: false,
    supportsEnvironmentVariables: true,
    supportsWorkingDirectory: true,
    supportsHistory: true,
    supportsBinaryStreams: true,
    supportsDetach: true,
    supportsAttach: true,
    supportsTitleEvents: false,
  };

  private processes = new Map<string, IProcess>();

  constructor() {}

  public async checkAvailability(image: string = DEFAULT_ISOLATION_IMAGE): Promise<{
    available: boolean;
    serverVersion?: string;
    imagePresent?: boolean;
    error?: string;
  }> {
    try {
      await execFileAsync('docker', ['--version'], { timeout: 5_000, windowsHide: true });
    } catch {
      return { available: false, error: 'Docker CLI not found in PATH.' };
    }
    let serverVersion = '';
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['info', '--format', '{{.ServerVersion}}'],
        { timeout: 8_000, windowsHide: true }
      );
      serverVersion = stdout.trim();
    } catch {
      return { available: false, error: 'Docker daemon is unavailable or not running.' };
    }
    try {
      await execFileAsync('docker', ['image', 'inspect', image], {
        timeout: 5_000,
        windowsHide: true,
      });
      return { available: true, serverVersion, imagePresent: true };
    } catch {
      return {
        available: false,
        serverVersion,
        imagePresent: false,
        error: `Isolation image '${image}' is not present locally.`,
      };
    }
  }

  public async createProcess(_sessionId: string, context: ExecutionContext): Promise<string> {
    if (context.target.kind !== 'docker') {
      throw new Error(`DockerBackend cannot execute target of kind ${context.target.kind}`);
    }

    if (context.target.mode === 'isolated_sandbox') {
      return await this.createIsolatedSandboxProcess(context);
    }

    // Legacy exec mode into a pre-existing container
    if (!context.target.containerId) {
      throw new Error('DockerBackend exec mode requires target.containerId.');
    }

    try {
      await execFileAsync('docker', ['--version'], { timeout: 5_000, windowsHide: true });
    } catch {
      throw new Error('ISOLATION_UNAVAILABLE: Docker executable not found in PATH or unavailable.');
    }

    try {
      await execFileAsync('docker', ['info'], { timeout: 8_000, windowsHide: true });
    } catch {
      throw new Error('ISOLATION_UNAVAILABLE: Docker daemon is unavailable or not running.');
    }

    try {
      await execFileAsync('docker', ['inspect', context.target.containerId], {
        timeout: 5_000,
        windowsHide: true,
      });
    } catch {
      throw new Error(
        `ISOLATION_UNAVAILABLE: Target container '${context.target.containerId}' does not exist or is unavailable.`
      );
    }

    const args: string[] = ['exec', '-it'];
    if (context.target.user) {
      args.push('--user', context.target.user);
    }
    if (context.cwd && context.cwd !== '/') {
      args.push('--workdir', context.cwd);
    }
    if (context.environment) {
      for (const [k, v] of Object.entries(context.environment)) {
        args.push('--env', `${k}=${v}`);
      }
    }

    args.push(context.target.containerId);
    args.push(context.shell.executable);
    args.push(...context.shell.args);

    const ptyProcess = pty.spawn('docker', args, {
      name: 'xterm-256color',
      cols: context.cols,
      rows: context.rows,
      env: process.env as any,
      useConpty: process.env.NODE_ENV !== 'test',
    });

    const nativeProcessId = ptyProcess.pid.toString();
    const adapter = new NodePTYAdapter(ptyProcess);
    this.processes.set(nativeProcessId, adapter);
    adapter.onExit(() => {
      this.processes.delete(nativeProcessId);
    });
    return nativeProcessId;
  }

  private async createIsolatedSandboxProcess(context: ExecutionContext): Promise<string> {
    const spec = buildIsolatedDockerRunSpec(context);

    // Pre-flight availability check (fail closed — never fall back to LocalBackend)
    const health = await this.checkAvailability(spec.image);
    if (!health.available) {
      throw new Error(`ISOLATION_UNAVAILABLE: ${health.error || 'Docker isolation runtime unavailable.'}`);
    }

    const child = child_process.spawn('docker', spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        COMSPEC: process.env.COMSPEC,
        USERPROFILE: process.env.USERPROFILE,
        HOME: process.env.HOME,
        DOCKER_HOST: process.env.DOCKER_HOST,
        DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
      },
    });

    const adapter = new IsolatedDockerProcessAdapter(child, spec.containerName);
    const nativeProcessId = spec.containerName;
    this.processes.set(nativeProcessId, adapter);

    adapter.onExit(() => {
      this.processes.delete(nativeProcessId);
    });

    return nativeProcessId;
  }

  public getProcess(nativeProcessId: string): IProcess | undefined {
    return this.processes.get(nativeProcessId);
  }

  public dispose(): void {
    for (const p of this.processes.values()) {
      p.kill();
    }
    this.processes.clear();
  }
}
