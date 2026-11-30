'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Bot,
  ChevronRight,
  Clock,
  FilePlus2,
  FolderOpen,
  FolderX,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';
import { CommandService, WorkbenchCommands } from '../../../services/command/CommandService';
import {
  RecentWorkspace,
  RecentWorkspacesManager,
} from '../../../services/quickInput/providers/RecentWorkspacesProvider';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { useLayoutStore } from '../../../stores/ide/layoutStore';
import { unwrapIpcResponse } from '@ag/protocol';

function formatRelativeTime(timestamp: number): string {
  const diffMs = Date.now() - timestamp;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

export function WelcomeScreen() {
  const [recentProjects, setRecentProjects] = useState<RecentWorkspace[]>([]);
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [openError, setOpenError] = useState<{ path: string; message: string } | null>(null);
  const setSecondarySidebarOpen = useLayoutStore((s) => s.setSecondarySidebarOpen);
  const setActiveSecondaryActivity = useLayoutStore((s) => s.setActiveSecondaryActivity);

  const loadRecents = useCallback(() => {
    setRecentProjects(RecentWorkspacesManager.getRecentWorkspaces().slice(0, 8));
  }, []);

  useEffect(() => {
    loadRecents();
  }, [loadRecents]);

  const handleOpenRecent = async (item: RecentWorkspace) => {
    setOpenError(null);
    setOpeningPath(item.path);
    try {
      const agApi = typeof window !== 'undefined' ? (window as any).agApi : undefined;
      if (agApi?.workspace?.open) {
        const raw = await agApi.workspace.open(item.path);
        const result = unwrapIpcResponse<{ path?: string; name?: string; type?: string }>(raw);
        const resolvedPath = result?.path || item.path;
        const resolvedName = result?.name || item.name;
        await WorkspaceManager.openWorkspace(
          {
            id: resolvedPath,
            name: resolvedName,
            uri: 'file:///' + resolvedPath.split('\\').join('/'),
            provider: 'electron',
            lastOpened: Date.now(),
            type: (result?.type as any) || 'directory',
            capabilities: {
              explorer: true,
              recursiveSearch: true,
              git: true,
              terminal: true,
              multipleRoots: false,
              writable: true,
            },
          },
          { nativeHandle: null }
        );
        loadRecents();
      } else {
        await CommandService.execute(WorkbenchCommands.OPEN_FOLDER);
      }
    } catch (err: any) {
      setOpenError({
        path: item.path,
        message:
          err?.message ||
          `Unable to open "${item.name}". The folder may have been moved or deleted.`,
      });
    } finally {
      setOpeningPath(null);
    }
  };

  const handleRemoveRecent = (path: string) => {
    RecentWorkspacesManager.removeWorkspace(path);
    if (openError?.path === path) setOpenError(null);
    loadRecents();
  };

  const handleOpenAgent = () => {
    setSecondarySidebarOpen(true);
    setActiveSecondaryActivity('ai-chat');
  };

  return (
    <div className="flex-1 h-full overflow-y-auto bg-[#05050a] text-zinc-100 select-none">
      <div className="max-w-4xl mx-auto px-6 sm:px-10 py-10 sm:py-14 flex flex-col gap-8">
        {/* Header / Brand Identity */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-zinc-800/80">
          <div className="flex items-center gap-4">
            <div className="w-11 h-11 rounded-xl bg-zinc-900/90 border border-zinc-800 flex items-center justify-center shrink-0">
              <img
                src="/brand/gravitron-mark.png"
                alt="Gravitron"
                className="w-7 h-7 object-contain"
              />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
                  Gravitron IDE
                </h1>
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-[#00f0ff]/10 text-[#00f0ff] border border-[#00f0ff]/25">
                  AI Workbench
                </span>
              </div>
              <p className="text-sm text-zinc-400 mt-0.5">
                Open a project folder to index files, or start directly with the AI Agent.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => void CommandService.execute(WorkbenchCommands.OPEN_FOLDER)}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-[#0055ff] hover:bg-[#1a66ff] text-white transition-colors"
            >
              <FolderOpen className="w-4 h-4" />
              <span>Open Folder</span>
            </button>
            <button
              type="button"
              onClick={handleOpenAgent}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-medium bg-zinc-900 hover:bg-zinc-800 text-zinc-100 border border-zinc-700/80 transition-colors"
            >
              <Bot className="w-4 h-4 text-[#00f0ff]" />
              <span>AI Agent</span>
            </button>
          </div>
        </div>

        {/* Main 2-column grid: Recent Projects + Quick Start */}
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
          {/* Recent Projects */}
          <section className="lg:col-span-3 flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Recent Projects
              </h2>
              {recentProjects.length > 0 && (
                <span className="text-xs text-zinc-500 font-mono">
                  {recentProjects.length} saved
                </span>
              )}
            </div>

            {openError && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 flex items-start justify-between gap-3 text-xs text-red-200">
                <div className="flex items-start gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <p className="font-medium text-red-100">Could not open folder</p>
                    <p className="text-red-300/90 mt-0.5 break-words">{openError.message}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleRemoveRecent(openError.path)}
                  className="px-2 py-1 rounded bg-red-500/20 hover:bg-red-500/30 text-red-100 shrink-0"
                >
                  Remove
                </button>
              </div>
            )}

            {recentProjects.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-950/60 p-8 flex flex-col items-center justify-center text-center gap-3">
                <FolderX className="w-8 h-8 text-zinc-600" />
                <div>
                  <p className="text-sm font-medium text-zinc-300">No recent projects yet</p>
                  <p className="text-xs text-zinc-500 mt-1">
                    Folders you open will appear here for quick access.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void CommandService.execute(WorkbenchCommands.OPEN_FOLDER)}
                  className="mt-1 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-800"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#00f0ff]" />
                  <span>Browse Folder...</span>
                </button>
              </div>
            ) : (
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/70 divide-y divide-zinc-800/60 overflow-hidden">
                {recentProjects.map((project) => {
                  const isOpening = openingPath === project.path;
                  return (
                    <div
                      key={project.path}
                      className="group flex items-center justify-between gap-3 px-3.5 py-2.5 hover:bg-zinc-900/70 transition-colors"
                    >
                      <button
                        type="button"
                        disabled={Boolean(openingPath)}
                        onClick={() => void handleOpenRecent(project)}
                        className="flex items-center gap-3 min-w-0 flex-1 text-left"
                      >
                        <FolderOpen className="w-4 h-4 text-[#00f0ff] shrink-0" />
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-zinc-100 truncate">
                            {project.name}
                          </div>
                          <div className="text-[11px] font-mono text-zinc-500 truncate">
                            {project.path}
                          </div>
                        </div>
                      </button>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="hidden sm:inline-flex items-center gap-1 text-[11px] text-zinc-500">
                          <Clock className="w-3 h-3" />
                          {isOpening ? 'Opening...' : formatRelativeTime(project.timestamp)}
                        </span>
                        <button
                          type="button"
                          title="Remove from recent"
                          onClick={() => handleRemoveRecent(project.path)}
                          className="p-1 rounded text-zinc-600 hover:text-zinc-300 hover:bg-zinc-800 opacity-0 group-hover:opacity-100 transition-opacity"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                        <ChevronRight className="w-4 h-4 text-zinc-600 group-hover:text-zinc-400" />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Start & Shortcuts */}
          <section className="lg:col-span-2 flex flex-col gap-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Start
            </h2>

            <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-2 flex flex-col gap-1">
              <button
                type="button"
                onClick={() => void CommandService.execute(WorkbenchCommands.OPEN_FOLDER)}
                className="flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-zinc-200 hover:bg-zinc-900 transition-colors text-left"
              >
                <FolderOpen className="w-4 h-4 text-[#00f0ff] shrink-0" />
                <div>
                  <div className="font-medium">Open Folder</div>
                  <div className="text-[11px] text-zinc-500">Load a local codebase</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => void CommandService.execute('workbench.action.files.openFile')}
                className="flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-zinc-200 hover:bg-zinc-900 transition-colors text-left"
              >
                <FilePlus2 className="w-4 h-4 text-zinc-400 shrink-0" />
                <div>
                  <div className="font-medium">Open File</div>
                  <div className="text-[11px] text-zinc-500">Inspect or edit a single file</div>
                </div>
              </button>

              <button
                type="button"
                onClick={handleOpenAgent}
                className="flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-zinc-200 hover:bg-zinc-900 transition-colors text-left"
              >
                <Sparkles className="w-4 h-4 text-[#00f0ff] shrink-0" />
                <div>
                  <div className="font-medium">Ask AI Agent</div>
                  <div className="text-[11px] text-zinc-500">
                    Chat now; open a folder for file tools
                  </div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => useLayoutStore.getState().toggleBottomPanel()}
                className="flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-zinc-200 hover:bg-zinc-900 transition-colors text-left"
              >
                <Terminal className="w-4 h-4 text-zinc-400 shrink-0" />
                <div>
                  <div className="font-medium">Toggle Terminal</div>
                  <div className="text-[11px] text-zinc-500">Open integrated shell</div>
                </div>
              </button>
            </div>

            <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-3.5 flex flex-col gap-2.5 text-xs">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Shortcuts
              </div>
              <div className="flex items-center justify-between text-zinc-400">
                <span>Quick Open</span>
                <kbd className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 font-mono text-[11px] text-zinc-300">
                  Ctrl+P
                </kbd>
              </div>
              <div className="flex items-center justify-between text-zinc-400">
                <span>Global Search</span>
                <kbd className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 font-mono text-[11px] text-zinc-300">
                  Ctrl+Shift+F
                </kbd>
              </div>
              <div className="flex items-center justify-between text-zinc-400">
                <span>Command Palette</span>
                <kbd className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 font-mono text-[11px] text-zinc-300">
                  Ctrl+Shift+P
                </kbd>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
