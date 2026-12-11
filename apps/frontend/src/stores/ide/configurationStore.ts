import { create } from 'zustand';
import { IConfigurationPropertySchema } from '../../lib/config/ConfigurationSchema';
import { SettingsRegistry } from '../../lib/registries/SettingsRegistry';
import { useLayoutStore } from './layoutStore';

interface ConfigurationState {
  searchQuery: string;
  activeCategory: string | null;
  highlightedSettingId: string | null;
  filteredProperties: IConfigurationPropertySchema[];
  setSearchQuery: (query: string) => void;
  setActiveCategory: (categoryId: string) => void;
  setHighlightedSettingId: (settingId: string | null) => void;
  setFilteredProperties: (properties: IConfigurationPropertySchema[]) => void;
  jumpToSetting: (settingId: string) => void;
}

export const useConfigurationStore = create<ConfigurationState>((set) => ({
  searchQuery: '',
  activeCategory: null,
  highlightedSettingId: null,
  filteredProperties: [],
  setSearchQuery: (query) => set({ searchQuery: query }),
  setActiveCategory: (categoryId) => set({ activeCategory: categoryId }),
  setHighlightedSettingId: (settingId) => set({ highlightedSettingId: settingId }),
  setFilteredProperties: (properties) => set({ filteredProperties: properties }),
  jumpToSetting: (settingId: string) => {
    const nodes = SettingsRegistry.getNodes();
    const owner = nodes.find((n) => n.properties.some((p) => p.id === settingId));
    useLayoutStore.getState().setActiveActivity('settings');
    set({
      searchQuery: '',
      filteredProperties: [],
      activeCategory: owner?.id ?? (nodes[0]?.id || null),
      highlightedSettingId: settingId,
    });
    if (typeof document !== 'undefined') {
      setTimeout(() => {
        const el = document.querySelector(`[data-setting-id="${settingId}"]`);
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 60);
    }
  },
}));
