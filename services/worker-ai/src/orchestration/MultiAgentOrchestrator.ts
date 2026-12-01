import { randomUUID } from 'crypto';
import { AgentProtocol } from '@ag/protocol';
import { DynamicSpecialistRouter, RoutingContext } from './DynamicSpecialistRouter';
import { ExecutionCheckpointStore } from './ExecutionCheckpointStore';

export interface SubtaskExecutionResult {
  success: boolean;
  summary: string;
  artifactsModified?: string[];
  tokensUsed?: number;
  error?: string;
}

export interface SubtaskExecutor {
  executeSubtask(params: {
    run: AgentProtocol.OrchestrationRunState;
    subtask: AgentProtocol.OrchestrationSubtask;
    routing: AgentProtocol.RoutingDecision;
    handoffContext: string;
    signal: AbortSignal;
    onChildAgentStarted?: (childAgentId: string) => void;
  }): Promise<SubtaskExecutionResult>;
}

export interface PlanDecomposer {
  decompose(params: {
    objective: string;
    workspaceId: string;
    maxSubtasks: number;
    signal: AbortSignal;
  }): Promise<
    Array<{
      id?: string;
      title: string;
      description: string;
      role: AgentProtocol.SpecialistRole;
      dependsOn?: string[];
      targetFiles?: string[];
      acceptanceCriteria?: string[];
    }>
  >;
}

export interface VerificationRunner {
  verify(params: {
    run: AgentProtocol.OrchestrationRunState;
    signal: AbortSignal;
  }): Promise<AgentProtocol.VerificationOutcome>;
}

export interface StartOrchestrationParams {
  runId?: string;
  agentId: string;
  workspaceId: string;
  conversationId?: string;
  objective: string;
  routingContext: RoutingContext;
  limits?: Partial<AgentProtocol.OrchestrationLimits>;
}

const DEFAULT_LIMITS: AgentProtocol.OrchestrationLimits = {
  maxConcurrency: 2,
  maxDepth: 3,
  maxSubtasks: 8,
  maxRetriesPerSubtask: 2,
  maxTokenBudget: 120_000,
  subtaskTimeoutMs: 180_000,
};

const VALID_ROLES = new Set<AgentProtocol.SpecialistRole>([
  'architect',
  'researcher',
  'developer',
  'reviewer',
  'tester',
  'security',
  'debugger',
]);

export class MultiAgentOrchestrator {
  private readonly router: DynamicSpecialistRouter;
  private readonly checkpointStore: ExecutionCheckpointStore;
  private readonly decomposer: PlanDecomposer;
  private readonly executor: SubtaskExecutor;
  private readonly verifier?: VerificationRunner;
  private readonly emitEvent: (event: AgentProtocol.AgentEventEnvelope) => void;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeRuns = new Map<string, AgentProtocol.OrchestrationRunState>();
  private sequence = 0;

  constructor(options: {
    router?: DynamicSpecialistRouter;
    checkpointStore: ExecutionCheckpointStore;
    decomposer: PlanDecomposer;
    executor: SubtaskExecutor;
    verifier?: VerificationRunner;
    emitEvent: (event: AgentProtocol.AgentEventEnvelope) => void;
  }) {
    this.router = options.router || new DynamicSpecialistRouter();
    this.checkpointStore = options.checkpointStore;
    this.decomposer = options.decomposer;
    this.executor = options.executor;
    this.verifier = options.verifier;
    this.emitEvent = options.emitEvent;
  }

  public getRun(runId: string): AgentProtocol.OrchestrationRunState | null {
    return this.activeRuns.get(runId) || this.checkpointStore.loadRun(runId);
  }

  public listRuns(workspaceId?: string): AgentProtocol.OrchestrationRunState[] {
    return this.checkpointStore.listRuns(workspaceId);
  }

  public cancelRun(runId: string, pauseForResume = false): boolean {
    const controller = this.activeControllers.get(runId);
    const run = this.getRun(runId);
    if (run && pauseForResume) {
      run.phase = 'paused';
      run.resumable = true;
      run.updatedAt = Date.now();
      this.persistAndEmit(run);
    }
    if (controller) {
      controller.abort();
      return true;
    }
    return Boolean(run);
  }

