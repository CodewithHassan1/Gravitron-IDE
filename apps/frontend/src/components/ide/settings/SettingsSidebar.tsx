import React from 'react';
import { SettingsRegistry } from '../../../lib/registries/SettingsRegistry';
import { useConfigurationStore } from '../../../stores/ide/configurationStore';

interface SettingsSidebarProps {
  compact?: boolean;
}

export const SettingsSidebar: React.FC<SettingsSidebarProps> = ({ compact = false }) => {
  const nodes = SettingsRegistry.getNodes();
  const { activeCategory, setActiveCategory } = useConfigurationStore();

  return (
    <nav
      className={
        compact
          ? 'flex min-w-0 flex-row gap-1 p-2'
          : 'flex flex-col space-y-1 p-2'
      }
    >
      {nodes.map((node) => (
        <button
          key={node.id}
          onClick={() => setActiveCategory(node.id)}
          className={`flex items-center px-3 py-2 text-xs font-medium rounded-control transition-colors border ${
            compact ? 'shrink-0 whitespace-nowrap' : ''
          } ${
            activeCategory === node.id
              ? 'bg-ide-accent/15 text-ide-accent border-ide-accent/30'
              : 'text-ide-muted border-transparent hover:bg-white/5 hover:text-ide-foreground'
          }`}
        >
          {node.title}
        </button>
      ))}
    </nav>
  );
};