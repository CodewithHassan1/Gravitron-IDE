'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Bug,
  CheckCircle2,
  FlaskConical,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Square,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { WorkspaceEvents } from '../../../services/workspace/WorkspaceEvents';
import { WorkspaceEventType } from '../../../services/workspace/types';
import { useLayoutStore } from '../../../stores/ide/layoutStore';
import { useDiagnosticsStore } from '../../../stores/ide/diagnosticsStore';
import { useDebugStore } from '../../../stores/ide/debugStore';
import { NavigationEngine } from '../../../services/navigation/NavigationEngine';
import { cn } from '@/lib/utils';

interface DiscoveredTask {
  id: string;
  label: string;
  kind: 'script' | 'test' | 'build' | 'custom';
  source: string;
  command: string;
  args: string[];
  cwd: string;
}

interface ActiveRun {
  executionId: string;
  taskId: string;
  label: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  output: string[];
}

export function RunAndDebugView() {
  const workspacePath = WorkspaceManager.getActiveWorkspaceId();
  const setBottomPanelOpen = useLayoutStore((s) => s.setBottomPanelOpen);
  const setBottomPanelActiveTab = useLayoutStore((s) => s.setBottomPanelActiveTab);
  const publishDiagnostics = useDiagnosticsStore((s) => s.publishDiagnostics);

  const [tasks, setTasks] = useState<DiscoveredTask[]>([]);
  const [runs, setRuns] = useState<Record<string, ActiveRun>>({});
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tasksApi = typeof window !== 'undefined' ? (window as any).agApi?.tasks : null;
  const debugApi = typeof window !== 'undefined' ? (window as any).agApi?.debug : null;

  const debugStatus = useDebugStore((s) => s.status);
  const entryFile = useDebugStore((s) => s.entryFile);
  const setEntryFile = useDebugStore((s) => s.setEntryFile);
  const stopOnEntry = useDebugStore((s) => s.stopOnEntry);
  const setStopOnEntry = useDebugStore((s) => s.setStopOnEntry);
  const breakpoints = useDebugStore((s) => s.breakpoints);
  const removeBreakpoint = useDebugStore((s) => s.removeBreakpoint);
  const callFrames = useDebugStore((s) => s.callFrames);
  const selectedFrameIndex = useDebugStore((s) => s.selectedFrameIndex);
  const setSelectedFrameIndex = useDebugStore((s) => s.setSelectedFrameIndex);
  const watches = useDebugStore((s) => s.watches);
  const addWatch = useDebugStore((s) => s.addWatch);
  const removeWatch = useDebugStore((s) => s.removeWatch);
  const applyDebugEvent = useDebugStore((s) => s.applyEvent);
  const [watchInput, setWatchInput] = useState('');

  useEffect(() => {
    if (!debugApi?.onEvent) return;
    const sub = debugApi.onEvent((ev: any) => applyDebugEvent(ev));
    return () => sub?.dispose?.();
  }, [applyDebugEvent, debugApi]);

  const discover = useCallback(async () => {
    const active = WorkspaceManager.getActiveWorkspaceId();
    if (!active || !tasksApi) {
      setTasks([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const found = await tasksApi.discover(active);
      setTasks(Array.isArray(found) ? found : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to discover workspace tasks.');
    } finally {
      setLoading(false);
    }
  }, [tasksApi]);

  useEffect(() => {
    void discover();
    const u1 = WorkspaceEvents.on(WorkspaceEventType.WorkspaceOpened, () => void discover());
    const u2 = WorkspaceEvents.on(WorkspaceEventType.WorkspaceClosed, () => {
      setTasks([]);
      setRuns({});
      setSelectedRunId(null);
    });
    return () => {
      u1();
      u2();
    };
  }, [discover]);

  useEffect(() => {
    if (!tasksApi?.onEvent) return;
    const sub = tasksApi.onEvent((event: any) => {
      if (!event?.executionId) return;
      if (event.category === 'output' && event.data) {
        const line = String(event.data);
        setRuns((prev) => {
          const cur = prev[event.executionId];
          if (!cur) return prev;
          return {
            ...prev,
            [event.executionId]: {
              ...cur,
              output: [...cur.output.slice(-200), line],
            },
          };
        });
        // Parse common file:line:col errors into Problems panel
        const m = line.match(/([^\s()]+\.[jt]sx?):(\d+):(\d+)/);
        if (m && /error|AssertionError|ERR_/i.test(line)) {
          const existing = useDiagnosticsStore
            .getState()
            .diagnostics.filter((d) => d.uri === m[1]);
          publishDiagnostics(m[1], [
            ...existing.slice(-19),
            {
              id: `${event.executionId}-${existing.length}`,
              uri: m[1],
              line: Number(m[2]),
              column: Number(m[3]),
              severity: 'error',
              message: line.trim(),
              source: 'task-runner',
            },
          ]);
        }
      }
      if (event.category === 'lifecycle' && event.snapshot) {
        const st = String(event.snapshot.state || event.snapshot.status || '').toLowerCase();
        const mapped: ActiveRun['status'] =
          st === 'succeeded' || st === 'completed'
            ? 'succeeded'
            : st === 'failed' || st === 'error'
              ? 'failed'
              : st === 'cancelled'
                ? 'cancelled'
                : 'running';
        setRuns((prev) => {
          const cur = prev[event.executionId];
          if (!cur) return prev;
          return {
            ...prev,
            [event.executionId]: { ...cur, status: mapped },
          };
        });
      }
    });
    return () => sub?.dispose?.();
  }, [publishDiagnostics, tasksApi]);

  const handleRunTask = async (task: DiscoveredTask) => {
    if (!workspacePath || !tasksApi) return;
    setError(null);
    try {
      const res = await tasksApi.run({
        workspacePath,
        taskId: task.id,
        label: task.label,
        command: task.command,
        args: task.args,
      });
      if (res?.executionId) {
        setRuns((prev) => ({
          ...prev,
          [res.executionId]: {
            executionId: res.executionId,
            taskId: task.id,
            label: task.label,
            status: 'running',
            output: [`> ${task.command} ${task.args.join(' ')}\n`],
          },
        }));
        setSelectedRunId(res.executionId);
      }
    } catch (err: any) {
      setError(err?.message || `Failed to start ${task.label}`);
    }
  };

  const handleStopRun = async (executionId: string) => {
    if (!tasksApi) return;
    try {
      await tasksApi.cancel(executionId);
    } catch (err: any) {
      setError(err?.message || 'Failed to cancel task.');
    }
  };

  if (!workspacePath) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-6 text-center gap-2 text-xs text-muted-foreground">
        <Play className="w-7 h-7 opacity-40" />
        <p className="font-medium text-foreground">No Folder Opened</p>
        <p>Open a project folder to discover build scripts, run tasks, and tests.</p>
      </div>
    );
  }

  const buildAndScriptTasks = tasks.filter((t) => t.kind !== 'test');
  const testTasks = tasks.filter((t) => t.kind === 'test');
  const latestRun = selectedRunId ? runs[selectedRunId] : Object.values(runs).slice(-1)[0];

  const getLatestForTask = (taskId: string) =>
    Object.values(runs)
      .filter((r) => r.taskId === taskId)
      .slice(-1)[0];

  return (
    <div className="flex flex-col h-full bg-ide-panel text-xs overflow-hidden select-none">
      <div className="px-3 py-2 border-b border-ide-border flex items-center justify-between shrink-0">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Tasks &amp; Testing
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Open Problems Panel"
            onClick={() => {
              setBottomPanelOpen(true);
              setBottomPanelActiveTab('problems');
            }}
            className="px-1.5 py-0.5 rounded bg-muted hover:bg-muted/80 text-[10px] text-foreground"
          >
            Problems
          </button>
          <button
            type="button"
            title="Rescan tasks"
            onClick={() => void discover()}
            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
          </button>
        </div>
      </div>

      {error && (
        <div className="px-2.5 py-2 bg-red-500/10 border-b border-red-500/30 text-red-300 flex items-start gap-1.5 text-[11px] shrink-0">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-red-400" />
          <span className="break-words">{error}</span>
        </div>
      )}

      <div className="flex-1 overflow-y-auto divide-y divide-ide-border/60">
        {/* Run & Build Scripts */}
        <div>
          <div className="px-2.5 py-1.5 bg-muted/30 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
            <Terminal className="w-3.5 h-3.5" />
            <span>Run &amp; Build ({buildAndScriptTasks.length})</span>
          </div>
          {buildAndScriptTasks.length === 0 ? (
            <div className="px-3 py-2.5 text-[11px] text-muted-foreground italic">
              No build or package scripts detected.
            </div>
          ) : (
            buildAndScriptTasks.map((t) => {
              const r = getLatestForTask(t.id);
              const isRunning = r?.status === 'running';
              return (
                <div key={t.id} className="px-2.5 py-1.5 flex items-center justify-between gap-2 hover:bg-muted/40">
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-[11px] text-foreground truncate">{t.label}</div>
                    <div className="text-[10px] text-muted-foreground">{t.source}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {r?.status === 'succeeded' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />}
                    {r?.status === 'failed' && <XCircle className="w-3.5 h-3.5 text-red-400" />}
                    {isRunning ? (
                      <button
                        type="button"
                        onClick={() => void handleStopRun(r.executionId)}
                        className="p-1 rounded bg-red-500/20 text-red-300 hover:bg-red-500/30"
                        title="Stop"
                      >
                        <Square className="w-3 h-3" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleRunTask(t)}
                        className="p-1 rounded bg-ide-accent/15 text-ide-accent hover:bg-ide-accent/25"
                        title="Run task"
                      >
                        <Play className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Testing */}
        <div>
          <div className="px-2.5 py-1.5 bg-muted/30 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
            <FlaskConical className="w-3.5 h-3.5" />
            <span>Tests ({testTasks.length})</span>
          </div>
          {testTasks.length === 0 ? (
            <div className="px-3 py-2.5 text-[11px] text-muted-foreground italic">
              No test targets discovered.
            </div>
          ) : (
            testTasks.map((t) => {
              const r = getLatestForTask(t.id);
              const isRunning = r?.status === 'running';
              return (
                <div key={t.id} className="px-2.5 py-1.5 flex items-center justify-between gap-2 hover:bg-muted/40">
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-[11px] text-foreground truncate">{t.label}</div>
                    <div className="text-[10px] text-muted-foreground">{t.source}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {r?.status === 'succeeded' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />}
                    {r?.status === 'failed' && <XCircle className="w-3.5 h-3.5 text-red-400" />}
                    {isRunning ? (
                      <button
                        type="button"
                        onClick={() => void handleStopRun(r.executionId)}
                        className="p-1 rounded bg-red-500/20 text-red-300 hover:bg-red-500/30"
                        title="Stop test"
                      >
                        <Square className="w-3 h-3" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleRunTask(t)}
                        className="p-1 rounded bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30"
                        title="Run test"
                      >
                        <Play className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Node.js Debugger */}
        <div>
          <div className="px-2.5 py-1.5 bg-muted/30 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5">
              <Bug className="w-3.5 h-3.5 text-ide-accent" />
              <span>Node.js Debugger ({debugStatus})</span>
            </span>
            <button
              type="button"
              onClick={() => {
                setBottomPanelOpen(true);
                setBottomPanelActiveTab('debug');
              }}
              className="text-[10px] text-ide-accent hover:underline"
            >
              Console
            </button>
          </div>

          <div className="p-2.5 flex flex-col gap-2">
            <div className="flex gap-1.5">
              <input
                type="text"
                placeholder="Entry file (e.g. index.js)"
                value={entryFile}
                onChange={(e) => setEntryFile(e.target.value)}
                className="flex-1 px-2 py-1 rounded bg-background border border-ide-border text-[11px] font-mono outline-none focus:border-ide-accent"
              />
              {debugStatus === 'running' || debugStatus === 'paused' ? (
                <button
                  type="button"
                  onClick={() => void debugApi?.stop?.()}
                  className="px-2.5 py-1 rounded bg-red-600 hover:bg-red-500 text-white text-[11px] font-medium inline-flex items-center gap-1"
                >
                  <Square className="w-3 h-3" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!debugApi || !entryFile.trim()}
                  onClick={async () => {
                    setError(null);
                    setBottomPanelOpen(true);
                    setBottomPanelActiveTab('debug');
                    try {
                      await debugApi.launch({
                        workspacePath,
                        entryFile: entryFile.trim(),
                        stopOnEntry,
                      });
                    } catch (err: any) {
                      setError(err?.message || 'Failed to launch debugger.');
                    }
                  }}
                  className="px-2.5 py-1 rounded-control bg-gt-accent-2 hover:brightness-110 text-white text-[11px] font-medium inline-flex items-center gap-1 disabled:opacity-45"
                >
                  <Play className="w-3 h-3" />
                  <span>Debug</span>
                </button>
              )}
            </div>

            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={stopOnEntry}
                  onChange={(e) => setStopOnEntry(e.target.checked)}
                />
                <span>Stop on entry</span>
              </label>
              {debugStatus !== 'running' && debugStatus !== 'paused' && (
                <button
                  type="button"
                  onClick={async () => {
                    setError(null);
                    try {
                      await debugApi?.attach?.(9229);
                    } catch (err: any) {
                      setError(err?.message || 'Attach :9229 failed.');
                    }
                  }}
                  className="text-[10px] hover:text-foreground underline"
                >
                  Attach :9229
                </button>
              )}
            </div>

            {/* Debug Stepping Toolbar */}
            {(debugStatus === 'running' || debugStatus === 'paused') && (
              <div className="flex items-center gap-1 p-1 rounded bg-background border border-ide-border">
                <button
                  type="button"
                  disabled={debugStatus !== 'paused'}
                  title="Continue"
                  onClick={() => void debugApi?.continue?.()}
                  className="p-1 rounded hover:bg-muted text-emerald-400 disabled:opacity-40"
                >
                  <Play className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={debugStatus !== 'running'}
                  title="Pause"
                  onClick={() => void debugApi?.pause?.()}
                  className="p-1 rounded hover:bg-muted text-amber-300 disabled:opacity-40"
                >
                  <Pause className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={debugStatus !== 'paused'}
                  title="Step Over"
                  onClick={() => void debugApi?.stepOver?.()}
                  className="p-1 rounded hover:bg-muted text-foreground disabled:opacity-40"
                >
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={debugStatus !== 'paused'}
                  title="Step Into"
                  onClick={() => void debugApi?.stepInto?.()}
                  className="p-1 rounded hover:bg-muted text-foreground disabled:opacity-40"
                >
                  <ArrowDownRight className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={debugStatus !== 'paused'}
                  title="Step Out"
                  onClick={() => void debugApi?.stepOut?.()}
                  className="p-1 rounded hover:bg-muted text-foreground disabled:opacity-40"
                >
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Call Stack */}
            {callFrames.length > 0 && (
              <div className="border-t border-ide-border/50 pt-1.5">
                <div className="text-[10px] font-semibold uppercase text-muted-foreground mb-1">
                  Call Stack
                </div>
                <div className="space-y-0.5 max-h-28 overflow-y-auto">
                  {callFrames.map((cf, idx) => (
                    <button
                      key={cf.callFrameId}
                      type="button"
                      onClick={() => {
                        setSelectedFrameIndex(idx);
                        NavigationEngine.revealLine(cf.filePath, cf.line, cf.column);
                      }}
                      className={cn(
                        'w-full text-left px-1.5 py-0.5 rounded text-[11px] flex items-center justify-between gap-2',
                        idx === selectedFrameIndex ? 'bg-ide-accent/15 text-ide-accent' : 'hover:bg-white/5'
                      )}
                    >
                      <span className="truncate font-mono">{cf.functionName}</span>
                      <span className="text-[10px] text-muted-foreground shrink-0">
                        {cf.filePath.split(/[\\/]/).pop()}:{cf.line}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Variables */}
            {callFrames[selectedFrameIndex]?.scopes && (
              <div className="border-t border-ide-border/50 pt-1.5">
                <div className="text-[10px] font-semibold uppercase text-muted-foreground mb-1">
                  Variables
                </div>
                <div className="space-y-1 max-h-36 overflow-y-auto font-mono text-[11px]">
                  {callFrames[selectedFrameIndex].scopes
                    .filter((s) => s.variables.length > 0)
                    .map((scope, sIdx) => (
                      <div key={sIdx}>
                        <div className="text-[10px] text-muted-foreground">{scope.name}</div>
                        {scope.variables.map((v) => (
                          <div key={v.name} className="flex items-center justify-between gap-2 pl-2">
                            <span className="text-ide-accent truncate">{v.name}</span>
                            <span className="text-ide-foreground truncate">{v.value}</span>
                          </div>
                        ))}
                      </div>
                    ))}
                </div>
              </div>
            )}

            {/* Watch */}
            <div className="border-t border-ide-border/50 pt-1.5">
              <div className="text-[10px] font-semibold uppercase text-muted-foreground mb-1">
                Watch
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void addWatch(watchInput);
                  setWatchInput('');
                }}
                className="flex gap-1 mb-1"
              >
                <input
                  type="text"
                  placeholder="Add watch expression..."
                  value={watchInput}
                  onChange={(e) => setWatchInput(e.target.value)}
                  className="flex-1 px-1.5 py-0.5 rounded bg-background border border-ide-border text-[11px] font-mono outline-none"
                />
                <button type="submit" className="p-1 rounded bg-muted hover:bg-muted/80" title="Add watch">
                  <Plus className="w-3 h-3" />
                </button>
              </form>
              {watches.map((w) => (
                <div key={w.id} className="flex items-center justify-between gap-2 font-mono text-[11px]">
                  <span className="truncate text-ide-foreground">{w.expression}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    <span className={w.error ? 'text-red-400' : 'text-ide-accent'}>
                      {w.error || w.value || '—'}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeWatch(w.id)}
                      className="text-muted-foreground hover:text-red-400"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Breakpoints */}
            {Object.entries(breakpoints).some(([, lines]) => lines.length > 0) && (
              <div className="border-t border-ide-border/50 pt-1.5">
                <div className="text-[10px] font-semibold uppercase text-muted-foreground mb-1">
                  Breakpoints
                </div>
                {Object.entries(breakpoints).map(([file, lines]) =>
                  lines.map((line) => (
                    <div
                      key={`${file}:${line}`}
                      className="flex items-center justify-between gap-2 text-[11px] font-mono"
                    >
                      <button
                        type="button"
                        onClick={() => NavigationEngine.revealLine(file, line, 1)}
                        className="truncate text-left hover:text-ide-accent"
                      >
                        {file.split(/[\\/]/).pop()}:{line}
                      </button>
                      <button
                        type="button"
                        onClick={() => void removeBreakpoint(file, line)}
                        className="text-muted-foreground hover:text-red-400"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Live Task Output */}
      {latestRun && (
        <div className="border-t border-ide-border bg-background/95 flex flex-col max-h-52 shrink-0">
          <div className="px-2.5 py-1 border-b border-ide-border/60 flex items-center justify-between text-[11px]">
            <span className="font-mono truncate text-ide-accent">
              {latestRun.label} · {latestRun.status}
            </span>
          </div>
          <pre className="p-2 font-mono text-[10px] text-ide-foreground overflow-auto whitespace-pre-wrap">
            {latestRun.output.join('')}
          </pre>
        </div>
      )}
    </div>
  );
}