  public async startRun(params: StartOrchestrationParams): Promise<AgentProtocol.OrchestrationRunState> {
    const runId = params.runId || randomUUID();
    const isLocal = params.routingContext.providerType === 'local' || params.routingContext.isLocalOnly;
    const limits: AgentProtocol.OrchestrationLimits = {
      ...DEFAULT_LIMITS,
      maxConcurrency: isLocal ? 1 : DEFAULT_LIMITS.maxConcurrency,
      ...params.limits,
    };

    const now = Date.now();
    const run: AgentProtocol.OrchestrationRunState = {
      runId,
      agentId: params.agentId,
      workspaceId: params.workspaceId,
      conversationId: params.conversationId,
      objective: params.objective,
      phase: 'planning',
      subtasks: [],
      messages: [],
      limits,
      tokensUsed: 0,
      replanCount: 0,
      resumable: true,
      createdAt: now,
      updatedAt: now,
    };

    const controller = new AbortController();
    this.activeControllers.set(runId, controller);
    this.activeRuns.set(runId, run);
    this.persistAndEmit(run);

    try {
      const rawSteps = await this.decomposer.decompose({
        objective: params.objective,
        workspaceId: params.workspaceId,
        maxSubtasks: limits.maxSubtasks,
        signal: controller.signal,
      });

      const subtasks = this.normalizeSubtasks(rawSteps, limits);
      run.subtasks = subtasks;
      run.phase = 'delegating';
      this.persistAndEmit(run);

      return await this.executeRunLoop(run, params.routingContext, controller);
    } catch (err: any) {
      if (controller.signal.aborted) {
        if ((run.phase as AgentProtocol.OrchestrationPhase) !== 'paused') {
          run.phase = 'cancelled';
        }
      } else {
        run.phase = 'failed';
        run.error = err?.message || String(err);
      }
      run.updatedAt = Date.now();
      this.persistAndEmit(run);
      return run;
    } finally {
      this.activeControllers.delete(runId);
    }
  }

  public async resumeRun(
    runId: string,
    routingContext: RoutingContext,
    newAgentId?: string
  ): Promise<AgentProtocol.OrchestrationRunState> {
    const existing = this.getRun(runId);
    if (!existing) {
      throw new Error(`Orchestration run '${runId}' not found`);
    }
    if (existing.phase === 'completed') {
      return existing;
    }

    const run: AgentProtocol.OrchestrationRunState = {
      ...existing,
      agentId: newAgentId || existing.agentId,
      error: undefined,
      updatedAt: Date.now(),
    };

    // Reset interrupted subtasks while preserving already completed subtasks
    for (const subtask of run.subtasks) {
      if (subtask.status === 'running' || subtask.status === 'queued' || subtask.status === 'cancelled') {
        subtask.status = 'pending';
      } else if (subtask.status === 'failed' && subtask.attempt < subtask.maxAttempts) {
        subtask.status = 'pending';
      }
    }

    run.phase = 'executing';
    const controller = new AbortController();
    this.activeControllers.set(runId, controller);
    this.activeRuns.set(runId, run);
    this.persistAndEmit(run);

    try {
      return await this.executeRunLoop(run, routingContext, controller);
    } catch (err: any) {
      if (controller.signal.aborted) {
        if ((run.phase as AgentProtocol.OrchestrationPhase) !== 'paused') {
          run.phase = 'cancelled';
        }
      } else {
        run.phase = 'failed';
        run.error = err?.message || String(err);
      }
      run.updatedAt = Date.now();
      this.persistAndEmit(run);
      return run;
    } finally {
      this.activeControllers.delete(runId);
    }
  }

