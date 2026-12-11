import { ITaskService } from './ITaskService';
import { ITaskProvider } from './providers/ITaskProvider';
import { TaskDefinitionRegistry } from './registry/TaskDefinitionRegistry';
import { TaskScheduler } from './TaskScheduler';
import { TaskRuntime } from './TaskRuntime';
import { TaskHistoryStore } from './TaskHistoryStore';
import { ProblemMatcherRegistry } from './diagnostics/ProblemMatcherRegistry';
import { IWorkspaceExecutionService } from '../execution/IWorkspaceExecutionService';
import { IWindowService } from '../WindowService';
import { TaskDefinition, TaskExecutionSnapshot, TaskEvent, Channels } from '@ag/protocol';
import { ServiceId, ServiceIds } from '../ServiceIds';
import { TaskRunner } from './TaskRunner';
import { TaskExecutionPlan } from './TaskExecutionPlan';
import type { ExecutionPolicyService } from '../security/ExecutionPolicyService';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { IpcHandlerRegistration, IIpcService } from '../IService';

export interface DiscoveredWorkspaceTask {
  id: string;
  label: string;
  kind: 'script' | 'test' | 'build' | 'custom';
  source: string;
  command: string;
  args: string[];
  cwd: string;
}

export class TaskService implements ITaskService, IIpcService {
  public readonly id = ServiceIds.Tasks;
  public readonly dependencies: readonly ServiceId[] = [
    ServiceIds.WorkspaceExecution,
    ServiceIds.Window,
  ];

  private definitionRegistry = new TaskDefinitionRegistry();
  private problemMatcherRegistry = new ProblemMatcherRegistry();
  private historyStore = new TaskHistoryStore();
  private runtime = new TaskRuntime();
  private scheduler = new TaskScheduler(this.runtime);

  constructor(
    private readonly windowServiceFactory: () => IWindowService,
    private readonly executionServiceFactory: () => IWorkspaceExecutionService,
    private readonly executionPolicyService?: ExecutionPolicyService
  ) {}

  public async initialize(): Promise<void> {
    // Initial setup if necessary
  }

  public async start(): Promise<void> {
    // Start listeners if necessary
  }

  public async stop(): Promise<void> {
    this.dispose();
  }

  public dispose(): void {
    this.runtime.dispose();
  }

  public registerProvider(provider: ITaskProvider): void {
    this.definitionRegistry.registerProvider(provider);
  }

  public async getTasks(workspaceId: string, forceRefresh = false): Promise<TaskDefinition[]> {
    return this.definitionRegistry.getTasks(workspaceId, forceRefresh);
  }

  private resolveTaskTarget(
    workspaceId: string,
    cwd: string
  ): {
    target: TaskExecutionPlan['target'];
    isDockerIsolated: boolean;
    targetKind: 'local' | 'docker';
  } {
    const policy = this.executionPolicyService?.getWorkspacePolicy(workspaceId);
    if (policy?.isolationMode === 'docker_isolated') {
      const hostRoot = fs.existsSync(workspaceId)
        ? fs.realpathSync(path.resolve(workspaceId))
        : path.resolve(workspaceId);
      return {
        target: {
          kind: 'docker',
          mode: 'isolated_sandbox',
          hostWorkspacePath: hostRoot,
          workingDirectory: cwd || hostRoot,
          networkMode: 'none',
        },
        isDockerIsolated: true,
        targetKind: 'docker',
      };
    }
    return {
      target: { kind: 'local' },
      isDockerIsolated: false,
      targetKind: 'local',
    };
  }

