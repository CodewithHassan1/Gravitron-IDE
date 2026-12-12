'use client';
import { CheckCircle2, GitBranch, RefreshCw, XCircle, Bell, TerminalSquare } from 'lucide-react';
import { useStatusBarStore } from '../../stores/ide/statusBarStore';
import { useEditorLayoutStore } from '../../stores/ide/editorLayoutStore';
import { useWorkspaceStore } from '../../stores/ide/workspaceStore';

export function StatusBar() {
  const { data } = useStatusBarStore();
  const layout = useEditorLayoutStore();
  const activeGroup = layout.groups.find((g) => g.id === layout.activeGroupId) || layout.groups[0];
  const activeTab = activeGroup?.tabs.find((t) => t.id === activeGroup.activeTabId);
  const workspace = useWorkspaceStore();

  return (
    <div className="h-6 bg-ide-panel text-ide-muted text-[11px] flex items-center justify-between px-2 font-mono border-t border-ide-border shrink-0 select-none">
      <div className="flex items-center gap-0.5">
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors">
          <GitBranch className="w-3 h-3 text-ide-accent" />
          <span className="text-ide-foreground">{data.git.branch}*</span>
        </div>
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors">
          <RefreshCw className={`w-3 h-3 ${data.git.status === 'syncing' ? 'animate-spin' : ''}`} />
          <span>{data.git.status === 'syncing' ? 'Syncing...' : 'Synced'}</span>
        </div>
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors">
          <XCircle className="w-3 h-3 text-red-400" />
          <span>{data.git.changes}</span>
        </div>
      </div>
      <div className="flex items-center gap-0.5">
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors">
          <span>Ln 1, Col 1</span>
        </div>
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors">
          <span>UTF-8</span>
        </div>
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors">
          <span>{activeTab?.language || 'plaintext'}</span>
        </div>
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors">
          <TerminalSquare className="w-3 h-3" />
          <span>
            {data.ai.provider} ({data.ai.status})
          </span>
        </div>
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors">
          <CheckCircle2 className="w-3 h-3 text-emerald-400" />
          <span>{workspace.connectionStatus}</span>
        </div>
        <div className="flex items-center gap-1 cursor-pointer hover:bg-white/10 hover:text-ide-foreground px-1.5 h-full rounded transition-colors relative">
          <Bell className="w-3 h-3" />
          {data.notifications.hasUnread && (
            <span className="absolute top-1 right-1 w-1.5 h-1.5 bg-ide-accent rounded-full" />
          )}
        </div>
      </div>
    </div>
  );
}