  private normalizeSubtasks(
    rawSteps: Array<{
      id?: string;
      title: string;
      description: string;
      role: AgentProtocol.SpecialistRole;
      dependsOn?: string[];
      targetFiles?: string[];
      acceptanceCriteria?: string[];
    }>,
    limits: AgentProtocol.OrchestrationLimits
  ): AgentProtocol.OrchestrationSubtask[] {
    const capped = rawSteps.slice(0, limits.maxSubtasks);
    const idMap = new Map<string, string>();
    const subtasks: AgentProtocol.OrchestrationSubtask[] = capped.map((step, idx) => {
      const normalizedId = step.id && step.id.trim() ? step.id.trim() : `task-${idx + 1}`;
      idMap.set(normalizedId, normalizedId);
      const role = VALID_ROLES.has(step.role) ? step.role : 'developer';
      return {
        id: normalizedId,
        title: step.title || `Subtask ${idx + 1}`,
        description: step.description || step.title || 'Execute assigned subtask',
        role,
        dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn : [],
        targetFiles: step.targetFiles,
        acceptanceCriteria: step.acceptanceCriteria,
        status: 'pending',
        attempt: 0,
        maxAttempts: Math.max(1, limits.maxRetriesPerSubtask + 1),
      };
    });

    // Ensure valid dependency references (no self-deps or missing IDs)
    const validIds = new Set(subtasks.map((s) => s.id));
    for (const s of subtasks) {
      s.dependsOn = s.dependsOn.filter((dep) => validIds.has(dep) && dep !== s.id);
    }
    return subtasks;
  }

  private async executeRunLoop(
    run: AgentProtocol.OrchestrationRunState,
    routingContext: RoutingContext,
    controller: AbortController
  ): Promise<AgentProtocol.OrchestrationRunState> {
    run.phase = 'executing';
    this.persistAndEmit(run);

    await this.runPendingSubtasks(run, routingContext, controller);

    if (controller.signal.aborted) {
      if ((run.phase as AgentProtocol.OrchestrationPhase) !== 'paused') {
        run.phase = 'cancelled';
      }
      run.updatedAt = Date.now();
      this.persistAndEmit(run);
      return run;
    }

    const failed = run.subtasks.filter((s) => s.status === 'failed');
    if (failed.length > 0) {
      run.phase = 'failed';
      run.error = `Subtask(s) failed: ${failed.map((f) => `${f.id} (${f.error || 'error'})`).join(', ')}`;
      run.updatedAt = Date.now();
      this.persistAndEmit(run);
      return run;
    }

    // Integrate & Verify
    run.phase = 'integrating';
    this.persistAndEmit(run);

    if (this.verifier) {
      run.phase = 'verifying';
      this.persistAndEmit(run);
      const verification = await this.verifier.verify({ run, signal: controller.signal });
      run.verification = verification;
      this.persistAndEmit(run);

      if (!verification.passed && run.replanCount < 1 && !controller.signal.aborted) {
        run.phase = 'reflecting';
        run.replanCount += 1;
        this.persistAndEmit(run);

        const repairSubtask: AgentProtocol.OrchestrationSubtask = {
          id: `repair-${run.replanCount}`,
          title: 'Repair verification failure',
          description: `Fix the failed verification checks: ${verification.summary}`,
          role: 'debugger',
          dependsOn: run.subtasks.map((s) => s.id),
          status: 'pending',
          attempt: 0,
          maxAttempts: Math.max(1, run.limits.maxRetriesPerSubtask + 1),
        };
        run.subtasks.push(repairSubtask);
        run.phase = 'repairing';
        this.persistAndEmit(run);

        await this.runPendingSubtasks(run, routingContext, controller);

        if (!controller.signal.aborted && repairSubtask.status === 'completed') {
          run.phase = 'verifying';
          this.persistAndEmit(run);
          run.verification = await this.verifier.verify({ run, signal: controller.signal });
        }
      }

      if (run.verification && !run.verification.passed) {
        run.phase = 'failed';
        run.error = `Verification failed: ${run.verification.summary}`;
        run.updatedAt = Date.now();
        this.persistAndEmit(run);
        return run;
      }
    }

    run.phase = 'completed';
    run.resumable = false;
    run.updatedAt = Date.now();
    this.persistAndEmit(run);
    return run;
  }

