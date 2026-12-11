import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import WebSocket from 'ws';
import { Channels } from '@ag/protocol';
import type { IService, IIpcService, IpcHandlerRegistration } from './IService';
import { ServiceId, ServiceIds } from './ServiceIds';
import type { IWindowService } from './WindowService';
import type { ExecutionPolicyService } from './security/ExecutionPolicyService';

export interface DebugVariable {
  name: string;
  value: string;
  type: string;
  objectId?: string;
}

export interface DebugScope {
  name: string;
  type: string;
  objectId?: string;
  variables: DebugVariable[];
}

export interface DebugCallFrame {
  callFrameId: string;
  functionName: string;
  filePath: string;
  line: number;
  column: number;
  scopes: DebugScope[];
}

export interface VerifiedBreakpoint {
  id: string;
  filePath: string;
  line: number;
  verified: boolean;
}

export class NodeDebugService implements IService, IIpcService {
  public readonly id = ServiceIds.Debug;
  public readonly dependencies: readonly ServiceId[] = [ServiceIds.Window];

  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private sessionId: string | null = null;
  private workspacePath: string | null = null;
  private nextMsgId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private scripts = new Map<string, string>(); // scriptId -> filePath
  private breakpointsByFile = new Map<string, Set<number>>();
  private activeDebuggerBpIds = new Map<string, string[]>(); // filePath -> debugger breakpointIds
  private isPaused = false;
  private stopOnEntry = false;
  private ignoreInitialBreak = false;

  constructor(
    private readonly windowServiceFactory: () => IWindowService,
    private readonly executionPolicyService?: ExecutionPolicyService
  ) {}

  public async initialize(): Promise<void> {}
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {
    await this.stopSession();
  }
  public dispose(): void {
    void this.stopSession();
  }

  private emit(event: Record<string, any>): void {
    try {
      this.windowServiceFactory().broadcast(Channels.Debug.OnEvent, {
        sessionId: this.sessionId,
        timestamp: Date.now(),
        ...event,
      });
    } catch {
      // ignore broadcast errors during shutdown
    }
  }

  private normalizeFsPath(rawUrlOrPath: string): string {
    if (!rawUrlOrPath) return '';
    if (rawUrlOrPath.startsWith('file:///')) {
      let decoded = decodeURIComponent(rawUrlOrPath.slice('file:///'.length));
      if (/^[a-zA-Z]:\//.test(decoded)) {
        decoded = decoded.replace(/\//g, '\\');
      } else if (!decoded.startsWith('/')) {
        decoded = '/' + decoded;
      }
      return decoded;
    }
    return rawUrlOrPath;
  }

  private toFileUrlRegex(filePath: string): string {
    const resolved = path.resolve(filePath);
    const forward = resolved.replace(/\\/g, '/');
    const escaped = forward.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return `file:///${escaped}$`;
  }

  private async sendCdp(method: string, params: Record<string, any> = {}): Promise<any> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Debugger WebSocket is not connected.');
    }
    const id = this.nextMsgId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Debugger command timed out: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  private formatRemoteObject(obj: any): { value: string; type: string; objectId?: string } {
    if (!obj) return { value: 'undefined', type: 'undefined' };
    if (obj.type === 'undefined') return { value: 'undefined', type: 'undefined' };
    if (obj.subtype === 'null') return { value: 'null', type: 'null' };
    if ('value' in obj) {
      return {
        value: typeof obj.value === 'string' ? JSON.stringify(obj.value) : String(obj.value),
        type: obj.type || typeof obj.value,
      };
    }
    return {
      value: obj.description || obj.className || `[${obj.type}]`,
      type: obj.subtype || obj.type || 'object',
      objectId: obj.objectId,
    };
  }

  private async fetchScopeVariables(objectId?: string): Promise<DebugVariable[]> {
    if (!objectId) return [];
    try {
      const res = await this.sendCdp('Runtime.getProperties', {
        objectId,
        ownProperties: true,
        generatePreview: true,
      });
      const list = Array.isArray(res?.result) ? res.result : [];
      return list
        .filter((p: any) => p.name !== '__proto__' && p.value)
        .slice(0, 60)
        .map((p: any) => {
          const formatted = this.formatRemoteObject(p.value);
          return {
            name: p.name,
            value: formatted.value,
            type: formatted.type,
            objectId: formatted.objectId,
          };
        });
    } catch {
      return [];
    }
  }

