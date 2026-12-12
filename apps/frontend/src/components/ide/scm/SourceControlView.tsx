'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileDiff,
  GitBranch,
  GitCommit,
  History,
  Layers,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { WorkspaceEvents } from '../../../services/workspace/WorkspaceEvents';
import { WorkspaceEventType } from '../../../services/workspace/types';
import { useWorkspaceStore } from '../../../stores/ide/workspaceStore';
import { useStatusBarStore } from '../../../stores/ide/statusBarStore';
import { cn } from '@/lib/utils';

interface GitFileStatus {
  path: string;
  originalPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
  staged: boolean;
  unstaged: boolean;
}

interface GitStatusSummary {
  isRepository: boolean;
  repoRoot?: string;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  files: GitFileStatus[];
}

interface GitCommitEntry {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  message: string;
}

interface GitBranchEntry {
  name: string;
  current: boolean;
  upstream?: string;
}

interface GitStashEntry {
  index: number;
  ref: string;
  message: string;
}

export function SourceControlView() {
  const lifecycleState = useWorkspaceStore((s) => s.lifecycleState);
  const workspacePath = WorkspaceManager.getActiveWorkspaceId();
  const updateGitStatus = useStatusBarStore((s) => s.updateGit);

  const [status, setStatus] = useState<GitStatusSummary | null>(null);
  const [commits, setCommits] = useState<GitCommitEntry[]>([]);
  const [branches, setBranches] = useState<GitBranchEntry[]>([]);
  const [stashes, setStashes] = useState<GitStashEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [commitMessage, setCommitMessage] = useState('');
  const [amend, setAmend] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [showBranchBox, setShowBranchBox] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showStashes, setShowStashes] = useState(false);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [diffPreview, setDiffPreview] = useState<{ path: string; staged: boolean; text: string } | null>(null);

  const gitApi = typeof window !== 'undefined' ? (window as any).agApi?.git : null;

  const refreshGit = useCallback(async () => {
    const activePath = WorkspaceManager.getActiveWorkspaceId();
    if (!activePath || !gitApi) {
      setStatus(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const nextStatus: GitStatusSummary = await gitApi.status(activePath);
      setStatus(nextStatus);
      updateGitStatus({
        branch: nextStatus.isRepository ? nextStatus.branch || 'HEAD' : 'no-git',
        status: (nextStatus.files?.length || 0) > 0 ? 'dirty' : 'clean',
        changes: nextStatus.files?.length || 0,
      });
      if (nextStatus.isRepository) {
        const [logList, branchList, stashList] = await Promise.all([
          gitApi.log(activePath, 20).catch(() => []),
          gitApi.branches(activePath).catch(() => []),
          gitApi.stashList(activePath).catch(() => []),
        ]);
        setCommits(Array.isArray(logList) ? logList : []);
        setBranches(Array.isArray(branchList) ? branchList : []);
        setStashes(Array.isArray(stashList) ? stashList : []);
      } else {
        setCommits([]);
        setBranches([]);
        setStashes([]);
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to read Git repository status.');
    } finally {
      setLoading(false);
    }
  }, [gitApi, updateGitStatus]);

  useEffect(() => {
    void refreshGit();
    const u1 = WorkspaceEvents.on(WorkspaceEventType.WorkspaceOpened, () => void refreshGit());
    const u2 = WorkspaceEvents.on(WorkspaceEventType.WorkspaceUpdated, () => void refreshGit());
    const u3 = WorkspaceEvents.on(WorkspaceEventType.WorkspaceClosed, () => {
      setStatus(null);
      setCommits([]);
      setBranches([]);
      setStashes([]);
      setDiffPreview(null);
    });
    const u4 = WorkspaceEvents.on('fileEvent', () => void refreshGit());
    return () => {
      u1();
      u2();
      u3();
      u4();
    };
  }, [lifecycleState, refreshGit]);

  const runOp = async (label: string, fn: () => Promise<void>) => {
    setBusyOp(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await refreshGit();
    } catch (err: any) {
      setError(err?.message || `${label} failed.`);
    } finally {
      setBusyOp(null);
    }
  };

  if (!workspacePath) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-6 text-center gap-2 text-xs text-muted-foreground">
        <GitBranch className="w-7 h-7 opacity-40" />
        <p className="font-medium text-foreground">No Folder Opened</p>
        <p>Open a folder to inspect Git changes, branches, and history.</p>
      </div>
    );
  }

  if (!gitApi) {
    return (
      <div className="p-4 text-xs text-muted-foreground">
        Git IPC bridge is unavailable in this environment.
      </div>
    );
  }

  if (status && !status.isRepository) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-6 text-center gap-3 text-xs">
        <GitBranch className="w-7 h-7 text-muted-foreground opacity-50" />
        <div>
          <p className="font-medium text-foreground">Not a Git Repository</p>
          <p className="text-muted-foreground mt-1">
            The current workspace does not contain a <code className="font-mono">.git</code> repository.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshGit()}
          className="px-3 py-1.5 rounded bg-muted hover:bg-muted/80 text-foreground"
        >
          Rescan
        </button>
      </div>
    );
  }

  const stagedFiles = status?.files.filter((f) => f.staged) || [];
  const unstagedFiles = status?.files.filter((f) => f.unstaged) || [];

  const handleOpenDiff = async (filePath: string, staged: boolean) => {
    if (!workspacePath) return;
    try {
      const text = await gitApi.diff(workspacePath, filePath, staged);
      setDiffPreview({ path: filePath, staged, text });
    } catch (err: any) {
      setError(err?.message || 'Unable to load diff.');
    }
  };

  const statusLetter = (s: GitFileStatus['status']) => {
    switch (s) {
      case 'added':
        return { ch: 'A', cls: 'text-emerald-400' };
      case 'deleted':
        return { ch: 'D', cls: 'text-red-400' };
      case 'renamed':
        return { ch: 'R', cls: 'text-sky-400' };
      case 'untracked':
        return { ch: 'U', cls: 'text-emerald-300' };
      case 'conflicted':
        return { ch: '!', cls: 'text-amber-400' };
      default:
        return { ch: 'M', cls: 'text-amber-300' };
    }
  };

  return (
    <div className="flex flex-col h-full bg-ide-panel text-xs overflow-hidden select-none">
      {/* Header & Remote Actions */}
      <div className="px-3 py-2 border-b border-ide-border flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={() => setShowBranchBox((v) => !v)}
          className="inline-flex items-center gap-1.5 px-2 py-1 rounded-pill bg-white/5 hover:bg-white/10 text-ide-foreground font-mono text-[11px] truncate max-w-[140px] border border-ide-border"
          title="Switch or create branch"
        >
          <GitBranch className="w-3.5 h-3.5 text-ide-accent shrink-0" />
          <span className="truncate">{status?.branch || '...'}</span>
          {(status?.ahead || 0) > 0 && <span className="text-emerald-400">↑{status?.ahead}</span>}
          {(status?.behind || 0) > 0 && <span className="text-amber-400">↓{status?.behind}</span>}
        </button>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={Boolean(busyOp)}
            title="Fetch"
            onClick={() => void runOp('Fetch', () => gitApi.fetch(workspacePath))}
            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', (loading || busyOp === 'Fetch') && 'animate-spin')} />
          </button>
          <button
            type="button"
            disabled={Boolean(busyOp)}
            title="Pull"
            onClick={() =>
              void runOp('Pull', async () => {
                await gitApi.pull(workspacePath);
                setNotice('Pulled latest changes.');
              })
            }
            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={Boolean(busyOp)}
            title="Push"
            onClick={() =>
              void runOp('Push', async () => {
                await gitApi.push(workspacePath);
                setNotice('Pushed commits to remote.');
              })
            }
            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
          >
            <Upload className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Branch Switcher / Creator */}
      {showBranchBox && (
        <div className="p-2.5 border-b border-ide-border bg-ide-background/60 flex flex-col gap-2 shrink-0">
          <div className="flex gap-1.5">
            <input
              type="text"
              placeholder="New branch name..."
              value={newBranchName}
              onChange={(e) => setNewBranchName(e.target.value)}
              className="flex-1 px-2 py-1 rounded-control bg-ide-background border border-ide-border text-xs text-ide-foreground placeholder:text-ide-muted outline-none focus:border-ide-accent"
            />
            <button
              type="button"
              disabled={!newBranchName.trim() || Boolean(busyOp)}
              onClick={() =>
                void runOp('Create Branch', async () => {
                  await gitApi.createBranch(workspacePath, newBranchName.trim(), true);
                  setNewBranchName('');
                  setShowBranchBox(false);
                })
              }
              className="px-2 py-1 rounded-control bg-gt-accent-2 hover:bg-gt-accent-2/80 text-white text-[11px] font-medium disabled:opacity-50"
            >
              Create
            </button>
          </div>
          <div className="max-h-32 overflow-y-auto divide-y divide-border/40">
            {branches.map((b) => (
              <div key={b.name} className="flex items-center justify-between py-1 px-1 hover:bg-muted/40 rounded">
                <button
                  type="button"
                  onClick={() =>
                    void runOp('Switch Branch', async () => {
                      await gitApi.switchBranch(workspacePath, b.name);
                      setShowBranchBox(false);
                    })
                  }
                  className={cn(
                    'flex items-center gap-1.5 truncate text-left flex-1',
                    b.current ? 'text-ide-accent font-semibold' : 'text-ide-foreground'
                  )}
                >
                  {b.current && <Check className="w-3 h-3 shrink-0" />}
                  <span className="truncate font-mono text-[11px]">{b.name}</span>
                </button>
                {!b.current && (
                  <button
                    type="button"
                    title="Delete branch"
                    onClick={() => void runOp('Delete Branch', () => gitApi.deleteBranch(workspacePath, b.name, false))}
                    className="p-0.5 text-muted-foreground hover:text-red-400"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Alerts */}
      {error && (
        <div className="px-2.5 py-2 bg-red-500/10 border-b border-red-500/30 text-red-300 flex items-start gap-1.5 text-[11px] shrink-0">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-red-400" />
          <span className="break-words flex-1">{error}</span>
        </div>
      )}
      {notice && (
        <div className="px-2.5 py-1.5 bg-emerald-500/10 border-b border-emerald-500/30 text-emerald-300 text-[11px] shrink-0">
          {notice}
        </div>
      )}

      {/* Commit Box */}
      <div className="p-2.5 border-b border-ide-border flex flex-col gap-2 shrink-0">
        <textarea
          rows={2}
          placeholder="Commit message (Ctrl+Enter to commit)"
          value={commitMessage}
          onChange={(e) => setCommitMessage(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && commitMessage.trim()) {
              void runOp('Commit', async () => {
                const res = await gitApi.commit(workspacePath, commitMessage, amend);
                setCommitMessage('');
                setAmend(false);
                setNotice(`Committed ${res.hash}`);
              });
            }
          }}
          className="w-full rounded-control bg-ide-background border border-ide-border p-2 text-xs text-ide-foreground placeholder:text-ide-muted outline-none focus:border-ide-accent resize-none"
        />
        <div className="flex items-center justify-between gap-2">
          <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={amend}
              onChange={(e) => setAmend(e.target.checked)}
              className="rounded border-border"
            />
            <span>Amend</span>
          </label>
          <button
            type="button"
            disabled={!commitMessage.trim() || Boolean(busyOp) || (stagedFiles.length === 0 && !amend)}
            onClick={() =>
              void runOp('Commit', async () => {
                const res = await gitApi.commit(workspacePath, commitMessage, amend);
                setCommitMessage('');
                setAmend(false);
                setNotice(`Committed ${res.hash}`);
              })
            }
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-control bg-gt-accent-2 hover:bg-gt-accent-2/80 text-white font-medium text-xs disabled:opacity-45"
          >
            <GitCommit className="w-3.5 h-3.5" />
            <span>{busyOp === 'Commit' ? 'Committing...' : 'Commit'}</span>
          </button>
        </div>
      </div>

      {/* Scrollable Lists */}
      <div className="flex-1 overflow-y-auto">
        {/* Staged Changes */}
        <div className="border-b border-border/60">
          <div className="px-2.5 py-1.5 flex items-center justify-between bg-muted/30 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <span>Staged Changes ({stagedFiles.length})</span>
            {stagedFiles.length > 0 && (
              <button
                type="button"
                title="Unstage All"
                onClick={() => void runOp('Unstage All', () => gitApi.unstage(workspacePath, []))}
                className="p-0.5 hover:text-foreground"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          {stagedFiles.map((f) => {
            const badge = statusLetter(f.status);
            return (
              <div key={`staged:${f.path}`} className="group flex items-center justify-between px-2.5 py-1 hover:bg-muted/40">
                <button
                  type="button"
                  onClick={() => void handleOpenDiff(f.path, true)}
                  className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                >
                  <FileDiff className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  <span className="truncate text-foreground">{f.path}</span>
                </button>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    title="Unstage"
                    onClick={() => void runOp('Unstage', () => gitApi.unstage(workspacePath, [f.path]))}
                    className="opacity-0 group-hover:opacity-100 p-0.5 hover:bg-muted rounded"
                  >
                    <Minus className="w-3 h-3" />
                  </button>
                  <span className={cn('font-mono font-semibold w-4 text-center', badge.cls)}>{badge.ch}</span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Unstaged Changes */}
        <div className="border-b border-border/60">
          <div className="px-2.5 py-1.5 flex items-center justify-between bg-muted/30 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <span>Changes ({unstagedFiles.length})</span>
            {unstagedFiles.length > 0 && (
              <button
                type="button"
                title="Stage All"
                onClick={() => void runOp('Stage All', () => gitApi.stage(workspacePath, []))}
                className="p-0.5 hover:text-foreground"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          {unstagedFiles.length === 0 ? (
            <div className="px-3 py-3 text-[11px] text-muted-foreground italic">Working tree clean</div>
          ) : (
            unstagedFiles.map((f) => {
              const badge = statusLetter(f.status);
              const confirming = confirmDiscardPath === f.path;
              return (
                <div key={`unstaged:${f.path}`} className="group flex items-center justify-between px-2.5 py-1 hover:bg-muted/40">
                  <button
                    type="button"
                    onClick={() => void handleOpenDiff(f.path, false)}
                    className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                  >
                    <FileDiff className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                    <span className="truncate text-foreground">{f.path}</span>
                  </button>
                  <div className="flex items-center gap-1 shrink-0">
                    {confirming ? (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            void runOp('Discard', async () => {
                              await gitApi.discard(workspacePath, [f.path]);
                              setConfirmDiscardPath(null);
                            })
                          }
                          className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px]"
                        >
                          Discard?
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDiscardPath(null)}
                          className="px-1 py-0.5 text-[10px] text-muted-foreground"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          title="Discard Changes"
                          onClick={() => setConfirmDiscardPath(f.path)}
                          className="opacity-0 group-hover:opacity-100 p-0.5 hover:bg-muted rounded text-muted-foreground hover:text-red-400"
                        >
                          <RotateCcw className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="Stage File"
                          onClick={() => void runOp('Stage', () => gitApi.stage(workspacePath, [f.path]))}
                          className="opacity-0 group-hover:opacity-100 p-0.5 hover:bg-muted rounded"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                      </>
                    )}
                    <span className={cn('font-mono font-semibold w-4 text-center', badge.cls)}>{badge.ch}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Inline Diff Preview */}
        {diffPreview && (
          <div className="border-b border-ide-border bg-ide-background/90">
            <div className="px-2.5 py-1 flex items-center justify-between border-b border-ide-border text-[11px]">
              <span className="font-mono truncate text-ide-accent">
                {diffPreview.path} ({diffPreview.staged ? 'Staged' : 'Working'})
              </span>
              <button
                type="button"
                onClick={() => setDiffPreview(null)}
                className="text-muted-foreground hover:text-foreground"
              >
                Close
              </button>
            </div>
            <pre className="p-2 text-[10px] font-mono overflow-x-auto max-h-48 whitespace-pre text-ide-foreground">
              {diffPreview.text}
            </pre>
          </div>
        )}

        {/* Commits History */}
        <div className="border-b border-border/60">
          <button
            type="button"
            onClick={() => setShowHistory((v) => !v)}
            className="w-full px-2.5 py-1.5 flex items-center justify-between bg-muted/20 hover:bg-muted/40 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
          >
            <span className="inline-flex items-center gap-1.5">
              <History className="w-3.5 h-3.5" />
              <span>Commits ({commits.length})</span>
            </span>
            {showHistory ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </button>
          {showHistory && (
            <div className="divide-y divide-border/40">
              {commits.map((c) => (
                <div key={c.hash} className="px-2.5 py-1.5 hover:bg-muted/30">
                  <div className="text-foreground truncate font-medium">{c.message}</div>
                  <div className="text-[10px] text-muted-foreground flex items-center justify-between mt-0.5">
                    <span className="font-mono text-ide-accent">{c.shortHash}</span>
                    <span className="truncate ml-2">
                      {c.author} · {c.date}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Stashes */}
        <div>
          <div className="px-2.5 py-1.5 flex items-center justify-between bg-muted/20 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <button
              type="button"
              onClick={() => setShowStashes((v) => !v)}
              className="inline-flex items-center gap-1.5 hover:text-foreground"
            >
              <Layers className="w-3.5 h-3.5" />
              <span>Stashes ({stashes.length})</span>
            </button>
            <button
              type="button"
              title="Stash all changes"
              disabled={(status?.files?.length || 0) === 0 || Boolean(busyOp)}
              onClick={() => void runOp('Stash', () => gitApi.stashPush(workspacePath))}
              className="text-[10px] px-1.5 py-0.5 rounded bg-muted hover:bg-muted/80 text-foreground disabled:opacity-40"
            >
              Stash
            </button>
          </div>
          {showStashes && stashes.length > 0 && (
            <div className="divide-y divide-border/40">
              {stashes.map((s) => (
                <div key={s.ref} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                  <span className="truncate text-[11px] text-foreground">{s.message}</span>
                  <button
                    type="button"
                    onClick={() => void runOp('Pop Stash', () => gitApi.stashPop(workspacePath, s.index))}
                    className="px-1.5 py-0.5 rounded bg-muted hover:bg-muted/80 text-[10px] shrink-0"
                  >
                    Pop
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
