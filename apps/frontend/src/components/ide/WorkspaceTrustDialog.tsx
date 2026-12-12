'use client';

import React, { useEffect, useRef, useState } from 'react';
import { ShieldAlert, LockKeyhole, X } from 'lucide-react';
import { WorkspaceEvents } from '@/services/workspace/WorkspaceEvents';
import { WorkspaceEventType } from '@/services/workspace/types';
import { WorkspaceManager } from '@/services/workspace/WorkspaceManager';
import { AgentProtocol } from '@ag/protocol';
import { markWorkspaceTrustPending, resolveWorkspaceTrustPending } from './workspaceTrustGate';

type PendingWorkspace = { id: string; path: string; name: string };
const handledWorkspaceIds = new Set<string>();

export function WorkspaceTrustDialog() {
  const [workspace, setWorkspace] = useState<PendingWorkspace | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const trustButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let generation = 0;
    const inspect = async (workspaceId: string) => {
      const request = ++generation;
      if (!workspaceId || handledWorkspaceIds.has(workspaceId)) return;
      const api = (window as any).agApi?.agent;
      if (!api?.getWorkspacePolicy) return;
      try {
        const policy: AgentProtocol.WorkspaceTrustPolicyRecord = await api.getWorkspacePolicy(workspaceId);
        if (request !== generation || WorkspaceManager.getActiveWorkspaceId() !== workspaceId) return;
        if (policy?.trustState !== 'untrusted') {
          handledWorkspaceIds.add(workspaceId);
          resolveWorkspaceTrustPending(workspaceId);
          setWorkspace(null);
          return;
        }
        setWorkspace({ id: workspaceId, path: policy.workspacePath || workspaceId, name: workspaceId.split(/[\\/]/).filter(Boolean).pop() || workspaceId });
      } catch {
        // Fail closed visually when trust cannot be checked; never convert lookup failure into trust.
        if (request === generation) {
          setWorkspace({ id: workspaceId, path: workspaceId, name: workspaceId.split(/[\\/]/).filter(Boolean).pop() || workspaceId });
          setError('Workspace trust could not be verified. Choose Keep Untrusted or retry after checking the connection.');
        }
      }
    };
    const unsubscribe = WorkspaceEvents.on(WorkspaceEventType.WorkspaceOpened, (event) => {
      const id = event.payload?.workspaceId;
      if (id) { markWorkspaceTrustPending(id); void inspect(id); }
    });
    const unsubscribeClosed = WorkspaceEvents.on(WorkspaceEventType.WorkspaceClosed, (event) => {
      const id = event.payload?.workspaceId;
      if (id) { handledWorkspaceIds.delete(id); resolveWorkspaceTrustPending(id); }
    });
    const onTrustChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; trustState?: string }>).detail;
      if (!detail?.workspaceId) return;
      if (detail.trustState === 'untrusted') {
        handledWorkspaceIds.delete(detail.workspaceId);
        markWorkspaceTrustPending(detail.workspaceId);
      }
      if (WorkspaceManager.getActiveWorkspaceId() === detail.workspaceId) void inspect(detail.workspaceId);
    };
    window.addEventListener('gravitron:workspace-trust-updated', onTrustChanged);
    const activeId = WorkspaceManager.getActiveWorkspaceId();
    if (activeId) { markWorkspaceTrustPending(activeId); void inspect(activeId); }
    return () => { generation++; unsubscribe(); unsubscribeClosed(); window.removeEventListener('gravitron:workspace-trust-updated', onTrustChanged); };
  }, []);

  useEffect(() => {
    if (!workspace) return;
    trustButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        resolveWorkspaceTrustPending(workspace.id);
        handledWorkspaceIds.add(workspace.id);
        setWorkspace(null);
      } else if (event.key === 'Tab') {
        const focusable = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"] button:not(:disabled)'));
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workspace, busy]);

  const decide = async (trustState: AgentProtocol.WorkspaceTrustState | null) => {
    if (!workspace || busy) return;
    const target = workspace;
    setBusy(true);
    setError('');
    try {
      if (trustState) {
        const result = await (window as any).agApi.agent.setWorkspaceTrust(target.id, trustState);
        if (!result || result.canonicalWorkspaceId == null) throw new Error('The main process did not confirm this workspace decision.');
        window.dispatchEvent(new CustomEvent('gravitron:workspace-trust-updated', { detail: { workspaceId: target.id, trustState } }));
      }
      resolveWorkspaceTrustPending(target.id);
      handledWorkspaceIds.add(target.id);
      setWorkspace(null);
    } catch (err: any) {
      setError(err?.message || 'Could not save the workspace decision.');
    } finally {
      setBusy(false);
    }
  };

  if (!workspace) return null;
  return (
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/70 p-4 backdrop-blur-md" role="presentation">
      <section role="dialog" aria-modal="true" aria-labelledby="workspace-trust-title" aria-describedby="workspace-trust-description" className="w-full max-w-2xl rounded-2xl border border-cyan-500/25 bg-[#11151d] p-6 shadow-2xl shadow-black/60 sm:p-8">
        <div className="mb-5 flex items-start gap-4">
          <div className="rounded-xl border border-amber-400/25 bg-amber-400/10 p-3 text-amber-300"><ShieldAlert className="h-6 w-6" /></div>
          <div className="min-w-0 flex-1">
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-[0.16em] text-cyan-300">Workspace security</div>
            <h2 id="workspace-trust-title" className="text-xl font-semibold text-white sm:text-2xl">Do you trust this workspace?</h2>
            <p className="mt-2 break-all font-mono text-xs text-zinc-400">{workspace.path}</p>
          </div>
          <button type="button" aria-label="Keep workspace untrusted" disabled={busy} onClick={() => void decide(null)} className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-white focus:outline-none focus:ring-2 focus:ring-cyan-400"><X className="h-4 w-4" /></button>
        </div>
        <p id="workspace-trust-description" className="mb-5 text-sm leading-6 text-zinc-300">Only trust a folder whose contents and source you recognize. Trusting it enables the configured workspace permissions for agent tools. Destructive actions continue to require explicit approval.</p>
        <div className="mb-6 grid gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-zinc-700/80 bg-zinc-900/70 p-4">
            <div className="mb-2 text-sm font-medium text-zinc-100">Trust Workspace</div>
            <p className="text-xs leading-5 text-zinc-400">Uses the trusted-workspace policy. File changes and commands still follow their configured permission rules; deletions remain approval gated.</p>
          </div>
          <div className="rounded-xl border border-zinc-700/80 bg-zinc-900/70 p-4">
            <div className="mb-2 flex items-center gap-2 text-sm font-medium text-zinc-100"><LockKeyhole className="h-4 w-4 text-cyan-300" />Restricted / Read-Only</div>
            <p className="text-xs leading-5 text-zinc-400">Allows policy-permitted workspace inspection while blocking writes, deletions, and command execution.</p>
          </div>
        </div>
        {error && <p role="alert" className="mb-4 rounded-lg border border-red-900/70 bg-red-950/40 p-3 text-xs text-red-200">{error}</p>}
        <div className="flex flex-col-reverse justify-end gap-2 sm:flex-row">
          <button type="button" disabled={busy} onClick={() => void decide(null)} className="rounded-lg border border-zinc-700 px-4 py-2.5 text-sm text-zinc-300 hover:bg-zinc-800 focus:outline-none focus:ring-2 focus:ring-cyan-400">Keep Untrusted</button>
          <button type="button" disabled={busy} onClick={() => void decide('restricted')} className="rounded-lg border border-cyan-500/40 bg-cyan-950/40 px-4 py-2.5 text-sm font-medium text-cyan-100 hover:bg-cyan-900/60 focus:outline-none focus:ring-2 focus:ring-cyan-300">Open Restricted</button>
          <button ref={trustButtonRef} type="button" disabled={busy} onClick={() => void decide('trusted')} className="rounded-lg bg-cyan-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-300 focus:ring-offset-2 focus:ring-offset-[#11151d] disabled:opacity-60">{busy ? 'Saving…' : 'Trust Workspace'}</button>
        </div>
      </section>
    </div>
  );
}