  private async runPendingSubtasks(
    run: AgentProtocol.OrchestrationRunState,
    routingContext: RoutingContext,
    controller: AbortController
  ): Promise<void> {
    const runningTasks = new Map<string, Promise<void>>();
    const activeFiles = new Set<string>();

    while (!controller.signal.aborted) {
      const completedIds = new Set(
        run.subtasks.filter((s) => s.status === 'completed').map((s) => s.id)
      );

      const ready = run.subtasks.filter(
        (s) =>
          s.status === 'pending' &&
          s.dependsOn.every((dep) => completedIds.has(dep)) &&
          !runningTasks.has(s.id)
      );

      for (const subtask of ready) {
        if (runningTasks.size >= run.limits.maxConcurrency) break;
        if (run.tokensUsed >= run.limits.maxTokenBudget) {
          throw new Error(
            `Orchestration token budget (${run.limits.maxTokenBudget}) exhausted`
          );
        }

        // Prevent concurrent mutations to overlapping target files
        const files = subtask.targetFiles || [];
        const hasConflict = files.some((f) => activeFiles.has(f));
        if (hasConflict && runningTasks.size > 0) continue;

        for (const f of files) activeFiles.add(f);
        subtask.status = 'queued';

        const p = this.executeSingleSubtask(run, subtask, routingContext, controller)
          .finally(() => {
            runningTasks.delete(subtask.id);
            for (const f of files) activeFiles.delete(f);
          });
        runningTasks.set(subtask.id, p);
      }

      if (runningTasks.size === 0) {
        break;
      }

      await Promise.race(runningTasks.values());
    }

    if (runningTasks.size > 0) {
      await Promise.allSettled(runningTasks.values());
    }
  }

  private async executeSingleSubtask(
    run: AgentProtocol.OrchestrationRunState,
    subtask: AgentProtocol.OrchestrationSubtask,
    routingContext: RoutingContext,
    controller: AbortController
  ): Promise<void> {
    const excluded = new Set<string>(routingContext.excludedSpecialistIds || []);
    let decision = subtask.routing || this.router.route(subtask, { ...routingContext, excludedSpecialistIds: excluded });

    while (subtask.attempt < subtask.maxAttempts && !controller.signal.aborted) {
      subtask.attempt += 1;
      subtask.routing = decision;
      subtask.status = 'running';
      subtask.startedAt = Date.now();
      subtask.error = undefined;

      this.emitEnvelope(run, AgentProtocol.AgentEventType.RoutingDecisionMade, {
        runId: run.runId,
        decision,
      });

      const assignmentMsg: AgentProtocol.InterAgentMessage = {
        id: randomUUID(),
        runId: run.runId,
        fromRole: 'orchestrator',
        toRole: decision.selectedRole,
        fromAgentId: run.agentId,
        toAgentId: decision.selectedSpecialistId,
        taskId: subtask.id,
        kind: subtask.attempt > 1 ? 'repair_request' : 'task_assignment',
        summary: `Assigned "${subtask.title}" (attempt ${subtask.attempt}/${subtask.maxAttempts}) to ${decision.selectedSpecialistId}: ${decision.rationale}`,
        timestamp: Date.now(),
      };
      this.appendMessage(run, assignmentMsg);
      this.persistAndEmit(run);

      const handoffContext = this.buildHandoffContext(run, subtask);

      try {
        const result = await this.executor.executeSubtask({
          run,
          subtask,
          routing: decision,
          handoffContext,
          signal: controller.signal,
          onChildAgentStarted: (childId) => {
            subtask.assignedAgentId = childId;
            this.persistAndEmit(run);
          },
        });

        run.tokensUsed += result.tokensUsed || 0;

        if (controller.signal.aborted) {
          subtask.status =
            (run.phase as AgentProtocol.OrchestrationPhase) === 'paused' ? 'pending' : 'cancelled';
          this.persistAndEmit(run);
          return;
        }

        if (result.success) {
          this.router.recordOutcome(decision.selectedSpecialistId, true);
          subtask.status = 'completed';
          subtask.completedAt = Date.now();
          subtask.resultSummary = result.summary;
          subtask.artifactsModified = result.artifactsModified;

          this.appendMessage(run, {
            id: randomUUID(),
            runId: run.runId,
            fromRole: decision.selectedRole,
            toRole: 'orchestrator',
            fromAgentId: subtask.assignedAgentId || decision.selectedSpecialistId,
            toAgentId: run.agentId,
            taskId: subtask.id,
            kind: 'result',
            summary: result.summary,
            timestamp: Date.now(),
          });
          this.persistAndEmit(run);
          return;
        }

        // Failure path: record and attempt fallback reassignment
        subtask.error = result.error || 'Subtask execution failed';
        excluded.add(decision.selectedSpecialistId);

        if (subtask.attempt < subtask.maxAttempts && !controller.signal.aborted) {
          subtask.status = 'reassigned';
          decision = this.router.selectFallback(decision.selectedSpecialistId, subtask, {
            ...routingContext,
            excludedSpecialistIds: excluded,
          });
          this.appendMessage(run, {
            id: randomUUID(),
            runId: run.runId,
            fromRole: decision.selectedRole,
            toRole: 'orchestrator',
            fromAgentId: subtask.assignedAgentId || decision.selectedSpecialistId,
            toAgentId: run.agentId,
            taskId: subtask.id,
            kind: 'escalation',
            summary: `Subtask "${subtask.title}" failed (${subtask.error}); reassigning to ${decision.selectedSpecialistId}`,
            timestamp: Date.now(),
          });
          this.persistAndEmit(run);
        } else {
          subtask.status = 'failed';
          subtask.completedAt = Date.now();
          this.persistAndEmit(run);
        }
      } catch (err: any) {
        if (controller.signal.aborted) {
          subtask.status = run.phase === 'paused' ? 'pending' : 'cancelled';
          this.persistAndEmit(run);
          return;
        }
        subtask.error = err?.message || String(err);
        excluded.add(decision.selectedSpecialistId);
        if (subtask.attempt < subtask.maxAttempts) {
          subtask.status = 'reassigned';
          decision = this.router.selectFallback(decision.selectedSpecialistId, subtask, {
            ...routingContext,
            excludedSpecialistIds: excluded,
          });
          this.persistAndEmit(run);
        } else {
          subtask.status = 'failed';
          subtask.completedAt = Date.now();
          this.persistAndEmit(run);
        }
      }
    }
  }

