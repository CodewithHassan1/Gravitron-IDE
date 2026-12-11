'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { AgentProtocol } from '@ag/protocol';
import {
  Check,
  CheckCheck,
  ChevronRight,
  ExternalLink,
  FileCode,
  History,
  Loader2,
  RotateCcw,
  Terminal,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { AgentManager } from '@/services/ai/AgentManager';
import { useAgentStore } from '@/stores/useAgentStore';
import { useEditorLayoutStore } from '@/stores/ide/editorLayoutStore';
import { LanguageRegistry } from '@/lib/editor/LanguageRegistry';
import { WorkspaceManager } from '@/services/workspace/WorkspaceManager';
import { computeInlineLineDiff } from '@/lib/editor/diffAndMarkdownUtils';

export { computeInlineLineDiff };

function renderUnifiedDiffLines(unifiedDiff: string): React.ReactNode {
  if (!unifiedDiff) return null;
  const lines = unifiedDiff.split('\n');
  const nodes: React.ReactNode[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1];

    // Pair adjacent single removed + added lines for inline word/character highlighting
    if (
      line.startsWith('-') &&
      !line.startsWith('---') &&
      typeof next === 'string' &&
      next.startsWith('+') &&
      !next.startsWith('+++')
    ) {
      const { oldSegments, newSegments } = computeInlineLineDiff(line.slice(1), next.slice(1));
      nodes.push(
        <div key={i} className="px-2 leading-5 whitespace-pre-wrap break-all bg-red-950/50 text-red-300">
          <span>-</span>
          {oldSegments.map((seg, sIdx) => (
            <span
              key={sIdx}
              className={seg.changed ? 'bg-red-500/40 text-red-100 rounded-[2px]' : undefined}
            >
              {seg.text}
            </span>
          ))}
        </div>
      );
      nodes.push(
        <div key={i + 1} className="px-2 leading-5 whitespace-pre-wrap break-all bg-emerald-950/50 text-emerald-300">
          <span>+</span>
          {newSegments.map((seg, sIdx) => (
            <span
              key={sIdx}
              className={seg.changed ? 'bg-emerald-500/40 text-emerald-100 rounded-[2px]' : undefined}
            >
              {seg.text}
            </span>
          ))}
        </div>
      );
      i += 1;
      continue;
    }

    let cls = 'text-zinc-400';
    if (line.startsWith('+') && !line.startsWith('+++')) {
      cls = 'bg-emerald-950/50 text-emerald-300';
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      cls = 'bg-red-950/50 text-red-300';
    } else if (line.startsWith('@@')) {
      cls = 'text-cyan-400 bg-cyan-950/30';
    } else if (line.startsWith('---') || line.startsWith('+++')) {
      cls = 'text-zinc-500 font-semibold';
    }
    nodes.push(
      <div key={i} className={cn('px-2 leading-5 whitespace-pre-wrap break-all', cls)}>
        {line || ' '}
      </div>
    );
  }
  return nodes;
}