  public async executeTask(workspaceId: string, taskId: string): Promise<string> {
    const task = await this.definitionRegistry.getTask(workspaceId, taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found in workspace ${workspaceId}`);
    }

    const executionId = randomUUID();
    const effectiveCwd = task.cwd || workspaceId;
    const { target } = this.resolveTaskTarget(workspaceId, effectiveCwd);

    // Create execution plan
    const plan: TaskExecutionPlan = {
      definition: task,
      target,
      traceContext: {
        taskId: task.id,
        executionId,
        workspaceId,
        traceId: randomUUID(),
        correlationId: randomUUID(),
        reason: 'User',
      },
      executable: task.command || 'sh',
      args: task.args || [],
      cwd: effectiveCwd,
      environment: task.env || {},
    };

    const runner = new TaskRunner(
      executionId,
      plan,
      this.executionServiceFactory(),
      this.problemMatcherRegistry,
      (event: TaskEvent) => this.handleTaskEvent(event)
    );

    this.scheduler.schedule(runner);
    return executionId;
  }

  public cancelTask(executionId: string): void {
    this.runtime.cancel(executionId);
  }

  public getHistory(workspaceId: string): TaskExecutionSnapshot[] {
    return this.historyStore.getByWorkspace(workspaceId);
  }

  private handleTaskEvent(event: TaskEvent): void {
    if (event.category === 'lifecycle' && event.snapshot) {
      this.historyStore.save(event.snapshot);
    }

    // Broadcast event to renderer via WindowService
    this.windowServiceFactory().broadcast(Channels.Tasks.OnEvent, event);
  }

  public async discoverWorkspaceTasks(workspacePath: string): Promise<DiscoveredWorkspaceTask[]> {
    if (!workspacePath || !fs.existsSync(workspacePath)) return [];
    const tasks: DiscoveredWorkspaceTask[] = [];
    const resolved = path.resolve(workspacePath);

    const pkgPath = path.join(resolved, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const pm = fs.existsSync(path.join(resolved, 'pnpm-lock.yaml'))
          ? 'pnpm'
          : fs.existsSync(path.join(resolved, 'yarn.lock'))
            ? 'yarn'
            : 'npm';
        const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        for (const [name] of Object.entries(scripts)) {
          const lower = name.toLowerCase();
          const kind: DiscoveredWorkspaceTask['kind'] =
            lower.includes('test') || lower.includes('spec')
              ? 'test'
              : lower.includes('build') || lower.includes('compile') || lower.includes('typecheck')
                ? 'build'
                : 'script';
          tasks.push({
            id: `pkg:${name}`,
            label: `${pm} run ${name}`,
            kind,
            source: 'package.json',
            command: pm,
            args: ['run', name],
            cwd: resolved,
          });
        }
      } catch {
        // ignore invalid package.json
      }
    }

    // Discover standalone Node test files (*.test.js / *.test.mjs) if no test script or as individual test targets
    try {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      for (const e of entries) {
        if (e.isFile() && /\.test\.(js|mjs|cjs)$/i.test(e.name)) {
          tasks.push({
            id: `node-test:${e.name}`,
            label: `node ${e.name}`,
            kind: 'test',
            source: e.name,
            command: 'node',
            args: [e.name],
            cwd: resolved,
          });
        }
      }
    } catch {
      // ignore read errors
    }

    if (fs.existsSync(path.join(resolved, 'Cargo.toml'))) {
      tasks.push(
        { id: 'cargo:build', label: 'cargo build', kind: 'build', source: 'Cargo.toml', command: 'cargo', args: ['build'], cwd: resolved },
        { id: 'cargo:test', label: 'cargo test', kind: 'test', source: 'Cargo.toml', command: 'cargo', args: ['test'], cwd: resolved }
      );
    }

    if (fs.existsSync(path.join(resolved, 'go.mod'))) {
      tasks.push(
        { id: 'go:build', label: 'go build ./...', kind: 'build', source: 'go.mod', command: 'go', args: ['build', './...'], cwd: resolved },
        { id: 'go:test', label: 'go test ./...', kind: 'test', source: 'go.mod', command: 'go', args: ['test', './...'], cwd: resolved }
      );
    }

    if (fs.existsSync(path.join(resolved, 'pyproject.toml')) || fs.existsSync(path.join(resolved, 'pytest.ini'))) {
      tasks.push({
        id: 'python:pytest',
        label: 'pytest',
        kind: 'test',
        source: 'python',
        command: 'pytest',
        args: [],
        cwd: resolved,
      });
    }

    return tasks;
  }

  public async runWorkspaceTask(payload: {
    workspacePath: string;
    taskId?: string;
    label?: string;
    command: string;
    args?: string[];
  }): Promise<{ executionId: string }> {
    const executionId = randomUUID();
    const cwd = path.resolve(payload.workspacePath);
    const { target, isDockerIsolated, targetKind } = this.resolveTaskTarget(cwd, cwd);
    const resolvedCommand =
      !isDockerIsolated &&
      process.platform === 'win32' &&
      /^(npm|pnpm|yarn|npx)$/i.test(payload.command.trim())
        ? `${payload.command.trim()}.cmd`
        : payload.command;

    const definition: TaskDefinition = {
      id: payload.taskId || `custom:${executionId}`,
      name: payload.label || `${payload.command} ${(payload.args || []).join(' ')}`.trim(),
      type: 'shell',
      command: resolvedCommand,
      args: payload.args || [],
      cwd,
      group: 'build',
    };

    const plan: TaskExecutionPlan = {
      definition,
      target,
      traceContext: {
        taskId: definition.id,
        executionId,
        workspaceId: cwd,
        traceId: randomUUID(),
        correlationId: randomUUID(),
        reason: 'User',
      },
      executable: resolvedCommand,
      args: payload.args || [],
      cwd,
      environment: {},
    };

    const runner = new TaskRunner(
      executionId,
      plan,
      this.executionServiceFactory(),
      this.problemMatcherRegistry,
      (event: TaskEvent) => this.handleTaskEvent(event)
    );
    void Promise.resolve(this.scheduler.schedule(runner)).catch((err: any) => {
      this.handleTaskEvent({
        category: 'output',
        kind: 'stderr',
        executionId,
        data: `${err?.message || 'Task execution failed'}\n`,
      });
      this.handleTaskEvent({
        category: 'lifecycle',
        kind: 'completed',
        executionId,
        snapshot: {
          executionId,
          taskId: definition.id,
          trace: plan.traceContext,
          state: 'failed',
          exitCode: 1,
          startTime: Date.now(),
          endTime: Date.now(),
          targetKind,
          workspaceId: cwd,
          problemsFound: [],
        },
      });
    });
    return { executionId };
  }

  public registerHandlers(): IpcHandlerRegistration[] {
    return [
      {
        channel: Channels.Tasks.DiscoverRequest,
        handler: async (p: { workspacePath: string }) => await this.discoverWorkspaceTasks(p.workspacePath),
      },
      {
        channel: Channels.Tasks.RunRequest,
        handler: async (p: {
          workspacePath: string;
          taskId?: string;
          label?: string;
          command: string;
          args?: string[];
        }) => await this.runWorkspaceTask(p),
      },
      {
        channel: Channels.Tasks.CancelRequest,
        handler: async (p: { executionId: string }) => {
          this.cancelTask(p.executionId);
          return { cancelled: true };
        },
      },
    ];
  }
}
