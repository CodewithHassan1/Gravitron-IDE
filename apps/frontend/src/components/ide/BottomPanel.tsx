import React, { useState } from 'react';
import { useLayoutStore } from '../../stores/ide/layoutStore';
import { cn } from '@/lib/utils';
import { X, Trash2 } from 'lucide-react';
import { TerminalPanel } from './terminal/TerminalPanel';
import { ProblemsPanel } from './ProblemsPanel';
import { useDebugStore } from '../../stores/ide/debugStore';

function DebugConsoleView() {
  const status = useDebugStore((s) => s.status);
  const consoleOutput = useDebugStore((s) => s.consoleOutput);
  const callFrames = useDebugStore((s) => s.callFrames);
  const selectedFrameIndex = useDebugStore((s) => s.selectedFrameIndex);
  const appendConsole = useDebugStore((s) => s.appendConsole);
  const clearConsole = useDebugStore((s) => s.clearConsole);
  const [expr, setExpr] = useState('');

  const handleEval = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = expr.trim();
    if (!trimmed) return;
    setExpr('');
    appendConsole({ kind: 'eval', text: `> ${trimmed}\n` });
    const debugApi = typeof window !== 'undefined' ? (window as any).agApi?.debug : null;
    if (!debugApi?.evaluate || (status !== 'paused' && status !== 'running')) {
      appendConsole({ kind: 'stderr', text: 'No active debug session.\n' });
      return;
    }
    try {
      const frameId = callFrames[selectedFrameIndex]?.callFrameId;
      const res = await debugApi.evaluate(trimmed, frameId);
      appendConsole({ kind: 'stdout', text: `${res.value} (${res.type})\n` });
    } catch (err: any) {
      appendConsole({ kind: 'stderr', text: `${err?.message || 'Evaluation failed'}\n` });
    }
  };

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="flex items-center justify-between pb-1.5 mb-1.5 border-b border-ide-border shrink-0 text-[11px] text-ide-muted">
        <span>Debug Console ({status})</span>
        {consoleOutput.length > 0 && (
          <button
            type="button"
            onClick={clearConsole}
            className="p-1 rounded hover:bg-white/5 text-ide-muted hover:text-ide-foreground"
            title="Clear Debug Console"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      <div className="flex-1 overflow-y-auto space-y-0.5 font-mono text-xs">
        {consoleOutput.length === 0 ? (
          <div className="text-ide-muted">
            {status === 'idle' || status === 'stopped'
              ? 'Not debugging. Launch a Node.js debug session from Run & Debug.'
              : 'Debug session active. Output and exceptions will appear here.'}
          </div>
        ) : (
          consoleOutput.map((line, i) => (
            <div
              key={i}
              className={cn(
                'whitespace-pre-wrap break-words',
                line.kind === 'stderr' || line.kind === 'exception'
                  ? 'text-red-400'
                  : line.kind === 'eval'
                    ? 'text-ide-accent'
                    : 'text-ide-foreground'
              )}
            >
              {line.text}
            </div>
          ))
        )}
      </div>
      <form onSubmit={(e) => void handleEval(e)} className="pt-1.5 mt-1.5 border-t border-ide-border flex gap-2 shrink-0">
        <span className="text-ide-accent font-mono">&gt;</span>
        <input
          type="text"
          placeholder={status === 'paused' || status === 'running' ? 'Evaluate expression...' : 'Start debugging to evaluate expressions'}
          value={expr}
          onChange={(e) => setExpr(e.target.value)}
          className="flex-1 bg-transparent outline-none text-xs font-mono text-ide-foreground placeholder:text-ide-muted"
        />
      </form>
    </div>
  );
}

export function BottomPanel() {
  const activeTab = useLayoutStore((state) => state.bottomPanelActiveTab);
  const setActiveTab = useLayoutStore((state) => state.setBottomPanelActiveTab);
  const setBottomPanelOpen = useLayoutStore((state) => state.setBottomPanelOpen);

  const tabs = [
    { id: 'terminal', label: 'Terminal' },
    { id: 'problems', label: 'Problems' },
    { id: 'output', label: 'Output' },
    { id: 'debug', label: 'Debug Console' },
  ];

  return (
    <div className="flex flex-col h-full bg-ide-panel overflow-hidden">
      <div className="flex items-center justify-between h-9 border-b border-ide-border pr-2">
        <div className="flex h-full">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                'px-4 text-[11px] font-semibold uppercase tracking-wider h-full border-t-2 transition-colors',
                activeTab === tab.id
                  ? 'border-t-ide-accent text-ide-foreground'
                  : 'border-t-transparent text-ide-muted hover:text-ide-foreground'
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="flex items-center space-x-1">
          <button
            onClick={() => {
              const currentSize = useLayoutStore.getState().bottomPanelSize;
              useLayoutStore.getState().setBottomPanelSize(80); // Maximize
            }}
            className="p-1 rounded-md text-ide-muted hover:bg-white/5 hover:text-ide-foreground"
            title="Maximize Panel Size"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m18 15-6-6-6 6" />
            </svg>
          </button>
          <button
            onClick={() => setBottomPanelOpen(false)}
            className="p-1 rounded-md text-ide-muted hover:bg-white/5 hover:text-ide-foreground"
            title="Close Panel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div
        className={cn(
          'flex-1 overflow-hidden',
          activeTab !== 'terminal' && 'p-2 font-mono text-xs overflow-y-auto'
        )}
      >
        {activeTab === 'terminal' && <TerminalPanel />}
        {activeTab === 'problems' && <ProblemsPanel />}
        {activeTab === 'output' && <div className="text-ide-muted">[IDE] Initialized</div>}
        {activeTab === 'debug' && <DebugConsoleView />}
      </div>
    </div>
  );
}
