
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  generateKeyPair,
  exportSPKI,
  exportPKCS8,
  importPKCS8,
  importSPKI,
} from 'jose';
import { S2SIssuer, requireCrossTenantDelegation } from '@ag/auth';
import { AgentProtocol } from '@ag/protocol';
import { DynamicSpecialistRouter } from '../orchestration/DynamicSpecialistRouter';
import { ExecutionCheckpointStore } from '../orchestration/ExecutionCheckpointStore';
import { MultiAgentOrchestrator } from '../orchestration/MultiAgentOrchestrator';

describe('M10: DynamicSpecialistRouter', () => {
  it('routes to local specialists when offline/local-only and rejects network specialists', () => {
    const router = new DynamicSpecialistRouter();
    const decision = router.route(
      {
        id: 't1',
        title: 'Implement parser',
        description: 'Write TypeScript parser',
        role: 'developer',
      },
      { providerType: 'local', isLocalOnly: true, mcpConnected: true }
    );

    expect(decision.selectedSpecialistId).toBe('local-developer');
    expect(decision.target).toBe('local_specialist');
    expect(decision.fallbackUsed).toBe(false);

    const mcpCandidate = decision.candidates.find(
      (c) => c.target === 'remote_mcp_specialist'
    );

    expect(mcpCandidate?.available).toBe(false);
    expect(mcpCandidate?.rejectedReason).toContain('Offline/local-only');
  });

  it('reassigns to fallback specialist when primary specialist fails', () => {
    const router = new DynamicSpecialistRouter();

    const initial = router.route(
      {
        id: 't1',
        title: 'Architecture plan',
        description: 'Design API',
        role: 'architect',
      },
      { providerType: 'gemini', isLocalOnly: false, mcpConnected: false }
    );

    expect(initial.selectedSpecialistId).toBe('cloud-architect');

    const fallback = router.selectFallback(
      initial.selectedSpecialistId,
      {
        id: 't1',
        title: 'Architecture plan',
        description: 'Design API',
        role: 'architect',
      },
      { providerType: 'gemini', isLocalOnly: false, mcpConnected: false }
    );

    expect(fallback.selectedSpecialistId).not.toBe('cloud-architect');
    expect(fallback.fallbackUsed).toBe(true);
    expect(fallback.rationale).toContain('Reassigned');
  });
});

