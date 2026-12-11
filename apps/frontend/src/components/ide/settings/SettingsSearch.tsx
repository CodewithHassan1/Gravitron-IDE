import React, { useEffect, useState } from 'react';
import { useConfigurationStore } from '../../../stores/ide/configurationStore';
import { SettingsRegistry } from '../../../lib/registries/SettingsRegistry';

export const SettingsSearch: React.FC = () => {
  const { searchQuery, filteredProperties, setSearchQuery, setFilteredProperties, jumpToSetting } =
    useConfigurationStore();
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    setSelectedIdx(0);
    if (!searchQuery.trim()) {
      setFilteredProperties([]);
      return;
    }

    const tokens = searchQuery
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const allProps = SettingsRegistry.getAllProperties();

    const results = allProps.filter((prop) => {
      const haystack = [
        prop.title || '',
        prop.description || '',
        prop.id || '',
        ...(prop.tags || []),
      ]
        .join(' ')
        .toLowerCase();
      return tokens.every((t) => haystack.includes(t));
    });

    setFilteredProperties(results);
  }, [searchQuery, setFilteredProperties]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setSearchQuery('');
      return;
    }
    if (filteredProperties.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx((prev) => (prev + 1) % filteredProperties.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx((prev) => (prev - 1 + filteredProperties.length) % filteredProperties.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredProperties[selectedIdx] || filteredProperties[0];
      if (target) jumpToSetting(target.id);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative">
        <input
          type="text"
          data-testid="settings-search-input"
          aria-label="Search settings"
          placeholder="Search settings (Enter to jump, Esc to clear)..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          className="w-full px-3 py-2 pr-7 bg-ide-background text-sm text-ide-foreground border border-ide-border rounded focus:outline-none focus:border-ide-accent"
        />
        {searchQuery && (
          <button
            type="button"
            data-testid="settings-search-clear"
            aria-label="Clear settings search"
            onClick={() => setSearchQuery('')}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-ide-muted hover:text-ide-foreground"
          >
            ✕
          </button>
        )}
      </div>
      {searchQuery.trim() && (
        <div className="text-[11px] text-ide-muted flex items-center justify-between">
          <span>
            {filteredProperties.length} matching setting{filteredProperties.length === 1 ? '' : 's'}
          </span>
          {filteredProperties.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const target = filteredProperties[selectedIdx] || filteredProperties[0];
                if (target) jumpToSetting(target.id);
              }}
              className="underline hover:text-ide-foreground"
            >
              Jump to selected
            </button>
          )}
        </div>
      )}
    </div>
  );
};
