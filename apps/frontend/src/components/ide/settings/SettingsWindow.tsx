import React, { useEffect, useRef, useState } from 'react';
import { SettingsSidebar } from './SettingsSidebar';
import { SettingsContent } from './SettingsContent';
import { SettingsSearch } from './SettingsSearch';
import { useConfigurationStore } from '../../../stores/ide/configurationStore';
import { SettingsRegistry } from '../../../lib/registries/SettingsRegistry';

export const SettingsWindow: React.FC = () => {
  const { setActiveCategory } = useConfigurationStore();
  const containerRef = useRef<HTMLDivElement>(null);
  const [isCompact, setIsCompact] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const observer = new ResizeObserver(([entry]) => {
      setIsCompact(entry.contentRect.width < 640);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    // Select the first category by default if none is selected
    const nodes = SettingsRegistry.getNodes();
    if (nodes.length > 0) {
      setActiveCategory(nodes[0].id);
    }
  }, [setActiveCategory]);

  return (
    <div
      ref={containerRef}
      className={`flex h-full w-full ${isCompact ? 'flex-col' : 'flex-row'} bg-ide-background text-ide-foreground`}
    >
      <div
        className={`${isCompact ? 'w-full shrink-0 border-b' : 'w-64 border-r'} border-ide-border flex flex-col bg-ide-panel`}
      >
        <div className={`${isCompact ? 'p-2' : 'p-4'} border-b border-ide-border`}>
          <SettingsSearch />
        </div>
        <div
          className={`${isCompact ? 'overflow-x-auto' : 'flex-1 overflow-y-auto'} custom-scrollbar`}
        >
          <SettingsSidebar compact={isCompact} />
        </div>
      </div>
      <div
        className={`min-h-0 flex-1 overflow-y-auto custom-scrollbar ${isCompact ? 'p-3' : 'p-6'}`}
      >
        <SettingsContent />
      </div>
    </div>
  );
};