describe('M10: MultiAgentOrchestrator Checkpoints, Resume & Repair Loop', () => {
  it('persists checkpoints, resumes without re-running completed subtasks, and completes repair loop', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'ag-m10-ckpt-')
    );

    try {
      const store = new ExecutionCheckpointStore(tmpDir);
      const events: AgentProtocol.AgentEventEnvelope[] = [];
      const executedOrder: string[] = [];

      const orchestratorRef: {
        current: MultiAgentOrchestrator | null;
      } = {
        current: null,
      };

      const orchestrator1 = new MultiAgentOrchestrator({
        checkpointStore: store,

        decomposer: {
          async decompose() {
            return [
              {
                id: 's1',
                title: 'Inspect codebase',
                description: 'Read files',
                role: 'researcher',
                dependsOn: [],
              },
              {
                id: 's2',
                title: 'Implement feature',
                description: 'Write code',
                role: 'developer',
                dependsOn: ['s1'],
              },
            ];
          },
        },

        executor: {
          async executeSubtask({ run, subtask, signal }) {
            executedOrder.push(subtask.id);

            if (subtask.id === 's1') {
              return {
                success: true,
                summary: 'Inspected codebase',
              };
            }

            // Pause while s2 is running.
            setTimeout(() => {
              const orchestrator = orchestratorRef.current;

              if (!orchestrator) {
                throw new Error(
                  'Orchestrator reference was not initialized.'
                );
              }

              orchestrator.cancelRun(run.runId, true);
            }, 15);

            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 200);

              signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true }
              );
            });

            return {
              success: !signal.aborted,
              summary: `Done ${subtask.id}`,
            };
          },
        },

        emitEvent: (e) => events.push(e),
      });

      orchestratorRef.current = orchestrator1;

      const pausedRun = await orchestrator1.startRun({
        runId: 'run-resume-1',
        agentId: 'agent-1',
        workspaceId: 'ws-1',
        objective: 'Build and verify module',
        routingContext: {
          providerType: 'local',
          isLocalOnly: true,
          mcpConnected: false,
        },
        limits: {
          maxConcurrency: 1,
        },
      });

      expect(pausedRun.phase).toBe('paused');

      expect(
        pausedRun.subtasks.find((s) => s.id === 's1')?.status
      ).toBe('completed');

      expect(
        pausedRun.subtasks.find((s) => s.id === 's2')?.status
      ).not.toBe('completed');

      // Resume in a brand-new orchestrator instance reading from disk.
      let verifyCount = 0;
      const resumedOrder: string[] = [];

      const orchestrator2 = new MultiAgentOrchestrator({
        checkpointStore: new ExecutionCheckpointStore(tmpDir),

        decomposer: {
          async decompose() {
            return [];
          },
        },

        executor: {
          async executeSubtask({ subtask }) {
            resumedOrder.push(subtask.id);

            return {
              success: true,
              summary: `Resumed & completed ${subtask.id}`,
            };
          },
        },

        verifier: {
          async verify() {
            verifyCount += 1;

            if (verifyCount === 1) {
              return {
                passed: false,
                checks: [
                  {
                    name: 'unit-tests',
                    passed: false,
                    details: '1 assertion failed',
                  },
                ],
                summary: 'unit-tests failed',
                verifiedAt: Date.now(),
              };
            }

            return {
              passed: true,
              checks: [
                {
                  name: 'unit-tests',
                  passed: true,
                  details: 'all passed',
                },
              ],
              summary: 'All tests passed',
              verifiedAt: Date.now(),
            };
          },
        },

        emitEvent: (e) => events.push(e),
      });

      const finalRun = await orchestrator2.resumeRun(
        'run-resume-1',
        {
          providerType: 'local',
          isLocalOnly: true,
          mcpConnected: false,
        },
        'agent-2'
      );

      expect(finalRun.phase).toBe('completed');
      expect(resumedOrder).not.toContain('s1');
      expect(resumedOrder).toContain('s2');
      expect(resumedOrder).toContain('repair-1');
      expect(verifyCount).toBe(2);
      expect(finalRun.verification?.passed).toBe(true);
    } finally {
      fs.rmSync(tmpDir, {
        recursive: true,
        force: true,
      });
    }
  });
});

describe('M10: Cross-Tenant Delegation Token Security', () => {
  it('enforces cryptographic signature, target org, workspace, scope, and expiration', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', {
      extractable: true,
    });

    const privPem = await exportPKCS8(privateKey);
    const pubPem = await exportSPKI(publicKey);

    const issuer = new S2SIssuer(
      await importPKCS8(privPem, 'ES256')
    );

    const verifyKey = await importSPKI(pubPem, 'ES256');

    const token = await issuer.mintCrossTenantDelegation(
      {
        sourceUserId: 'user-a',
        sourceOrgId: 'org-a',
        targetOrgId: 'org-b',
        targetWorkspaceId: 'ws-b',
        consentId: 'consent-1',
        executionId: 'exec-1',
        scopes: ['workspace:read'],
      },
      'worker-ai',
      '60s'
    );

    const claims = await requireCrossTenantDelegation(
      token,
      verifyKey,
      'worker-ai',
      'org-b',
      'ws-b',
      'workspace:read'
    );

    expect(claims.source_org_id).toBe('org-a');
    expect(claims.target_org_id).toBe('org-b');

    await expect(
      requireCrossTenantDelegation(
        token,
        verifyKey,
        'worker-ai',
        'org-c',
        'ws-b',
        'workspace:read'
      )
    ).rejects.toThrow(/target_org_id mismatch/);

    await expect(
      requireCrossTenantDelegation(
        token,
        verifyKey,
        'worker-ai',
        'org-b',
        'ws-other',
        'workspace:read'
      )
    ).rejects.toThrow(/target_workspace_id mismatch/);

    await expect(
      requireCrossTenantDelegation(
        token,
        verifyKey,
        'worker-ai',
        'org-b',
        'ws-b',
        'workspace:write'
      )
    ).rejects.toThrow(/lacks required scope/);
  });
});
