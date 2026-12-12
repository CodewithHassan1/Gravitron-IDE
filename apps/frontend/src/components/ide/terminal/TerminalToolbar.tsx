import React, { useState, useEffect } from 'react';
import { Plus, Trash2, SplitSquareHorizontal, ChevronDown } from 'lucide-react';
import { TerminalManager } from '../../../services/terminal';
import { TerminalUIHelper } from './TerminalUIHelper';
import { useTerminalStore } from '../../../stores/ide/terminalStore';
import { useAgentStore } from '../../../stores/useAgentStore';
import { TerminalProtocol } from '@ag/protocol';

interface TerminalToolbarProps {
  groupId: string;
}

export function TerminalToolbar({ groupId }: TerminalToolbarProps) {
  const activeTabId = useTerminalStore(
    (state) => state.groups.find((g) => g.id === groupId)?.activeTabId
  );
  const activeTab = useTerminalStore((state) =>
    state.groups.find((g) => g.id === groupId)?.tabs.find((t) => t.id === activeTabId)
  );
  const removeTab = useTerminalStore((state) => state.removeTab);
  const workspacePolicy = useAgentStore((state) => state.workspacePolicy);
  const isDockerIsolatedWorkspace = workspacePolicy?.isolationMode === 'docker_isolated';
  const [profiles, setProfiles] = useState<TerminalProtocol.TerminalProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string>('');
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);

  useEffect(() => {
    TerminalManager.getProfiles()
      .then((profs) => {
        setProfiles(profs);
        const defaultProf = profs.find((p) => p.isDefault) || profs[0];
        if (defaultProf) {
          setSelectedProfileId(defaultProf.id);
        }
      })
      .catch(console.error);
  }, []);

  const handleProfileSelect = (id: string) => {
    setSelectedProfileId(id);
    setIsDropdownOpen(false);
  };

  return (
    <div className="flex items-center h-full border-b border-ide-border shrink-0 bg-ide-panel pl-2 pr-4 space-x-3">
      {isDockerIsolatedWorkspace && (
        <span
          data-testid="terminal-host-unsandboxed-badge"
          title="Interactive human terminal runs on the local host shell (not inside the Docker container). Agents cannot access this terminal."
          className="px-1.5 py-0.5 rounded border border-amber-700/60 bg-amber-950/50 text-amber-200 text-[10px] font-medium whitespace-nowrap"
        >
          Local Host (Unsandboxed)
        </span>
      )}
      <div className="flex items-center">
        <div className="flex items-center bg-white/5 rounded-control mr-2 border border-ide-border">
          <div
            className="w-6 h-6 flex items-center justify-center cursor-pointer hover:bg-white/10 text-ide-muted hover:text-ide-foreground transition-colors"
            onClick={() => {
              TerminalUIHelper.createTerminal(groupId, undefined, selectedProfileId);
            }}
            title="New Terminal"
          >
            <Plus className="w-3.5 h-3.5" />
          </div>
          <div className="relative flex items-center h-6 border-l border-ide-border bg-transparent">
            <div
              className="flex items-center px-1.5 h-full cursor-pointer hover:bg-white/10 text-ide-muted hover:text-ide-foreground transition-colors"
              onClick={() => setIsDropdownOpen(!isDropdownOpen)}
              title="Select Terminal Profile"
            >
              <ChevronDown className="w-3 h-3" />
            </div>

            {isDropdownOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setIsDropdownOpen(false)} />
                <div className="absolute top-full left-0 mt-1 w-48 bg-popover border border-ide-border rounded-control shadow-elevated z-50 py-1">
                  {profiles.map((p) => (
                    <div
                      key={p.id}
                      className={`px-3 py-1.5 text-xs cursor-pointer hover:bg-white/5 flex items-center justify-between ${selectedProfileId === p.id ? 'text-ide-accent' : 'text-ide-foreground'}`}
                      onClick={() => handleProfileSelect(p.id)}
                    >
                      {p.name}
                      {selectedProfileId === p.id && (
                        <div className="w-1.5 h-1.5 rounded-full bg-ide-accent" />
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        <div
          className="w-6 h-6 flex items-center justify-center rounded cursor-pointer hover:bg-white/10 text-ide-muted hover:text-ide-foreground transition-colors mr-1"
          onClick={() => TerminalUIHelper.splitTerminal(groupId, selectedProfileId)}
          title="Split Terminal"
        >
          <SplitSquareHorizontal className="w-3.5 h-3.5" />
        </div>

        <div
          className="w-6 h-6 flex items-center justify-center rounded cursor-pointer hover:bg-white/10 text-ide-muted hover:text-ide-foreground transition-colors"
          onClick={() => {
            if (activeTabId) {
              TerminalManager.destroyTerminal(activeTabId);
              removeTab(groupId, activeTabId);
            }
          }}
          title="Kill Terminal"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </div>
      </div>
    </div>
  );
}
