'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AgentProtocol } from '@ag/protocol';
import { RefreshCw, Shield, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { AgentManager } from '@/services/ai/AgentManager';
import { useAgentStore } from '@/stores/useAgentStore';

const CATEGORY_META: Array<{
  id: AgentProtocol.ToolPermissionCategory;
  label: string;
  note: string;
  allowWorkspaceGrant: boolean;
}> = [
  {
    id: 'file_read',
    label: 'Workspace File Reads',
    note: 'read_file, search, definitions, repo map',
    allowWorkspaceGrant: true,
  },
  {
    id: 'file_write',
    label: 'Workspace File Writes',
    note: 'write_file inside workspace root',
    allowWorkspaceGrant: true,
  },
  {
    id: 'file_delete',
    label: 'File Deletion / Destructive',
    note: 'rm/del/git reset --hard (never auto-allowed)',
    allowWorkspaceGrant: false,
  },
  {
    id: 'terminal_execute',
    label: 'Local Host Commands',
    note: 'Unsandboxed local shell execution',
    allowWorkspaceGrant: true,
  },
  {
    id: 'network_access',
    label: 'Network Commands',
    note: 'curl, wget, ssh, git push/fetch',
    allowWorkspaceGrant: true,
  },
  {
    id: 'browser_action',
    label: 'Browser Actions',
    note: 'Remote browser specialist tasks',
    allowWorkspaceGrant: true,
  },
  {
    id: 'mcp_delegation',
    label: 'MCP / Specialist Delegation',
    note: 'Approved AgentRouter specialists',
    allowWorkspaceGrant: true,
  },
];

export function ExecutionTrustAuditView({
  workspaceId,
  agentId,
}: {
  workspaceId: string | null | undefined;
  agentId?: string;
}) {
  const agentManager = useMemo(() => new AgentManager(), []);
  const workspacePolicy = useAgentStore((s) => s.workspacePolicy);
  const setWorkspacePolicy = useAgentStore((s) => s.setWorkspacePolicy);

  const [auditEntries, setAuditEntries] = useState<AgentProtocol.ExecutionAuditEntry[]>([]);
  const [decisionFilter, setDecisionFilter] = useState<string>('all');
  const [outcomeFilter, setOutcomeFilter] = useState<string>('all');
  const [toolFilter, setToolFilter] = useState<string>('');
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const isRealWorkspace = Boolean(workspaceId && workspaceId !== 'default');

  const refreshPolicy = useCallback(async () => {
    if (!isRealWorkspace || !workspaceId || !agentManager.isAvailable()) return;
    try {
      const policy = await agentManager.getWorkspacePolicy(workspaceId, agentId);
      setWorkspacePolicy(policy);
    } catch {
      // ignore
    }
  }, [agentId, agentManager, isRealWorkspace, setWorkspacePolicy, workspaceId]);

  const refreshAudit = useCallback(async () => {
    if (!agentManager.isAvailable()) return;
    setLoadingAudit(true);
    try {
      const entries = await agentManager.listExecutionAudit({
        workspaceId: isRealWorkspace && workspaceId ? workspaceId : undefined,
        decision:
          decisionFilter !== 'all'
            ? (decisionFilter as AgentProtocol.ExecutionAuditEntry['decision'])
            : undefined,
        outcome:
          outcomeFilter !== 'all'
            ? (outcomeFilter as AgentProtocol.ExecutionAuditEntry['outcome'])
            : undefined,
        toolName: toolFilter.trim() || undefined,
        limit: 50,
      });
      setAuditEntries(entries || []);
    } catch {
      // ignore
    } finally {
      setLoadingAudit(false);
    }
  }, [agentManager, decisionFilter, isRealWorkspace, outcomeFilter, toolFilter, workspaceId]);

  useEffect(() => {
    void refreshPolicy();
  }, [refreshPolicy]);

  useEffect(() => {
    void refreshAudit();
  }, [refreshAudit]);

  const handleTrustChange = async (trustState: AgentProtocol.WorkspaceTrustState) => {
    if (!isRealWorkspace || !workspaceId) return;
    setBusyAction(true);
    setErrorText(null);
    try {
      const updated = await agentManager.setWorkspaceTrust(workspaceId, trustState);
      setWorkspacePolicy(updated);
    } catch (err: any) {
      setErrorText(err?.message || 'Failed to update workspace trust.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleIsolationChange = async (isolationMode: AgentProtocol.WorkspaceIsolationMode) => {
    if (!isRealWorkspace || !workspaceId) return;
    setBusyAction(true);
    setErrorText(null);
    try {
      const updated = await agentManager.setWorkspaceIsolationMode(workspaceId, isolationMode);
      setWorkspacePolicy(updated);
    } catch (err: any) {
      setErrorText(err?.message || 'Failed to update execution isolation mode.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRuleChange = async (
    category: AgentProtocol.ToolPermissionCategory,
    rule: AgentProtocol.ToolPermissionRule
  ) => {
    if (!isRealWorkspace || !workspaceId) return;
    setBusyAction(true);
    setErrorText(null);
    try {
      const updated = await agentManager.setToolPermission({
        workspaceId,
        category,
        rule,
        sessionId: agentId,
      });
      setWorkspacePolicy(updated);
    } catch (err: any) {
      setErrorText(err?.message || 'Failed to update tool permission.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRevokeAll = async (revokeTrust: boolean) => {
    if (!isRealWorkspace || !workspaceId) return;
    setBusyAction(true);
    setErrorText(null);
    try {
      const updated = await agentManager.revokeWorkspacePermissions({
        workspaceId,
        revokeTrust,
        sessionId: agentId,
      });
      setWorkspacePolicy(updated);
    } catch (err: any) {
      setErrorText(err?.message || 'Failed to revoke workspace permissions.');
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="execution-trust-audit-view">
      {/* Workspace Trust & Tool Permission Matrix */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h5 className="font-semibold text-foreground text-[11px] flex items-center gap-1.5">
            <Shield className="w-3.5 h-3.5 text-primary" />
            <span>Workspace Trust & Permissions</span>
          </h5>
          {isRealWorkspace && workspacePolicy && (
            <span
              className={cn(
                'px-1.5 py-0.5 rounded-full text-[9px] font-semibold uppercase border',
                workspacePolicy.trustState === 'trusted'
                  ? 'border-emerald-700/60 bg-emerald-950/40 text-emerald-300'
                  : workspacePolicy.trustState === 'restricted'
                    ? 'border-red-700/60 bg-red-950/40 text-red-300'
                    : 'border-amber-700/60 bg-amber-950/40 text-amber-300'
              )}
            >
              {workspacePolicy.trustState}
            </span>
          )}
        </div>

        {!isRealWorkspace || !workspacePolicy ? (
          <p className="text-[11px] text-muted-foreground italic">
            Open a workspace folder to configure execution trust and per-tool permissions.
          </p>
        ) : (
          <div className="p-2.5 rounded-lg bg-muted/20 border border-border/60 space-y-2.5">
            <div className="text-[10px] text-muted-foreground font-mono truncate" title={workspacePolicy.workspacePath}>
              ID: {workspacePolicy.canonicalWorkspaceId}
            </div>

            <div className="flex flex-wrap gap-1">
              {(
                [
                  { id: 'untrusted', label: 'Untrusted', icon: ShieldAlert },
                  { id: 'trusted', label: 'Trusted', icon: ShieldCheck },
                  { id: 'restricted', label: 'Restricted', icon: ShieldOff },
                ] as const
              ).map(({ id, label, icon: Icon }) => {
                const active = workspacePolicy.trustState === id;
                return (
                  <button
                    key={id}
                    type="button"
                    disabled={busyAction || !workspacePolicy.pathValid}
                    onClick={() => void handleTrustChange(id)}
                    className={cn(
                      'px-2 py-1 rounded text-[10px] font-medium border flex items-center gap-1 transition-colors',
                      active
                        ? 'bg-primary/20 text-primary border-primary/40'
                        : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-zinc-200'
                    )}
                  >
                    <Icon className="w-3 h-3" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>

            <div className="space-y-1">
              <div className="text-[10px] font-medium text-zinc-400">
                Command Execution Isolation
              </div>
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  disabled={busyAction || !workspacePolicy.pathValid}
                  onClick={() => void handleIsolationChange('local_host_unsandboxed')}
                  className={cn(
                    'px-2 py-1 rounded text-[10px] font-medium border transition-colors',
                    (workspacePolicy.isolationMode || 'local_host_unsandboxed') ===
                      'local_host_unsandboxed'
                      ? 'bg-amber-950/60 text-amber-200 border-amber-700/60'
                      : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-zinc-200'
                  )}
                >
                  Local Host (Unsandboxed)
                </button>
                <button
                  type="button"
                  disabled={busyAction || !workspacePolicy.pathValid}
                  onClick={() => void handleIsolationChange('docker_isolated')}
                  className={cn(
                    'px-2 py-1 rounded text-[10px] font-medium border transition-colors',
                    workspacePolicy.isolationMode === 'docker_isolated'
                      ? 'bg-emerald-950/60 text-emerald-200 border-emerald-700/60'
                      : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-zinc-200'
                  )}
                >
                  Docker Container (Isolated)
                </button>
              </div>
            </div>

            {errorText && (
              <div className="text-[10px] text-red-300 bg-red-950/40 border border-red-800/60 rounded px-2 py-1">
                {errorText}
              </div>
            )}

            <div className="space-y-1.5">
              {CATEGORY_META.map((cat) => {
                const currentRule = workspacePolicy.permissions[cat.id] || 'ask';
                const hasSessionGrant = Boolean(workspacePolicy.sessionGrants?.[cat.id]);
                const canAllowWorkspace =
                  cat.allowWorkspaceGrant && workspacePolicy.trustState === 'trusted';
                return (
                  <div
                    key={cat.id}
                    className="flex flex-wrap items-center justify-between gap-1.5 p-1.5 rounded bg-zinc-950/60 border border-zinc-800/70"
                  >
                    <div className="min-w-[120px] flex-1">
                      <div className="text-[11px] text-zinc-200 font-medium flex items-center gap-1 flex-wrap">
                        <span>{cat.label}</span>
                        {hasSessionGrant && (
                          <span className="px-1 py-0.2 rounded bg-cyan-950 text-cyan-300 border border-cyan-800/60 text-[9px]">
                            Session Allow
                          </span>
                        )}
                      </div>
                      <div className="text-[9px] text-zinc-500">{cat.note}</div>
                    </div>
                    <select
                      aria-label={`Permission for ${cat.label}`}
                      disabled={busyAction || !workspacePolicy.pathValid}
                      value={currentRule}
                      onChange={(e) =>
                        void handleRuleChange(
                          cat.id,
                          e.target.value as AgentProtocol.ToolPermissionRule
                        )
                      }
                      className="bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-[10px] text-zinc-200 focus:outline-none"
                    >
                      <option value="ask">Ask every time</option>
                      {canAllowWorkspace && (
                        <option value="allow_workspace">Allow for workspace</option>
                      )}
                      <option value="deny">Deny</option>
                    </select>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap gap-1.5 pt-1">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handleRevokeAll(false)}
                className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[10px] transition-colors"
              >
                Reset Permissions
              </button>
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handleRevokeAll(true)}
                className="px-2 py-1 rounded bg-red-950/50 hover:bg-red-900/60 border border-red-800/60 text-red-200 text-[10px] transition-colors"
              >
                Revoke Trust & Grants
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Persistent Execution Audit Trail (Read-Only) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h5 className="font-semibold text-foreground text-[11px]">Execution Audit Trail</h5>
          <button
            type="button"
            onClick={() => void refreshAudit()}
            disabled={loadingAudit}
            title="Refresh execution audit log"
            className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200"
          >
            <RefreshCw className={cn('w-3 h-3', loadingAudit && 'animate-spin')} />
          </button>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <select
            aria-label="Filter audit by decision"
            value={decisionFilter}
            onChange={(e) => setDecisionFilter(e.target.value)}
            className="bg-zinc-900 border border-zinc-800 rounded px-1.5 py-1 text-[10px] text-zinc-200"
          >
            <option value="all">All Decisions</option>
            <option value="allow">Allowed</option>
            <option value="ask">Asked</option>
            <option value="deny">Denied</option>
          </select>

          <select
            aria-label="Filter audit by outcome"
            value={outcomeFilter}
            onChange={(e) => setOutcomeFilter(e.target.value)}
            className="bg-zinc-900 border border-zinc-800 rounded px-1.5 py-1 text-[10px] text-zinc-200"
          >
            <option value="all">All Outcomes</option>
            <option value="executed">Executed</option>
            <option value="denied">User Denied</option>
            <option value="blocked_policy">Blocked (Policy)</option>
            <option value="failed">Failed</option>
            <option value="cancelled">Cancelled</option>
          </select>

          <input
            type="text"
            value={toolFilter}
            onChange={(e) => setToolFilter(e.target.value)}
            placeholder="Tool name..."
            className="flex-1 min-w-[90px] bg-zinc-900 border border-zinc-800 rounded px-1.5 py-1 text-[10px] text-zinc-200 placeholder:text-zinc-500"
          />
        </div>

        {auditEntries.length === 0 ? (
          <p className="text-[11px] text-muted-foreground italic">
            No execution audit records match the current filter.
          </p>
        ) : (
          <div className="space-y-1.5 max-h-72 overflow-y-auto" data-testid="execution-audit-list">
            {auditEntries.map((entry) => {
              const badgeTone =
                entry.outcome === 'executed'
                  ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60'
                  : entry.outcome === 'denied' || entry.outcome === 'blocked_policy'
                    ? 'bg-red-950/60 text-red-300 border-red-800/60'
                    : 'bg-amber-950/60 text-amber-300 border-amber-800/60';
              return (
                <div
                  key={entry.auditId}
                  className="p-2 rounded-lg bg-zinc-950/70 border border-zinc-800/80 text-[10px] space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="font-mono font-semibold text-zinc-200">{entry.toolName}</span>
                    <span className={cn('px-1.5 py-0.2 rounded border uppercase text-[9px]', badgeTone)}>
                      {entry.outcome.replace(/_/g, ' ')}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[9px] text-zinc-400">
                    <span>{new Date(entry.timestamp).toLocaleTimeString()}</span>
                    <span>·</span>
                    <span className="uppercase">{entry.category}</span>
                    <span>·</span>
                    <span>{entry.approvalSource}</span>
                    {entry.executionBackend && (
                      <>
                        <span>·</span>
                        <span
                          className={cn(
                            'uppercase font-mono',
                            entry.executionBackend === 'docker'
                              ? 'text-emerald-300'
                              : 'text-amber-300'
                          )}
                        >
                          {entry.executionBackend === 'docker'
                            ? 'docker isolated'
                            : 'local unsandboxed'}
                        </span>
                      </>
                    )}
                    {entry.approvalScope && (
                      <>
                        <span>·</span>
                        <span className="text-zinc-300">{entry.approvalScope}</span>
                      </>
                    )}
                  </div>
                  {entry.resourceSummary && (
                    <div className="font-mono text-[10px] text-zinc-300 break-all bg-zinc-900/70 px-1.5 py-1 rounded">
                      {entry.resourceSummary}
                    </div>
                  )}
                  {(entry.reason || entry.error) && (
                    <div className="text-[9px] text-zinc-400 break-words">
                      {entry.error ? `Error: ${entry.error}` : entry.reason}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
