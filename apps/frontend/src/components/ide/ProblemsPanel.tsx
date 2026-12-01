'use client';

import React, { useMemo, useState } from 'react';
import { useDiagnosticsStore } from '../../stores/ide/diagnosticsStore';
import { NavigationEngine } from '../../services/navigation/NavigationEngine';
import { AlertCircle, AlertTriangle, Info, MessageSquare, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';

export function ProblemsPanel() {
  const diagnostics = useDiagnosticsStore((state) => state.diagnostics);
  const clearDiagnostics = useDiagnosticsStore((state) => state.clearDiagnostics);
  const [severityFilter, setSeverityFilter] = useState<'all' | 'error' | 'warning'>('all');
  const [textFilter, setTextFilter] = useState('');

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
      <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-border/60 shrink-0">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSeverityFilter('all')}
            className={cn(
              'px-2 py-0.5 rounded text-[11px]',
              severityFilter === 'all' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:bg-muted'
            )}
          >
            All ({diagnostics.length})
          </button>
          <button
            type="button"
            onClick={() => setSeverityFilter('error')}
            className={cn(
              'px-2 py-0.5 rounded text-[11px] inline-flex items-center gap-1',
              severityFilter === 'error' ? 'bg-red-500/20 text-red-300' : 'text-muted-foreground hover:bg-muted'
            )}
          >
            <AlertCircle className="w-3 h-3 text-red-400" />
            <span>Errors ({errorCount})</span>
          </button>
          <button
            type="button"
            onClick={() => setSeverityFilter('warning')}
            className={cn(
              'px-2 py-0.5 rounded text-[11px] inline-flex items-center gap-1',
              severityFilter === 'warning' ? 'bg-yellow-500/20 text-yellow-300' : 'text-muted-foreground hover:bg-muted'
            )}
          >
            <AlertTriangle className="w-3 h-3 text-yellow-400" />
            <span>Warnings ({warningCount})</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <input
            type="text"
            placeholder="Filter problems..."
            value={textFilter}
            onChange={(e) => setTextFilter(e.target.value)}
            className="px-2 py-0.5 rounded bg-background border border-border text-[11px] outline-none focus:border-[#00f0ff] w-40"
          />
          {diagnostics.length > 0 && (
            <button
              type="button"
              title="Clear Problems"
              onClick={() => clearDiagnostics()}
              className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="text-muted-foreground p-2">
          {diagnostics.length === 0
            ? 'No problems have been detected in the workspace.'
            : 'No problems match the current filter.'}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          {Object.entries(grouped).map(([uri, items]) => (
            <div key={uri} className="mb-4">
              <div className="font-semibold px-2 py-1 bg-muted/30 sticky top-0 flex items-center">
                <span className="text-foreground">{uri.split('/').pop()}</span>
                <span className="ml-2 text-muted-foreground opacity-60 font-normal">{uri}</span>
                <span className="ml-2 px-1.5 py-0.5 rounded-full bg-muted text-[10px]">
                  {items.length}
                </span>
              </div>
              <div className="flex flex-col">
                {items.map((d) => (
                  <div
                    key={d.id}
                    className="flex items-start px-4 py-1.5 hover:bg-muted/50 cursor-pointer"
                    onClick={() => NavigationEngine.revealLine(uri, d.line, d.column)}
                  >
                    {getIcon(d.severity)}
                    <div className="flex-1 flex flex-col">
                      <span className="text-foreground">{d.message}</span>
                      <div className="flex text-muted-foreground opacity-60 mt-0.5 space-x-2">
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
