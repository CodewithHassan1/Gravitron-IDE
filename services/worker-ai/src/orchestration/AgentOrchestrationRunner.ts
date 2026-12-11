import { randomUUID } from 'crypto';
import * as path from 'path';
import { AgentProtocol } from '@ag/protocol';
import {
  AIProvider,
  AIStreamEventType,
  ProviderType,
  ProviderConfig,
} from '@ag/ai-providers';
import { AgentSession, AgentSessionOptions } from '../AgentSession';
import { DelegationContext } from '../DelegationContext';
import { ToolRegistry } from '../tools/ToolRegistry';
import { DynamicSpecialistRouter, RoutingContext } from './DynamicSpecialistRouter';
import { ExecutionCheckpointStore } from './ExecutionCheckpointStore';
import {
  MultiAgentOrchestrator,
  PlanDecomposer,
  SubtaskExecutor,
  VerificationRunner,
} from './MultiAgentOrchestrator';

export interface OrchestrationSessionContext {
  workspaceId: string;
  delegation: DelegationContext;
  providerType: ProviderType;
  providerConfig: ProviderConfig;
  provider: AIProvider;
  toolRegistry: ToolRegistry;
  capabilityBridge: AgentProtocol.IAgentCapabilityBridge;
  sessionOptions?: AgentSessionOptions;
  routingContext: RoutingContext;
  onSessionCreated?: (session: AgentSession) => void;
  onSessionFinished?: (agentId: string) => void;
  emitEvent: (event: AgentProtocol.AgentEventEnvelope) => void;
}

const READ_ONLY_ROLES = new Set<AgentProtocol.SpecialistRole>([
  'architect',
  'researcher',
  'reviewer',
  'security',
]);

function buildRoleScopedToolRegistry(
  baseRegistry: ToolRegistry,
  role: AgentProtocol.SpecialistRole
): ToolRegistry {
  if (READ_ONLY_ROLES.has(role)) {
    return baseRegistry.createFiltered((tool) => tool.definition.riskLevel === 'read');
  }
  // Mutating/testing roles (developer, tester, debugger) retain workspace tools
  // but still pass through ExecutionPolicyService, workspace trust, and approvals.
  return baseRegistry.createFiltered((tool) => tool.definition.riskLevel !== 'destructive');
}

const ROLE_INSTRUCTIONS: Record<AgentProtocol.SpecialistRole, string> = {
  orchestrator: 'Coordinate work, synthesize results, and ensure all requirements are met.',
  architect: 'Design module boundaries, interfaces, and implementation plan. Do not make unrelated edits.',
  researcher: 'Inspect relevant workspace files and summarize findings concisely with exact paths and symbols.',
  developer: 'Implement the requested code changes cleanly using read_file and write_file tools.',
  reviewer: 'Review the modified files for correctness, edge cases, and adherence to requirements.',
  tester: 'Write or run tests using execute_command and verify actual passing output.',
  security: 'Audit permissions, tenant boundaries, and secret handling; report concrete findings.',
  debugger: 'Diagnose the root cause of failures, apply a targeted fix, and verify the fix.',
};

