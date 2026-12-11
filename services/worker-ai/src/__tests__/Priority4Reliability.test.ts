import { describe, expect, it, vi } from 'vitest';
import { AgentProtocol } from '@ag/protocol';
import { AIProvider, AIStreamEvent, AIStreamEventType } from '@ag/ai-providers';
import { AgentSession } from '../AgentSession';
import { ToolRegistry } from '../tools/ToolRegistry';
import {
  classifyProviderError,
  computeBackoffDelayMs,
  parseRetryAfterMs,
} from '../ProviderRecovery';

const VALID_DELEGATION = {
  executionId: 'exec-p4-1',
  userId: 'user-1',
  orgId: 'org-1',
  scope: 'agent:execute' as const,
  jti: 'jti-p4-1',
};

function makeMockBridge(overrides?: Partial<AgentProtocol.IAgentCapabilityBridge>): AgentProtocol.IAgentCapabilityBridge {
  return {
    readFile: vi.fn().mockResolvedValue(''),
    writeFile: vi.fn().mockResolvedValue(undefined),
    executeCommand: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    searchWorkspace: vi.fn().mockResolvedValue({ workspaceId: 'ws', snapshotSequence: 1, results: [] }),
    findDefinition: vi.fn().mockResolvedValue({ workspaceId: 'ws', snapshotSequence: 1, results: [] }),
    findReferences: vi.fn().mockResolvedValue({ workspaceId: 'ws', snapshotSequence: 1, results: [] }),
    getRepositoryMap: vi.fn().mockResolvedValue({ workspaceId: 'ws', snapshotSequence: 1, results: [] }),
    semanticSearch: vi.fn().mockResolvedValue({ workspaceId: 'ws', snapshotSequence: 1, results: [] }),
    addEpisodicMemory: vi.fn().mockResolvedValue(undefined),
    getEpisodicMemory: vi.fn().mockResolvedValue([]),
    addLongTermMemory: vi.fn().mockResolvedValue(undefined),
    getLongTermMemory: vi.fn().mockResolvedValue([]),
    searchLongTermMemory: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

describe('Priority 4 — Provider Recovery, Dedupe, Iteration Limits & Completion Gate', () => {
  it('classifies retryable vs non-retryable provider errors and parses Retry-After', () => {
    const rateErr = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
      headers: { 'retry-after': '2' },
    });
    const cRate = classifyProviderError(rateErr);
    expect(cRate.category).toBe('rate_limit');
    expect(cRate.retryable).toBe(true);
    expect(cRate.retryAfterMs).toBe(2000);
    expect(parseRetryAfterMs(rateErr)).toBe(2000);

    const authErr = Object.assign(new Error('401 Unauthorized'), { status: 401 });
    expect(classifyProviderError(authErr).retryable).toBe(false);
    expect(classifyProviderError(authErr).category).toBe('auth');

    const badModel = Object.assign(new Error('Model not found'), { status: 404 });
    expect(classifyProviderError(badModel).retryable).toBe(false);
    expect(classifyProviderError(badModel).category).toBe('invalid_model');

    const netErr = new Error('fetch failed: ECONNRESET');
    expect(classifyProviderError(netErr).retryable).toBe(true);
    expect(classifyProviderError(netErr).category).toBe('network');

    expect(computeBackoffDelayMs(1, 100, 1000, undefined, () => 0.5)).toBe(100);
    expect(computeBackoffDelayMs(2, 100, 1000, undefined, () => 0.5)).toBe(200);
    expect(computeBackoffDelayMs(1, 100, 1000, 1500)).toBe(1500);
  });

  it('recovers from transient 503 failure within bounded retries and does not retry 401 auth errors', async () => {
    let calls = 0;
    const flakyProvider: AIProvider = {
      completeChat: vi.fn(),
      async *streamChat(): AsyncIterable<AIStreamEvent> {
        calls++;
        if (calls === 1) {
          throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
        }
        yield { type: AIStreamEventType.TextDelta, content: 'Recovered cleanly!' };
        yield { type: AIStreamEventType.Finish, finishReason: 'stop' };
      },
    };

    const events: AgentProtocol.AgentEventEnvelope[] = [];
    const session = new AgentSession(
      'agent-retry-1',
      'ws-1',
      VALID_DELEGATION,
      flakyProvider,
      (e) => events.push(e),
      new ToolRegistry(),
      makeMockBridge(),
      { maxProviderRetries: 2, retryBaseDelayMs: 10 }
    );

    await session.start('Say hello');
    expect(calls).toBe(2);
    expect(session.state).toBe(AgentProtocol.AgentState.Completed);
    expect(session.getSnapshot().stopReason).toBe('completed');

    // Non-retryable 401 must fail after 1 attempt without retrying
    let authCalls = 0;
    const authProvider: AIProvider = {
      completeChat: vi.fn(),
      async *streamChat(): AsyncIterable<AIStreamEvent> {
        authCalls++;
        throw Object.assign(new Error('401 Unauthorized'), { status: 401 });
      },
    };
    const authSession = new AgentSession(
      'agent-auth-1',
      'ws-1',
      VALID_DELEGATION,
      authProvider,
      () => {},
      new ToolRegistry(),
      makeMockBridge(),
      { maxProviderRetries: 3, retryBaseDelayMs: 10 }
    );
    await authSession.start('Say hello');
    expect(authCalls).toBe(1);
    expect(authSession.state).toBe(AgentProtocol.AgentState.Failed);
    expect(authSession.getSnapshot().resumable).toBe(false);
  });

  it('stops cleanly when cancelled during retry backoff', async () => {
    let calls = 0;
    const always503: AIProvider = {
      completeChat: vi.fn(),
      async *streamChat(): AsyncIterable<AIStreamEvent> {
        calls++;
        throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
      },
    };

    const session = new AgentSession(
      'agent-cancel-backoff',
      'ws-1',
      VALID_DELEGATION,
      always503,
      (e) => {
        const p = e.payload as any;
        if (p?.retrying?.attempt === 1) {
          session.cancel();
        }
      },
      new ToolRegistry(),
      makeMockBridge(),
      { maxProviderRetries: 3, retryBaseDelayMs: 5000 }
    );

    await session.start('Test cancel during backoff');
    expect(calls).toBe(1);
    expect(session.state).toBe(AgentProtocol.AgentState.Cancelled);
    expect(session.getSnapshot().resumable).toBe(true);
  });

  it('prevents duplicate execution of already-completed toolCallIds and handles structured tool failures', async () => {
    const execSpy = vi.fn().mockResolvedValue({ content: 'ok', truncated: false, originalSize: 2 });
    const registry = new ToolRegistry();
    registry.register({
      definition: {
        name: 'custom_write',
        description: 'test write',
        inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
        riskLevel: 'read',
      },
      execute: execSpy,
    });

    let turn = 0;
    const provider: AIProvider = {
      completeChat: vi.fn(),
      async *streamChat(): AsyncIterable<AIStreamEvent> {
        turn++;
        if (turn === 1) {
          // Attempt to call already-completed tc-already-done AND a fresh tc-new
          yield {
            type: AIStreamEventType.ToolCallComplete,
            toolCall: { id: 'tc-already-done', name: 'custom_write', arguments: { file: 'a.txt' } },
          };
          yield {
            type: AIStreamEventType.ToolCallComplete,
            toolCall: { id: 'tc-new', name: 'custom_write', arguments: { file: 'b.txt' } },
          };
        } else {
          yield { type: AIStreamEventType.TextDelta, content: 'All done.' };
        }
        yield { type: AIStreamEventType.Finish, finishReason: 'stop' };
      },
    };

    const session = new AgentSession(
      'agent-dedupe',
      'ws-1',
      VALID_DELEGATION,
      provider,
      () => {},
      registry,
      makeMockBridge(),
      {
        completedToolCalls: [
          {
            toolCallId: 'tc-already-done',
            toolName: 'custom_write',
            resourceSummary: 'a.txt',
            outcome: 'executed',
            timestamp: 1000,
          },
        ],
      }
    );

    await session.start('Run write');
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledWith({ file: 'b.txt' }, expect.anything(), expect.anything());
    expect(session.state).toBe(AgentProtocol.AgentState.Completed);
  });

  it('enforces completion verification gate (never falsely completes unfinished plan steps) and supports recoverable iteration limits', async () => {
    // 1. Unfinished plan steps -> nudged once, still unfinished -> partial_completed (NOT Completed)
    let turn = 0;
    const lazyProvider: AIProvider = {
      completeChat: vi.fn(),
      async *streamChat(): AsyncIterable<AIStreamEvent> {
        turn++;
        if (turn === 1) {
          yield {
            type: AIStreamEventType.ToolCallComplete,
            toolCall: {
              id: 'plan-1',
              name: 'update_plan',
              arguments: {
                steps: [
                  { id: 's1', description: 'Step 1', status: 'completed' },
                  { id: 's2', description: 'Step 2', status: 'pending' },
                ],
              },
            },
          };
        } else {
          yield { type: AIStreamEventType.TextDelta, content: 'Stopping early.' };
        }
        yield { type: AIStreamEventType.Finish, finishReason: 'stop' };
      },
    };

    const partialSession = new AgentSession(
      'agent-partial',
      'ws-1',
      VALID_DELEGATION,
      lazyProvider,
      () => {},
      new ToolRegistry(),
      makeMockBridge(),
      { maxIterations: 5 }
    );
    await partialSession.start('Finish both steps');
    expect(partialSession.state).toBe(AgentProtocol.AgentState.Failed);
    expect(partialSession.getSnapshot().stopReason).toBe('partial_completed');
    expect(partialSession.getSnapshot().resumable).toBe(true);

    // 2. Iteration limit reached -> stopReason='iteration_limit', resumable=true when under maxContinuations
    const loopingProvider: AIProvider = {
      completeChat: vi.fn(),
      async *streamChat(): AsyncIterable<AIStreamEvent> {
        yield {
          type: AIStreamEventType.ToolCallComplete,
          toolCall: {
            id: `plan-${Math.random()}`,
            name: 'update_plan',
            arguments: { steps: [{ id: 's1', description: 'Work', status: 'in_progress' }] },
          },
        };
        yield { type: AIStreamEventType.Finish, finishReason: 'tool_calls' };
      },
    };
    const iterSession = new AgentSession(
      'agent-iter-limit',
      'ws-1',
      VALID_DELEGATION,
      loopingProvider,
      () => {},
      new ToolRegistry(),
      makeMockBridge(),
      { maxIterations: 2, continuationCount: 0, maxContinuations: 3 }
    );
    await iterSession.start('Long task');
    expect(iterSession.state).toBe(AgentProtocol.AgentState.Failed);
    expect(iterSession.getSnapshot().stopReason).toBe('iteration_limit');
    expect(iterSession.getSnapshot().resumable).toBe(true);

    // At max continuations -> resumable=false (prevents infinite continuation loop)
    const maxContSession = new AgentSession(
      'agent-max-cont',
      'ws-1',
      VALID_DELEGATION,
      loopingProvider,
      () => {},
      new ToolRegistry(),
      makeMockBridge(),
      { maxIterations: 1, continuationCount: 3, maxContinuations: 3 }
    );
    await maxContSession.start('Long task final');
    expect(maxContSession.getSnapshot().stopReason).toBe('iteration_limit');
    expect(maxContSession.getSnapshot().resumable).toBe(false);
  });
});
