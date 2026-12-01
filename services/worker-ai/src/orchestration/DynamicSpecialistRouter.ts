import { AgentProtocol } from '@ag/protocol';
import { SpecialistRegistry } from '../mcp/SpecialistRegistry';

export interface SpecialistProfile {
  specialistId: string;
  role: AgentProtocol.SpecialistRole;
  target: AgentProtocol.ExecutionTarget;
  supportedTasks: string[];
  requiresNetwork: boolean;
  requiresCloudKey: boolean;
  mcpToolName?: string;
  costWeight: number; // lower = cheaper/faster
  baseCapabilityScore: number;
}

export interface RoutingContext {
  providerType: 'anthropic' | 'openai' | 'gemini' | 'local';
  isLocalOnly: boolean;
  mcpConnected: boolean;
  specialistRegistry?: SpecialistRegistry;
  allowCrossTenant?: boolean;
  excludedSpecialistIds?: Set<string>;
}

const BUILTIN_SPECIALIST_PROFILES: SpecialistProfile[] = [
  {
    specialistId: 'local-architect',
    role: 'architect',
    target: 'local_specialist',
    supportedTasks: ['architecture', 'design', 'plan', 'decompose', 'structure', 'interface', 'schema'],
    requiresNetwork: false,
    requiresCloudKey: false,
    costWeight: 1,
    baseCapabilityScore: 85,
  },
  {
    specialistId: 'local-researcher',
    role: 'researcher',
    target: 'local_specialist',
    supportedTasks: ['search', 'inspect', 'read', 'analyze', 'discover', 'context', 'investigate'],
    requiresNetwork: false,
    requiresCloudKey: false,
    costWeight: 1,
    baseCapabilityScore: 85,
  },
  {
    specialistId: 'local-developer',
    role: 'developer',
    target: 'local_specialist',
    supportedTasks: ['implement', 'code', 'write', 'edit', 'refactor', 'create', 'build', 'fix'],
    requiresNetwork: false,
    requiresCloudKey: false,
    costWeight: 1,
    baseCapabilityScore: 88,
  },
  {
    specialistId: 'local-reviewer',
    role: 'reviewer',
    target: 'local_specialist',
    supportedTasks: ['review', 'audit', 'verify', 'check', 'quality', 'inspect'],
    requiresNetwork: false,
    requiresCloudKey: false,
    costWeight: 1,
    baseCapabilityScore: 84,
  },
  {
    specialistId: 'local-tester',
    role: 'tester',
    target: 'local_specialist',
    supportedTasks: ['test', 'unit', 'integration', 'verify', 'assert', 'spec', 'run'],
    requiresNetwork: false,
    requiresCloudKey: false,
    costWeight: 1,
    baseCapabilityScore: 86,
  },
  {
    specialistId: 'local-security',
    role: 'security',
    target: 'local_specialist',
    supportedTasks: ['security', 'auth', 'tenant', 'permission', 'token', 'vulnerability', 'secret'],
    requiresNetwork: false,
    requiresCloudKey: false,
    costWeight: 1,
    baseCapabilityScore: 85,
  },
  {
    specialistId: 'local-debugger',
    role: 'debugger',
    target: 'local_specialist',
    supportedTasks: ['debug', 'repair', 'error', 'failure', 'bug', 'trace', 'fix'],
    requiresNetwork: false,
    requiresCloudKey: false,
    costWeight: 1,
    baseCapabilityScore: 86,
  },
  // Remote AgentRouter MCP consultation specialists (advisory/read-only unless explicitly sandboxed)
  {
    specialistId: 'mcp-softwareengineeringexpert',
    role: 'architect',
    target: 'remote_mcp_specialist',
    supportedTasks: ['architecture', 'design', 'refactor', 'complex'],
    requiresNetwork: true,
    requiresCloudKey: false,
    mcpToolName: 'softwareengineeringexpert',
    costWeight: 3,
    baseCapabilityScore: 90,
  },
  {
    specialistId: 'mcp-researchagent',
    role: 'researcher',
    target: 'remote_mcp_specialist',
    supportedTasks: ['research', 'investigate', 'docs', 'web'],
    requiresNetwork: true,
    requiresCloudKey: false,
    mcpToolName: 'researchagent',
    costWeight: 3,
    baseCapabilityScore: 89,
  },
  {
    specialistId: 'mcp-constructivecritic',
    role: 'reviewer',
    target: 'remote_mcp_specialist',
    supportedTasks: ['review', 'critique', 'edge-case', 'verify'],
    requiresNetwork: true,
    requiresCloudKey: false,
    mcpToolName: 'constructivecritic',
    costWeight: 3,
    baseCapabilityScore: 88,
  },
  // Cloud specialist profiles (used when active provider is cloud BYOK/subscription)
  {
    specialistId: 'cloud-architect',
    role: 'architect',
    target: 'cloud_specialist',
    supportedTasks: ['architecture', 'design', 'plan', 'decompose'],
    requiresNetwork: true,
    requiresCloudKey: true,
    costWeight: 2,
    baseCapabilityScore: 93,
  },
  {
    specialistId: 'cloud-developer',
    role: 'developer',
    target: 'cloud_specialist',
    supportedTasks: ['implement', 'code', 'write', 'edit', 'refactor', 'build'],
    requiresNetwork: true,
    requiresCloudKey: true,
    costWeight: 2,
    baseCapabilityScore: 94,
  },
  {
    specialistId: 'cloud-tester',
    role: 'tester',
    target: 'cloud_specialist',
    supportedTasks: ['test', 'unit', 'integration', 'verify'],
    requiresNetwork: true,
    requiresCloudKey: true,
    costWeight: 2,
    baseCapabilityScore: 92,
  },
  {
    specialistId: 'cloud-debugger',
    role: 'debugger',
    target: 'cloud_specialist',
    supportedTasks: ['debug', 'repair', 'error', 'failure', 'fix'],
    requiresNetwork: true,
    requiresCloudKey: true,
    costWeight: 2,
    baseCapabilityScore: 92,
  },
];