export function CheckpointDiffReviewCard({
  checkpoint,
  workspaceId,
  defaultExpanded = false,
  compact = false,
}: {
  checkpoint: AgentProtocol.AgentRunCheckpoint;
  workspaceId?: string;
  defaultExpanded?: boolean;
  compact?: boolean;
}) {
  const agentManager = useMemo(() => new AgentManager(), []);
  const upsertCheckpoint = useAgentStore((s) => s.upsertCheckpoint);
  const [expanded, setExpanded] = useState(defaultExpanded);

  useEffect(() => {
    if (defaultExpanded) {
      setExpanded(true);
    }
  }, [defaultExpanded]);
  const [openFileDiffs, setOpenFileDiffs] = useState<Record<string, boolean>>({});
  const [busyTarget, setBusyTarget] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const effectiveWorkspaceId =
    workspaceId && workspaceId !== 'default' ? workspaceId : checkpoint.workspaceId;
  const changes = checkpoint.changes || [];

  const totals = useMemo(() => {
    return changes.reduce(
      (acc, chg) => {
        if (chg.status !== 'reverted') {
          acc.added += chg.addedLines;
          acc.removed += chg.removedLines;
          acc.activeFiles += 1;
        }
        return acc;
      },
      { added: 0, removed: 0, activeFiles: 0 }
    );
  }, [changes]);

  if (changes.length === 0 && checkpoint.commandCount === 0 && !checkpoint.summary) {
    return null;
  }

  const syncWorkspaceAfterRevert = async () => {
    try {
      await WorkspaceManager.reloadWorkspace();
    } catch {
      // Ignore if workspace manager has no active FS watcher session
    }
  };

  const handleOpenInEditor = (relPath: string) => {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const title = normalized.split('/').pop() || normalized;
    const editorPath = normalized.startsWith('/') ? normalized : `/${normalized}`;
    useEditorLayoutStore.getState().openFile({
      path: editorPath,
      title,
      language: LanguageRegistry.getLanguageByExtension(title),
      dirty: false,
      pinned: false,
      isPreview: true,
    });
  };

  const handleRevert = async (filePath?: string) => {
    if (!agentManager.isAvailable()) return;
    setActionError(null);
    setBusyTarget(filePath || '__all_revert__');
    try {
      const updated = await agentManager.revertCheckpoint({
        checkpointId: checkpoint.checkpointId,
        workspaceId: effectiveWorkspaceId,
        filePath,
      });
      upsertCheckpoint(updated);
      await syncWorkspaceAfterRevert();
    } catch (err: any) {
      setActionError(err?.message || 'Failed to revert checkpoint.');
    } finally {
      setBusyTarget(null);
    }
  };

  const handleAccept = async (filePath?: string) => {
    if (!agentManager.isAvailable()) return;
    setActionError(null);
    setBusyTarget(filePath ? `accept:${filePath}` : '__all_accept__');
    try {
      const updated = await agentManager.acceptCheckpoint({
        checkpointId: checkpoint.checkpointId,
        workspaceId: effectiveWorkspaceId,
        filePath,
      });
      upsertCheckpoint(updated);
    } catch (err: any) {
      setActionError(err?.message || 'Failed to mark change accepted.');
    } finally {
      setBusyTarget(null);
    }
  };

  const isRevertEligible = (c: AgentProtocol.FileCheckpointChange) =>
    c.status !== 'reverted' && !c.accepted && !(c.oversized && c.beforeExists);

  const hasRevertable = changes.some(isRevertEligible);
  const hasUnaccepted = changes.some((c) => c.status !== 'reverted' && !c.accepted);
  const activeChanges = changes.filter((c) => c.status !== 'reverted');
  const allAccepted =
    checkpoint.status === 'accepted' ||
    (activeChanges.length > 0 && activeChanges.every((c) => Boolean(c.accepted)));

  const statusTone =
    checkpoint.status === 'reverted'
      ? 'border-zinc-700 bg-zinc-900/70 text-zinc-300'
      : checkpoint.status === 'failed'
        ? 'border-red-800/70 bg-red-950/30 text-red-300'
        : checkpoint.status === 'completed' || checkpoint.status === 'accepted' || allAccepted
          ? 'border-emerald-800/60 bg-emerald-950/20 text-emerald-300'
          : 'border-primary/40 bg-primary/10 text-primary';

  return (
    <div
      data-testid="checkpoint-review-card"
      className={cn(
        'rounded-xl border border-zinc-800/90 bg-zinc-900/65 text-xs shadow-xs overflow-hidden',
        compact ? 'my-1.5' : 'my-2.5'
      )}
    >
      <div className="px-2.5 py-2 flex flex-wrap items-center justify-between gap-1.5 min-w-0">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex flex-wrap items-center gap-x-1.5 gap-y-1 min-w-[165px] flex-1 text-left group"
        >
          <History className="w-3.5 h-3.5 text-primary shrink-0" />
          <span className="text-zinc-200 font-medium truncate">
            {changes.length > 0
              ? `${changes.length} file${changes.length > 1 ? 's' : ''} checkpointed`
              : 'Run Walkthrough'}
          </span>
          {totals.added > 0 && (
            <span className="text-emerald-400 font-mono text-[10px] font-semibold shrink-0">
              +{totals.added}
            </span>
          )}
          {totals.removed > 0 && (
            <span className="text-red-400 font-mono text-[10px] font-semibold shrink-0">
              -{totals.removed}
            </span>
          )}
          <span
            className={cn(
              'px-1.5 py-0.5 rounded-full border text-[9px] font-semibold uppercase shrink-0',
              statusTone
            )}
          >
            {checkpoint.status.replace(/_/g, ' ')}
          </span>
          <ChevronRight
            className={cn(
              'w-3.5 h-3.5 text-zinc-500 transition-transform shrink-0',
              expanded && 'rotate-90'
            )}
          />
        </button>

        <div className="flex items-center space-x-1 shrink-0">
          {allAccepted && (
            <span className="px-2 py-0.5 rounded-md border border-emerald-800/60 bg-emerald-950/40 text-emerald-300 text-[10px] font-medium inline-flex items-center space-x-1">
              <CheckCheck className="w-3 h-3" />
              <span>Accepted</span>
            </span>
          )}
          {hasUnaccepted && (
            <button
              type="button"
              disabled={busyTarget !== null}
              onClick={() => void handleAccept()}
              className="px-2 py-0.5 rounded-md border border-emerald-800/60 bg-emerald-950/40 hover:bg-emerald-900/50 text-emerald-300 text-[10px] font-medium inline-flex items-center space-x-1 disabled:opacity-50"
              title="Accept all checkpointed changes"
            >
              {busyTarget === '__all_accept__' ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <CheckCheck className="w-3 h-3" />
              )}
              <span>Accept</span>
            </button>
          )}
          {hasRevertable && (
            <button
              type="button"
              disabled={busyTarget !== null}
              onClick={() => void handleRevert()}
              className="px-2 py-0.5 rounded-md border border-amber-800/60 bg-amber-950/40 hover:bg-amber-900/50 text-amber-300 text-[10px] font-medium inline-flex items-center space-x-1 disabled:opacity-50"
              title="Safely rollback all files in this run to their pre-run state"
            >
              {busyTarget === '__all_revert__' ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <RotateCcw className="w-3 h-3" />
              )}
              <span>Rollback</span>
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="px-2.5 pb-2.5 pt-1 border-t border-zinc-800/80 bg-zinc-950/70 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-zinc-400">
            <span className="truncate">{checkpoint.objective}</span>
            {checkpoint.commandCount > 0 && (
              <span className="inline-flex items-center space-x-1 font-mono text-zinc-400 shrink-0">
                <Terminal className="w-3 h-3 text-zinc-500" />
                <span>
                  {checkpoint.commandsSucceeded}/{checkpoint.commandCount} cmd checks ok
                </span>
              </span>
            )}
          </div>

          {actionError && (
            <div className="text-[11px] text-red-400 bg-red-950/30 border border-red-800/60 rounded px-2 py-1">
              {actionError}
            </div>
          )}

          {changes.map((chg) => {
            const isDiffOpen = openFileDiffs[chg.path] ?? changes.length <= 2;
            const isReverted = chg.status === 'reverted';
            return (
              <div
                key={chg.path}
                className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 overflow-hidden"
              >
                <div className="px-2 py-1.5 flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                  <button
                    type="button"
                    onClick={() =>
                      setOpenFileDiffs((prev) => ({ ...prev, [chg.path]: !isDiffOpen }))
                    }
                    className="flex items-center space-x-1.5 min-w-[150px] flex-1 text-left font-mono text-[11px]"
                  >
                    <FileCode className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                    <span
                      className={cn(
                        'px-1 py-0.2 rounded text-[9px] font-semibold uppercase shrink-0',
                        chg.status === 'created'
                          ? 'bg-emerald-950 text-emerald-300 border border-emerald-800/50'
                          : chg.status === 'reverted'
                            ? 'bg-zinc-800 text-zinc-400 border border-zinc-700'
                            : 'bg-amber-950 text-amber-300 border border-amber-800/50'
                      )}
                    >
                      {chg.status}
                    </span>
                    <span className="text-zinc-200 truncate">{chg.path}</span>
                    {!isReverted && (
                      <span className="text-[10px] shrink-0">
                        <span className="text-emerald-400">+{chg.addedLines}</span>{' '}
                        <span className="text-red-400">-{chg.removedLines}</span>
                      </span>
                    )}
                    {chg.accepted && !isReverted && (
                      <span className="inline-flex items-center space-x-0.5 px-1.5 py-0.2 rounded bg-emerald-950/60 border border-emerald-800/50 text-[9px] text-emerald-300 shrink-0">
                        <Check className="w-2.5 h-2.5" />
                        <span>Accepted</span>
                      </span>
                    )}
                    {chg.oversized && chg.beforeExists && !isReverted && (
                      <span
                        className="px-1.5 py-0.2 rounded bg-amber-950/60 border border-amber-800/50 text-[9px] text-amber-300 shrink-0"
                        title="Pre-run baseline exceeded 512KB snapshot limit; automatic rollback is disabled"
                      >
                        Oversized (&gt;512KB, no auto-rollback)
                      </span>
                    )}
                  </button>

                  <div className="flex items-center space-x-1 shrink-0">
                    {chg.afterExists && (
                      <button
                        type="button"
                        onClick={() => handleOpenInEditor(chg.path)}
                        className="px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-[10px] inline-flex items-center space-x-0.5"
                        title="Open file in Monaco editor"
                      >
                        <ExternalLink className="w-2.5 h-2.5" />
                        <span>Open</span>
                      </button>
                    )}
                    {!isReverted && !chg.accepted && (
                      <button
                        type="button"
                        disabled={busyTarget !== null}
                        onClick={() => void handleAccept(chg.path)}
                        className="px-1.5 py-0.5 rounded bg-emerald-950/60 hover:bg-emerald-900/60 text-emerald-300 border border-emerald-800/50 text-[10px] disabled:opacity-50"
                      >
                        Accept
                      </button>
                    )}
                    {isRevertEligible(chg) && (
                      <button
                        type="button"
                        disabled={busyTarget !== null}
                        onClick={() => void handleRevert(chg.path)}
                        className="px-1.5 py-0.5 rounded bg-amber-950/60 hover:bg-amber-900/60 text-amber-300 border border-amber-800/50 text-[10px] disabled:opacity-50"
                      >
                        {busyTarget === chg.path ? '...' : 'Revert'}
                      </button>
                    )}
                  </div>
                </div>

                {isDiffOpen && chg.unifiedDiff && (
                  <div className="border-t border-zinc-800/70 bg-zinc-950 font-mono text-[10px] max-h-52 overflow-auto py-1">
                    {renderUnifiedDiffLines(chg.unifiedDiff)}
                  </div>
                )}
              </div>
            );
          })}

          {checkpoint.summary && (
            <div className="text-[11px] text-zinc-400 bg-zinc-900/40 border border-zinc-800/60 rounded p-2 line-clamp-3">
              {checkpoint.summary}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