  private async handleInspectorMessage(raw: string): Promise<void> {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || 'Inspector protocol error'));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'Debugger.scriptParsed') {
      const p = msg.params || {};
      if (p.scriptId && p.url) {
        this.scripts.set(p.scriptId, this.normalizeFsPath(p.url));
      }
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const p = msg.params || {};
      const text = (p.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ');
      this.emit({ type: 'output', category: p.type === 'error' ? 'stderr' : 'stdout', text: `${text}\n` });
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params?.exceptionDetails;
      const text = details?.exception?.description || details?.text || 'Uncaught exception';
      this.emit({ type: 'exception', text: `${text}\n` });
    } else if (msg.method === 'Debugger.paused') {
      if (this.ignoreInitialBreak) {
        this.ignoreInitialBreak = false;
        void this.sendCdp('Debugger.resume').catch(() => {});
        return;
      }
      this.isPaused = true;
      const p = msg.params || {};
      const rawFrames = Array.isArray(p.callFrames) ? p.callFrames : [];
      const callFrames: DebugCallFrame[] = [];
      for (let i = 0; i < rawFrames.length; i++) {
        const cf = rawFrames[i];
        const filePath = this.scripts.get(cf.location?.scriptId) || cf.url || '<unknown>';
        const line = (cf.location?.lineNumber ?? 0) + 1;
        const column = (cf.location?.columnNumber ?? 0) + 1;
        const scopes: DebugScope[] = [];
        for (const sc of cf.scopeChain || []) {
          if (sc.type === 'global' && i > 0) continue;
          const variables = i === 0 && sc.type !== 'global' ? await this.fetchScopeVariables(sc.object?.objectId) : [];
          scopes.push({
            name: sc.name || sc.type,
            type: sc.type,
            objectId: sc.object?.objectId,
            variables,
          });
        }
        callFrames.push({
          callFrameId: cf.callFrameId,
          functionName: cf.functionName || '(anonymous)',
          filePath,
          line,
          column,
          scopes,
        });
      }
      this.emit({
        type: 'paused',
        reason: p.reason || 'pause',
        callFrames,
      });
    } else if (msg.method === 'Debugger.resumed') {
      this.isPaused = false;
      this.emit({ type: 'resumed' });
    }
  }

  private async connectInspector(wsUrl: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
      ws.on('message', (data) => {
        void this.handleInspectorMessage(data.toString());
      });
      ws.on('close', () => {
        this.isPaused = false;
        this.emit({ type: 'stopped' });
      });
    });

    await this.sendCdp('Runtime.enable');
    await this.sendCdp('Debugger.enable');

    // Apply any breakpoints registered before launch
    for (const [filePath, lines] of this.breakpointsByFile.entries()) {
      await this.applyBreakpointsForFile(filePath, Array.from(lines));
    }

    if (!this.stopOnEntry) {
      await this.sendCdp('Runtime.runIfWaitingForDebugger').catch(() => {});
    }
  }

  private async applyBreakpointsForFile(filePath: string, lines: number[]): Promise<VerifiedBreakpoint[]> {
    const resolved = path.resolve(filePath);
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return lines.map((line) => ({
        id: `${resolved}:${line}`,
        filePath: resolved,
        line,
        verified: false,
      }));
    }

    const oldIds = this.activeDebuggerBpIds.get(resolved) || [];
    for (const bpId of oldIds) {
      await this.sendCdp('Debugger.removeBreakpoint', { breakpointId: bpId }).catch(() => {});
    }

    const nextIds: string[] = [];
    const results: VerifiedBreakpoint[] = [];
    const urlRegex = this.toFileUrlRegex(resolved);

    for (const line of lines) {
      try {
        const res = await this.sendCdp('Debugger.setBreakpointByUrl', {
          lineNumber: Math.max(0, line - 1),
          urlRegex,
          columnNumber: 0,
        });
        if (res?.breakpointId) {
          nextIds.push(res.breakpointId);
          const actualLine =
            Array.isArray(res.locations) && res.locations.length > 0
              ? (res.locations[0].lineNumber ?? line - 1) + 1
              : line;
          results.push({
            id: res.breakpointId,
            filePath: resolved,
            line: actualLine,
            verified: Array.isArray(res.locations) ? res.locations.length > 0 : true,
          });
        }
      } catch {
        results.push({ id: `${resolved}:${line}`, filePath: resolved, line, verified: false });
      }
    }

    this.activeDebuggerBpIds.set(resolved, nextIds);
    return results;
  }

  public async launch(payload: {
    workspacePath: string;
    entryFile: string;
    args?: string[];
    stopOnEntry?: boolean;
  }): Promise<{ sessionId: string }> {
    await this.stopSession();

    const wsRoot = path.resolve(payload.workspacePath);
    if (this.executionPolicyService) {
      if (this.executionPolicyService.isPolicyStoreCorrupt()) {
        throw new Error(
          'Execution policy violation: Stored workspace trust policy is malformed; debug launch blocked.'
        );
      }
      const policy = this.executionPolicyService.getWorkspacePolicy(wsRoot);
      if (
        policy.trustState === 'restricted' ||
        this.executionPolicyService.isPathWithinRestrictedWorkspace(wsRoot)
      ) {
        throw new Error(
          `Execution policy violation: Workspace '${wsRoot}' is in Restricted mode; debug process launch is blocked.`
        );
      }
      if (policy.isolationMode === 'docker_isolated') {
        throw new Error(
          `ISOLATION_POLICY_VIOLATION: Local Node debugging is unsupported in Docker-isolated workspaces ('${wsRoot}') because Node inspector runs directly on the host. Switch the workspace to 'Local Host (Unsandboxed)' to debug locally.`
        );
      }
    }

    const entryResolved = path.isAbsolute(payload.entryFile)
      ? path.resolve(payload.entryFile)
      : path.resolve(wsRoot, payload.entryFile);

    if (entryResolved !== wsRoot && !entryResolved.startsWith(wsRoot + path.sep)) {
      throw new Error('Debug entry file must reside inside the active workspace.');
    }
    if (!fs.existsSync(entryResolved)) {
      throw new Error(`Debug entry file not found: ${entryResolved}`);
    }
    const realRoot = fs.realpathSync(wsRoot);
    const realEntry = fs.realpathSync(entryResolved);
    if (realEntry !== realRoot && !realEntry.startsWith(realRoot + path.sep)) {
      throw new Error('Debug entry file resolves outside the active workspace via symlink.');
    }

    this.sessionId = randomUUID();
    this.workspacePath = wsRoot;
    this.stopOnEntry = Boolean(payload.stopOnEntry);
    this.ignoreInitialBreak = !this.stopOnEntry;
    this.scripts.clear();
    this.activeDebuggerBpIds.clear();

    const spawnArgs = ['--inspect-brk=127.0.0.1:0', entryResolved, ...(payload.args || [])];
    const child = spawn('node', spawnArgs, {
      cwd: wsRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    this.proc = child;

    this.emit({ type: 'started', entryFile: entryResolved });

    child.stdout?.on('data', (chunk) => {
      this.emit({ type: 'output', category: 'stdout', text: chunk.toString() });
    });

    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Node inspector URL')), 15000);
      let stderrBuf = '';
      child.stderr?.on('data', (chunk) => {
        const text = chunk.toString();
        stderrBuf += text;
        const m = stderrBuf.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        } else {
          this.emit({ type: 'output', category: 'stderr', text });
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (!this.ws) {
          reject(new Error(`Node debug process exited (${code}) before inspector attached.`));
        }
      });
    });

    child.on('exit', (code, signal) => {
      if (this.proc === child) {
        this.proc = null;
        this.isPaused = false;
        this.emit({ type: 'exited', exitCode: code, signal });
        this.emit({ type: 'stopped' });
      }
    });

    await this.connectInspector(wsUrl);
    return { sessionId: this.sessionId };
  }

  public async attach(payload: { host?: string; port: number }): Promise<{ sessionId: string }> {
    await this.stopSession();
    const host = payload.host === 'localhost' ? '127.0.0.1' : payload.host || '127.0.0.1';
    if (host !== '127.0.0.1') {
      throw new Error('Debugger attach only allows loopback 127.0.0.1.');
    }
    const res = await fetch(`http://127.0.0.1:${payload.port}/json`);
    const targets = (await res.json()) as any[];
    const target = targets.find((t) => t.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) {
      throw new Error(`No Node inspector target found on 127.0.0.1:${payload.port}`);
    }
    this.sessionId = randomUUID();
    this.stopOnEntry = false;
    await this.connectInspector(target.webSocketDebuggerUrl);
    this.emit({ type: 'started', attachedPort: payload.port });
    return { sessionId: this.sessionId };
  }

  public async stopSession(): Promise<{ stopped: boolean }> {
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Debug session stopped'));
    }
    this.pending.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore WebSocket close errors during teardown
      }
      this.ws = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.kill('SIGKILL');
      } catch {
        // Ignore already-exited child process
      }
    }
    this.isPaused = false;
    this.sessionId = null;
    this.scripts.clear();
    this.activeDebuggerBpIds.clear();
    this.emit({ type: 'stopped' });
    return { stopped: true };
  }

  public async setBreakpoints(payload: {
    filePath: string;
    lines: number[];
  }): Promise<{ breakpoints: VerifiedBreakpoint[] }> {
    const resolved = path.resolve(payload.filePath);
    const cleanLines = Array.from(new Set((payload.lines || []).filter((n) => Number.isInteger(n) && n > 0)));
    if (cleanLines.length === 0) {
      this.breakpointsByFile.delete(resolved);
    } else {
      this.breakpointsByFile.set(resolved, new Set(cleanLines));
    }
    const breakpoints = await this.applyBreakpointsForFile(resolved, cleanLines);
    return { breakpoints };
  }

  public async evaluate(payload: {
    expression: string;
    callFrameId?: string;
  }): Promise<{ value: string; type: string; objectId?: string }> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('No active debug session.');
    }
    const res =
      this.isPaused && payload.callFrameId
        ? await this.sendCdp('Debugger.evaluateOnCallFrame', {
            callFrameId: payload.callFrameId,
            expression: payload.expression,
            generatePreview: true,
          })
        : await this.sendCdp('Runtime.evaluate', {
            expression: payload.expression,
            generatePreview: true,
          });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation error');
    }
    return this.formatRemoteObject(res?.result);
  }

  public async cleanupWorkspace(workspacePath: string): Promise<void> {
    if (this.workspacePath && path.resolve(this.workspacePath) === path.resolve(workspacePath)) {
      await this.stopSession();
    }
  }

  public registerHandlers(): IpcHandlerRegistration[] {
    return [
      {
        channel: Channels.Debug.LaunchRequest,
        handler: async (p: { workspacePath: string; entryFile: string; args?: string[]; stopOnEntry?: boolean }) =>
          await this.launch(p),
      },
      {
        channel: Channels.Debug.AttachRequest,
        handler: async (p: { host?: string; port: number }) => await this.attach(p),
      },
      {
        channel: Channels.Debug.StopRequest,
        handler: async () => await this.stopSession(),
      },
      {
        channel: Channels.Debug.ContinueRequest,
        handler: async () => await this.sendCdp('Debugger.resume'),
      },
      {
        channel: Channels.Debug.PauseRequest,
        handler: async () => await this.sendCdp('Debugger.pause'),
      },
      {
        channel: Channels.Debug.StepOverRequest,
        handler: async () => await this.sendCdp('Debugger.stepOver'),
      },
      {
        channel: Channels.Debug.StepIntoRequest,
        handler: async () => await this.sendCdp('Debugger.stepInto'),
      },
      {
        channel: Channels.Debug.StepOutRequest,
        handler: async () => await this.sendCdp('Debugger.stepOut'),
      },
      {
        channel: Channels.Debug.SetBreakpointsRequest,
        handler: async (p: { filePath: string; lines: number[] }) => await this.setBreakpoints(p),
      },
      {
        channel: Channels.Debug.EvaluateRequest,
        handler: async (p: { expression: string; callFrameId?: string }) => await this.evaluate(p),
      },
      {
        channel: Channels.Debug.GetVariablesRequest,
        handler: async (p: { objectId: string }) => await this.fetchScopeVariables(p.objectId),
      },
    ];
  }
}