export class DynamicSpecialistRouter {
  private readonly profiles: SpecialistProfile[];
  private readonly stats = new Map<string, { successes: number; failures: number }>();

  constructor(customProfiles?: SpecialistProfile[]) {
    this.profiles = customProfiles ? [...customProfiles] : [...BUILTIN_SPECIALIST_PROFILES];
  }

  public recordOutcome(specialistId: string, succeeded: boolean): void {
    const entry = this.stats.get(specialistId) || { successes: 0, failures: 0 };
    if (succeeded) {
      entry.successes += 1;
    } else {
      entry.failures += 1;
    }
    this.stats.set(specialistId, entry);
  }

  public getStats(specialistId: string): { successes: number; failures: number } {
    return this.stats.get(specialistId) || { successes: 0, failures: 0 };
  }

  public route(
    subtask: Pick<AgentProtocol.OrchestrationSubtask, 'id' | 'title' | 'description' | 'role'>,
    context: RoutingContext
  ): AgentProtocol.RoutingDecision {
    const text = `${subtask.title} ${subtask.description}`.toLowerCase();
    const candidates: AgentProtocol.RoutingCandidateScore[] = [];

    for (const profile of this.profiles) {
      const reasons: string[] = [];
      let rejectedReason: string | undefined;

      if (context.excludedSpecialistIds?.has(profile.specialistId)) {
        rejectedReason = 'Excluded after previous failure in this run';
      } else if (context.isLocalOnly && profile.requiresNetwork) {
        rejectedReason = 'Offline/local-only mode blocks network specialists';
      } else if (profile.requiresCloudKey && context.providerType === 'local') {
        rejectedReason = 'Active provider is local; cloud specialist unavailable';
      } else if (profile.mcpToolName) {
        if (!context.mcpConnected) {
          rejectedReason = 'AgentRouter MCP not connected';
        } else if (
          context.specialistRegistry &&
          !context.specialistRegistry.isAvailable(profile.mcpToolName)
        ) {
          rejectedReason = `MCP tool '${profile.mcpToolName}' not enabled or approved`;
        }
      }

      if (rejectedReason) {
        candidates.push({
          specialistId: profile.specialistId,
          role: profile.role,
          target: profile.target,
          score: 0,
          available: false,
          reasons,
          rejectedReason,
        });
        continue;
      }

      let score = profile.baseCapabilityScore;

      if (profile.role === subtask.role) {
        score += 30;
        reasons.push(`Exact role match (${profile.role})`);
      } else {
        score -= 20;
      }

      let keywordHits = 0;
      for (const kw of profile.supportedTasks) {
        if (text.includes(kw)) keywordHits += 1;
      }
      if (keywordHits > 0) {
        const boost = Math.min(15, keywordHits * 5);
        score += boost;
        reasons.push(`Task capability match (+${boost})`);
      }

      // Prefer local specialist for file-mutating/local-provider execution
      if (context.providerType === 'local' && profile.target === 'local_specialist') {
        score += 12;
        reasons.push('Local execution avoids network dependency');
      } else if (context.providerType !== 'local' && profile.target === 'cloud_specialist') {
        score += 10;
        reasons.push(`Matches active cloud provider (${context.providerType})`);
      }

      // Cost efficiency tie-breaker
      score -= profile.costWeight * 2;

      // Reliability adjustment from runtime history
      const stat = this.getStats(profile.specialistId);
      if (stat.failures > 0) {
        const penalty = Math.min(40, stat.failures * 20);
        score -= penalty;
        reasons.push(`Reliability penalty (-${penalty} from ${stat.failures} failure(s))`);
      }
      if (stat.successes > 0) {
        const bonus = Math.min(10, stat.successes * 3);
        score += bonus;
        reasons.push(`Proven reliability (+${bonus})`);
      }

      candidates.push({
        specialistId: profile.specialistId,
        role: profile.role,
        target: profile.target,
        score: Math.max(1, score),
        available: true,
        reasons,
      });
    }

    const available = candidates
      .filter((c) => c.available)
      .sort((a, b) => b.score - a.score);

    if (available.length === 0) {
      return {
        taskId: subtask.id,
        selectedSpecialistId: 'primary-orchestrator-fallback',
        selectedRole: subtask.role,
        target: 'primary_fallback',
        confidence: 0.5,
        rationale:
          'No specialized candidate was eligible under current provider/network constraints; falling back to Primary Orchestrator.',
        fallbackUsed: true,
        candidates,
        decidedAt: Date.now(),
      };
    }

    const best = available[0];
    const fallbackUsed = best.role !== subtask.role;
    const confidence = Math.min(0.99, Math.max(0.4, best.score / 130));

    return {
      taskId: subtask.id,
      selectedSpecialistId: best.specialistId,
      selectedRole: best.role,
      target: best.target,
      confidence: Number(confidence.toFixed(2)),
      rationale: `${best.specialistId} (${best.target}) selected with score ${best.score}: ${best.reasons.join('; ') || 'best available candidate'}`,
      fallbackUsed,
      candidates: candidates.sort((a, b) => b.score - a.score),
      decidedAt: Date.now(),
    };
  }

  public selectFallback(
    failedSpecialistId: string,
    subtask: Pick<AgentProtocol.OrchestrationSubtask, 'id' | 'title' | 'description' | 'role'>,
    context: RoutingContext
  ): AgentProtocol.RoutingDecision {
    this.recordOutcome(failedSpecialistId, false);
    const excluded = new Set(context.excludedSpecialistIds || []);
    excluded.add(failedSpecialistId);
    const decision = this.route(subtask, { ...context, excludedSpecialistIds: excluded });
    return {
      ...decision,
      fallbackUsed: true,
      rationale: `Reassigned after '${failedSpecialistId}' failed -> ${decision.rationale}`,
    };
  }
}