  private buildHandoffContext(
    run: AgentProtocol.OrchestrationRunState,
    subtask: AgentProtocol.OrchestrationSubtask
  ): string {
    const depResults = run.subtasks
      .filter((s) => subtask.dependsOn.includes(s.id) && s.status === 'completed')
      .map((s) => `- [${s.role}] ${s.title}: ${s.resultSummary || 'Completed'}`);
    if (depResults.length === 0) return '';
    return `Completed dependency outputs:\n${depResults.join('\n')}`;
  }

  private appendMessage(
    run: AgentProtocol.OrchestrationRunState,
    message: AgentProtocol.InterAgentMessage
  ): void {
    run.messages.push(message);
    this.emitEnvelope(run, AgentProtocol.AgentEventType.InterAgentMessageSent, { message });
  }

  private persistAndEmit(run: AgentProtocol.OrchestrationRunState): void {
    run.updatedAt = Date.now();
    this.checkpointStore.saveRun(run);

    // Keep legacy AgentPlan synchronized for existing UI consumers
    const plan: AgentProtocol.AgentPlan = {
      steps: run.subtasks.map((s) => ({
        id: s.id,
        description: `[${s.role}] ${s.title}`,
        status:
          s.status === 'completed'
            ? 'completed'
            : s.status === 'running' || s.status === 'queued' || s.status === 'reassigned'
              ? 'in_progress'
              : s.status === 'failed'
                ? 'failed'
                : s.status === 'skipped' || s.status === 'cancelled'
                  ? 'skipped'
                  : 'pending',
      })),
    };
    this.emitEnvelope(run, AgentProtocol.AgentEventType.PlanUpdated, { plan });
    this.emitEnvelope(run, AgentProtocol.AgentEventType.OrchestrationUpdated, { run });
  }

  private emitEnvelope(
    run: AgentProtocol.OrchestrationRunState,
    type: AgentProtocol.AgentEventType,
    payload: Omit<AgentProtocol.AgentEventPayload, 'type' | 'agentId'>
  ): void {
    this.sequence += 1;
    this.emitEvent({
      eventId: randomUUID(),
      agentId: run.agentId,
      workspaceId: run.workspaceId,
      sequence: this.sequence,
      timestamp: Date.now(),
      type,
      payload: {
        type,
        agentId: run.agentId,
        ...payload,
      } as AgentProtocol.AgentEventPayload,
    });
  }
}