export function createWorkspaceOrchestrator(params: {
  checkpointDir: string;
  sessionCtx: OrchestrationSessionContext;
  router?: DynamicSpecialistRouter;
}): MultiAgentOrchestrator {
  const { checkpointDir, sessionCtx } = params;
  const checkpointStore = new ExecutionCheckpointStore(checkpointDir);
  const router = params.router || new DynamicSpecialistRouter();

  const decomposer: PlanDecomposer = {
    async decompose({ objective, maxSubtasks, signal }) {
      if (signal.aborted) {
        throw new Error('Orchestration aborted during planning');
      }
      try {
        let raw = '';
        for await (const ev of sessionCtx.provider.streamChat(
          {
            model:
              sessionCtx.sessionOptions?.model ||
              (sessionCtx.providerConfig as any).model ||
              (sessionCtx.providerConfig as any).defaultModel ||
              'default',
            messages: [
              {
                role: 'system',
                content:
                  'You are a software engineering orchestrator. Decompose the objective into 2 to ' +
                  `${Math.min(5, maxSubtasks)} sequential or parallel subtasks as a JSON array. ` +
                  'Each item must have: {"id":"task-1","title":"...","description":"...","role":"researcher|architect|developer|tester|reviewer|security|debugger","dependsOn":[]}. ' +
                  'Return ONLY valid JSON array, no markdown.',
              },
              { role: 'user', content: objective },
            ],
            maxTokens: 700,
          },
          signal
        )) {
          if (ev.type === AIStreamEventType.TextDelta && ev.content) {
            raw += ev.content;
          }
        }
        raw = raw.trim();
        const jsonMatch = raw.match(/\[[\s\S]*\]/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return parsed.slice(0, maxSubtasks);
          }
        }
      } catch {
        // Fallback to deterministic multi-agent decomposition below
      }

      return [
        {
          id: 'task-1',
          title: 'Inspect workspace context',
          description: `Inspect existing files in the workspace relevant to: ${objective}`,
          role: 'researcher',
          dependsOn: [],
        },
        {
          id: 'task-2',
          title: 'Implement solution',
          description: `Implement the required changes for: ${objective}`,
          role: 'developer',
          dependsOn: ['task-1'],
        },
        {
          id: 'task-3',
          title: 'Verify and test changes',
          description: `Verify the implemented changes and run relevant checks/tests for: ${objective}`,
          role: 'tester',
          dependsOn: ['task-2'],
        },
      ];
    },
  };

  const executor: SubtaskExecutor = {
    async executeSubtask({ run, subtask, routing, handoffContext, signal, onChildAgentStarted }) {
      const childAgentId = `${run.agentId}::${subtask.id}::${randomUUID().slice(0, 6)}`;
      onChildAgentStarted?.(childAgentId);

      sessionCtx.emitEvent({
        eventId: randomUUID(),
        agentId: run.agentId,
        workspaceId: run.workspaceId,
        sequence: Date.now(),
        timestamp: Date.now(),
        type: AgentProtocol.AgentEventType.SpecialistDelegation,
        payload: {
          type: AgentProtocol.AgentEventType.SpecialistDelegation,
          agentId: run.agentId,
          specialistName: `${routing.selectedSpecialistId} (${routing.selectedRole})`,
          status: 'running',
          reason: routing.rationale,
          taskId: subtask.id,
        },
      });

      const scopedToolRegistry = buildRoleScopedToolRegistry(
        sessionCtx.toolRegistry,
        routing.selectedRole
      );

      const childSession = new AgentSession(
        childAgentId,
        run.workspaceId,
        sessionCtx.delegation,
        sessionCtx.provider,
        (childEvent) => {
          // Forward tool approvals and command updates with childAgentId so UI/IPC can approve them
          sessionCtx.emitEvent(childEvent);
        },
        scopedToolRegistry,
        sessionCtx.capabilityBridge,
        {
          ...sessionCtx.sessionOptions,
          maxIterations: sessionCtx.sessionOptions?.maxIterations ?? 8,
        }
      );

      sessionCtx.onSessionCreated?.(childSession);

      const onAbort = () => childSession.cancel();
      signal.addEventListener('abort', onAbort, { once: true });

      const specialistPrompt = [
        `Role: ${routing.selectedRole.toUpperCase()} (${routing.selectedSpecialistId})`,
        `Role Guidance: ${ROLE_INSTRUCTIONS[routing.selectedRole]}`,
        `Overall Objective: ${run.objective}`,
        `Assigned Subtask [${subtask.id}]: ${subtask.title}`,
        `Instructions: ${subtask.description}`,
        subtask.targetFiles?.length ? `Target Files: ${subtask.targetFiles.join(', ')}` : '',
        handoffContext || '',
        'Use workspace tools to read/write files or run commands as needed, then provide a concise summary of what you observed, changed, and verified.',
      ]
        .filter(Boolean)
        .join('\n\n');

      try {
        await childSession.start(specialistPrompt);
        const snapshot = childSession.getSnapshot();
        const assistantMsgs = snapshot.displayMessages.filter((m) => m.role === 'assistant');
        const lastContent =
          assistantMsgs[assistantMsgs.length - 1]?.content?.trim() ||
          `Subtask ${subtask.id} finished in state ${snapshot.state}`;

        const succeeded = snapshot.state === AgentProtocol.AgentState.Completed;
        const artifactsModified = Array.from(
          new Set(
            snapshot.displayMessages
              .flatMap((m) => m.toolCalls || [])
              .filter((tc) => tc.name === 'write_file' || tc.name === 'edit_file')
              .map((tc) => {
                const args = (tc.arguments as Record<string, any>) || {};
                return String(args.path || args.filePath || '').trim();
              })
              .filter(Boolean)
          )
        );

        sessionCtx.emitEvent({
          eventId: randomUUID(),
          agentId: run.agentId,
          workspaceId: run.workspaceId,
          sequence: Date.now(),
          timestamp: Date.now(),
          type: AgentProtocol.AgentEventType.SpecialistDelegation,
          payload: {
            type: AgentProtocol.AgentEventType.SpecialistDelegation,
            agentId: run.agentId,
            specialistName: `${routing.selectedSpecialistId} (${routing.selectedRole})`,
            status: succeeded ? 'completed' : 'failed',
            summary: lastContent.slice(0, 300),
            evaluation: succeeded ? 'accepted' : 'rejected',
            taskId: subtask.id,
          },
        });

        const completedToolCalls = snapshot.completedToolCalls || [];
        const hasPolicyDenial = completedToolCalls.some(
          (tc) => tc.outcome === 'denied' || tc.outcome === 'blocked_policy'
        );
        const verified =
          succeeded &&
          (lastContent.length > 0 || artifactsModified.length > 0 || completedToolCalls.length > 0);
        const failureError = succeeded
          ? undefined
          : snapshot.stopReason === 'provider_failure'
            ? `Specialist provider error (${snapshot.state})`
            : hasPolicyDenial
              ? `Specialist blocked by execution policy (${snapshot.state})`
              : `Specialist ended in state ${snapshot.state}`;

        return {
          success: succeeded,
          summary: lastContent,
          artifactsModified: artifactsModified.length > 0 ? artifactsModified : undefined,
          plan: snapshot.plan,
          completedToolCalls,
          verified,
          retryable: succeeded
            ? undefined
            : !hasPolicyDenial && snapshot.stopReason !== 'fatal_error',
          failureCategory: succeeded
            ? undefined
            : hasPolicyDenial
              ? 'policy_denied'
              : snapshot.stopReason || 'subtask_failed',
          error: failureError,
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        sessionCtx.onSessionFinished?.(childAgentId);
      }
    },
  };

  const verifier: VerificationRunner = {
    async verify({ run }) {
      const completed = run.subtasks.filter((s) => s.status === 'completed');
      const failed = run.subtasks.filter((s) => s.status === 'failed');
      const passed = failed.length === 0 && completed.length > 0;
      return {
        passed,
        checks: [
          {
            name: 'Subtask Completion Check',
            passed,
            details: `${completed.length}/${run.subtasks.length} subtasks completed (${failed.length} failed)`,
          },
        ],
        summary: passed
          ? `All ${completed.length} orchestrated subtasks completed successfully.`
          : `${failed.length} subtask(s) failed during orchestration.`,
        verifiedAt: Date.now(),
      };
    },
  };

  return new MultiAgentOrchestrator({
    router,
    checkpointStore: new ExecutionCheckpointStore(path.resolve(checkpointDir)),
    decomposer,
    executor,
    verifier,
    emitEvent: sessionCtx.emitEvent,
  });
}
