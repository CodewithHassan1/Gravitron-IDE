'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDiagnosticsStore } from '../../stores/ide/diagnosticsStore';
import { NavigationEngine } from '../../services/navigation/NavigationEngine';
import { WorkspaceManager } from '../../services/workspace/WorkspaceManager';
import { WorkspaceEvents } from '../../services/workspace/WorkspaceEvents';
import { WorkspaceEventType } from '../../services/workspace/types';
import { AlertCircle, AlertTriangle, Info, MessageSquare, RefreshCw, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';

export function ProblemsPanel() {
  const diagnostics = useDiagnosticsStore((state) => state.diagnostics);
  const workspaceTsMeta = useDiagnosticsStore((state) => state.workspaceTsMeta);
  const clearDiagnostics = useDiagnosticsStore((state) => state.clearDiagnostics);
  const replaceSourceDiagnostics = useDiagnosticsStore((state) => state.replaceSourceDiagnostics);
  const setWorkspaceTsMeta = useDiagnosticsStore((state) => state.setWorkspaceTsMeta);
  const [severityFilter, setSeverityFilter] = useState<'all' | 'error' | 'warning'>('all');
  const [textFilter, setTextFilter] = useState('');
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const runWorkspaceTsDiagnostics = useCallback(async () => {
    const activeWs = WorkspaceManager.getActiveWorkspaceId?.();
    const runApi =
      typeof window !== 'undefined' ? (window as any).agApi?.workspace?.runTypeScriptDiagnostics : null;
    if (!activeWs || !runApi) return;

    setWorkspaceTsMeta({ loading: true });
    try {
      const res = await runApi(activeWs);
      if (res?.superseded) return;
      replaceSourceDiagnostics('workspace-ts', Array.isArray(res?.diagnostics) ? res.diagnostics : [], {
        loading: false,
        tsconfigPath: res?.tsconfigPath ?? null,
        compilerVersion: res?.compilerVersion,
        compilerSource: res?.compilerSource,
        fileCount: res?.fileCount,
        configError: res?.configError,
        compilerError: res?.compilerError,
        lastRunAt: Date.now(),
      });
    } catch (err: any) {
      setWorkspaceTsMeta({
        loading: false,
        compilerError: err?.message || 'Workspace TypeScript diagnostics failed.',
        lastRunAt: Date.now(),
      });
    }
  }, [replaceSourceDiagnostics, setWorkspaceTsMeta]);

  const scheduleWorkspaceTsScan = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      void runWorkspaceTsDiagnostics();
    }, 450);
  }, [runWorkspaceTsDiagnostics]);

  useEffect(() => {
    void runWorkspaceTsDiagnostics();
    const u1 = WorkspaceEvents.on(WorkspaceEventType.WorkspaceOpened, () => scheduleWorkspaceTsScan());
    const u2 = WorkspaceEvents.on('FileSaved' as any, () => scheduleWorkspaceTsScan());
    const u3 = WorkspaceEvents.on('fileEvent', () => scheduleWorkspaceTsScan());
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      u1();
      u2();
      u3();
    };
  }, [runWorkspaceTsDiagnostics, scheduleWorkspaceTsScan]);

  const filtered = useMemo(() => {
    const q = textFilter.trim().toLowerCase();
    return diagnostics.filter((d) => {
      if (severityFilter !== 'all' && d.severity !== severityFilter) return false;
      if (q && !d.message.toLowerCase().includes(q) && !d.uri.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [diagnostics, severityFilter, textFilter]);

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  const grouped = filtered.reduce(
    (acc, d) => {
      if (!acc[d.uri]) acc[d.uri] = [];
      acc[d.uri].push(d);
      return acc;
    },
    {} as Record<string, typeof filtered>
  );

  const getIcon = (severity: string) => {
    switch (severity) {
      case 'error':
        return <AlertCircle className="w-3.5 h-3.5 text-red-500 mr-2 shrink-0" />;
      case 'warning':
        return <AlertTriangle className="w-3.5 h-3.5 text-yellow-500 mr-2 shrink-0" />;
      case 'info':
        return <Info className="w-3.5 h-3.5 text-blue-500 mr-2 shrink-0" />;
      default:
        return <MessageSquare className="w-3.5 h-3.5 text-muted-foreground mr-2 shrink-0" />;
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-ide-border shrink-0">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSeverityFilter('all')}
            className={cn(
              'px-2.5 py-0.5 rounded-pill text-[11px] font-medium border transition-colors',
              severityFilter === 'all'
                ? 'bg-ide-accent/15 text-ide-accent border-ide-accent/30'
                : 'text-ide-muted border-ide-border hover:bg-white/5'
            )}
          >
            All ({diagnostics.length})
          </button>
          <button
            type="button"
            onClick={() => setSeverityFilter('error')}
            className={cn(
              'px-2.5 py-0.5 rounded-pill text-[11px] font-medium border transition-colors inline-flex items-center gap-1',
              severityFilter === 'error'
                ? 'bg-red-500/20 text-red-300 border-red-500/40'
                : 'text-ide-muted border-ide-border hover:bg-white/5'
            )}
          >
            <AlertCircle className="w-3 h-3 text-red-400" />
            <span>Errors ({errorCount})</span>
          </button>
          <button
            type="button"
            onClick={() => setSeverityFilter('warning')}
            className={cn(
              'px-2.5 py-0.5 rounded-pill text-[11px] font-medium border transition-colors inline-flex items-center gap-1',
              severityFilter === 'warning'
                ? 'bg-yellow-500/20 text-yellow-300 border-yellow-500/40'
                : 'text-ide-muted border-ide-border hover:bg-white/5'
            )}
          >
            <AlertTriangle className="w-3 h-3 text-yellow-400" />
            <span>Warnings ({warningCount})</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {workspaceTsMeta.compilerVersion && !workspaceTsMeta.configError && (
            <span
              data-testid="workspace-ts-status"
              className="text-[10px] text-ide-muted font-mono hidden sm:inline"
            >
              TS {workspaceTsMeta.compilerVersion}
              {workspaceTsMeta.fileCount !== undefined ? ` · ${workspaceTsMeta.fileCount} files` : ''}
            </span>
          )}
          <button
            type="button"
            data-testid="refresh-ts-diagnostics-btn"
            title="Run Workspace TypeScript Diagnostics"
            onClick={() => void runWorkspaceTsDiagnostics()}
            className="p-1 rounded text-ide-muted hover:text-ide-foreground hover:bg-white/5"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', workspaceTsMeta.loading && 'animate-spin')} />
          </button>
          <input
            type="text"
            placeholder="Filter problems..."
            value={textFilter}
            onChange={(e) => setTextFilter(e.target.value)}
            className="px-2 py-0.5 rounded-control bg-ide-background border border-ide-border text-[11px] text-ide-foreground placeholder:text-ide-muted outline-none focus:border-ide-accent w-40"
          />
          {diagnostics.length > 0 && (
            <button
              type="button"
              title="Clear Problems"
              onClick={() => clearDiagnostics()}
              className="p-1 rounded text-ide-muted hover:text-ide-foreground hover:bg-white/5"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {(workspaceTsMeta.compilerError || workspaceTsMeta.configError) && (
        <div
          data-testid="workspace-ts-config-notice"
          className="px-2.5 py-1.5 mb-2 rounded bg-amber-950/30 border border-amber-800/50 text-amber-200 text-[11px] shrink-0"
        >
          {workspaceTsMeta.compilerError || workspaceTsMeta.configError}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="text-ide-muted p-2">
          {diagnostics.length === 0
            ? 'No problems have been detected in the workspace.'
            : 'No problems match the current filter.'}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          {Object.entries(grouped).map(([uri, items]) => (
            <div key={uri} className="mb-4">
              <div className="font-semibold px-2 py-1 bg-white/5 sticky top-0 flex items-center">
                <span className="text-ide-foreground">{uri.split('/').pop()}</span>
                <span className="ml-2 text-ide-muted font-normal">{uri}</span>
                <span className="ml-2 px-1.5 py-0.5 rounded-pill bg-ide-accent/10 text-ide-accent text-[10px]">
                  {items.length}
                </span>
              </div>
              <div className="flex flex-col">
                {items.map((d) => (
                  <div
                    key={d.id}
                    className="flex items-start px-4 py-1.5 hover:bg-white/5 cursor-pointer"
                    onClick={() => NavigationEngine.revealLine(uri, d.line, d.column)}
                  >
                    {getIcon(d.severity)}
                    <div className="flex-1 flex flex-col">
                      <span className="text-ide-foreground">{d.message}</span>
                      <div className="flex text-ide-muted mt-0.5 space-x-2">
                        {d.source && <span>[{d.source}]</span>}
                        {d.code && <span>{d.code}</span>}
                        <span>
                          Ln {d.line}, Col {d.column}
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
