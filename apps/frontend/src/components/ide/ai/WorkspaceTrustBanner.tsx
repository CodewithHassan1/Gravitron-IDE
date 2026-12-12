'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AgentProtocol } from '@ag/protocol';
import { Lock, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { AgentManager } from '@/services/ai/AgentManager';
import { useAgentStore } from '@/stores/useAgentStore';

export function WorkspaceTrustBanner({
  workspaceId,
  agentId,
  compact = false,
}: {
  workspaceId: string | null | undefined;
  agentId?: string;
  compact?: boolean;
}) {
  const agentManager = useMemo(() => new AgentManager(), []);
  const workspacePolicy = useAgentStore((s) => s.workspacePolicy);
  const setWorkspacePolicy = useAgentStore((s) => s.setWorkspacePolicy);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const isRealWorkspace = Boolean(workspaceId && workspaceId !== 'default');

  const refreshPolicy = useCallback(async () => {
    if (!isRealWorkspace || !workspaceId || !agentManager.isAvailable()) {
      setWorkspacePolicy(null);
      return;
    }
    try {
      const policy = await agentManager.getWorkspacePolicy(workspaceId, agentId);
      setWorkspacePolicy(policy);
    } catch {
      // Ignore transient IPC unavailability
    }
  }, [agentId, agentManager, isRealWorkspace, setWorkspacePolicy, workspaceId]);

  useEffect(() => {
    void refreshPolicy();
  }, [refreshPolicy]);

  useEffect(() => {
    const onTrustUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string }>).detail;
      if (detail?.workspaceId === workspaceId) void refreshPolicy();
    };
    window.addEventListener('gravitron:workspace-trust-updated', onTrustUpdated);
    return () => window.removeEventListener('gravitron:workspace-trust-updated', onTrustUpdated);
  }, [workspaceId, refreshPolicy]);

  if (!isRealWorkspace || !workspaceId || !workspacePolicy) {
    return null;
  }

  const handleSetTrust = async (trustState: AgentProtocol.WorkspaceTrustState) => {
    if (!agentManager.isAvailable()) return;
    setBusy(true);
    setErrorText(null);
    try {
      const updated = await agentManager.setWorkspaceTrust(workspaceId, trustState);
      setWorkspacePolicy(updated);
      window.dispatchEvent(new CustomEvent('gravitron:workspace-trust-updated', { detail: { workspaceId, trustState } }));
    } catch (err: any) {
      setErrorText(err?.message || 'Failed to update workspace trust.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async () => {
    if (!agentManager.isAvailable()) return;
    setBusy(true);
    setErrorText(null);
    try {
      const updated = await agentManager.revokeWorkspacePermissions({
        workspaceId,
        revokeTrust: true,
        sessionId: agentId,
      });
      setWorkspacePolicy(updated);
      window.dispatchEvent(new CustomEvent('gravitron:workspace-trust-updated', { detail: { workspaceId, trustState: updated.trustState } }));
    } catch (err: any) {
      setErrorText(err?.message || 'Failed to revoke workspace trust.');
    } finally {
      setBusy(false);
    }
  };

  const trust = workspacePolicy.trustState;

  if (trust === 'trusted') {
    return (
      <div
        data-testid="workspace-trust-banner"
        className={cn(
          'rounded-lg border border-emerald-800/50 bg-emerald-950/20 px-2.5 py-1.5 text-[11px] flex flex-wrap items-center justify-between gap-1.5',
          compact ? 'my-1' : 'mb-2'
        )}
      >
        <div className="flex items-center space-x-1.5 min-w-0">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="text-emerald-300 font-medium">Trusted Workspace</span>
          <span className="text-[10px] text-zinc-400 truncate">
            (Local commands are unsandboxed)
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSetTrust('restricted')}
            className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-[10px] transition-colors"
            title="Switch workspace to read-only Restricted mode"
          >
            Restrict
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleRevoke()}
            className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-red-950/70 hover:text-red-300 text-zinc-300 text-[10px] transition-colors"
            title="Revoke workspace trust and clear all persistent grants"
          >
            Revoke Trust
          </button>
        </div>
      </div>
    );
  }

  const isRestricted = trust === 'restricted';

  return (
    <div
      data-testid="workspace-trust-banner"
      className={cn(
        'rounded-xl border p-2.5 text-[11px] space-y-2',
        isRestricted
          ? 'border-red-800/60 bg-red-950/25 text-red-200'
          : 'border-amber-800/60 bg-amber-950/25 text-amber-200',
        compact ? 'my-1' : 'mb-2'
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start space-x-1.5 min-w-0">
          {isRestricted ? (
            <ShieldOff className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
          ) : (
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
          )}
          <div className="min-w-0">
            <div className="font-semibold flex items-center gap-1.5 flex-wrap">
              <span>{isRestricted ? 'Restricted Workspace' : 'Untrusted Workspace'}</span>
              <span className="px-1.5 py-0.2 rounded-full border border-current/30 text-[9px] uppercase font-mono">
                {trust}
              </span>
            </div>
            <p className="text-[10px] text-zinc-300 mt-0.5 leading-relaxed">
              {isRestricted
                ? 'Read-only inspection only. All file writes, deletions, local host commands, network, and specialist delegations are blocked.'
                : 'File reads are allowed. File writes and unsandboxed local host commands require one-time confirmation; destructive operations are blocked until trusted.'}
            </p>
            {workspacePolicy.warning && (
              <p className="text-[10px] text-amber-300 mt-1 flex items-center gap-1">
                <Lock className="w-3 h-3 shrink-0" />
                <span>{workspacePolicy.warning}</span>
              </p>
            )}
          </div>
        </div>
      </div>

      {errorText && (
        <div className="text-[10px] text-red-300 bg-red-950/40 border border-red-800/60 rounded px-2 py-1">
          {errorText}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={busy || !workspacePolicy.pathValid}
          onClick={() => void handleSetTrust('trusted')}
          className="px-2 py-1 rounded-md bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 text-white text-[10px] font-medium transition-colors"
        >
          Trust Workspace
        </button>
        {!isRestricted ? (
          <button
            type="button"
            disabled={busy || !workspacePolicy.pathValid}
            onClick={() => void handleSetTrust('restricted')}
            className="px-2 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-200 text-[10px] font-medium transition-colors"
          >
            Restrict (Read-Only)
          </button>
        ) : (
          <button
            type="button"
            disabled={busy || !workspacePolicy.pathValid}
            onClick={() => void handleSetTrust('untrusted')}
            className="px-2 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-200 text-[10px] font-medium transition-colors"
          >
            Set Untrusted
          </button>
        )}
      </div>
    </div>
  );
}
