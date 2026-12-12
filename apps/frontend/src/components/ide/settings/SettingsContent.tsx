import React, { useMemo } from 'react';
import { useConfigurationStore } from '../../../stores/ide/configurationStore';
import { SettingsRegistry } from '../../../lib/registries/SettingsRegistry';
import { SettingGroup } from './SettingGroup';
import { AgentSettingsView } from '../ai/AgentSettingsView';
import {
  GeneralPermissionsSection,
  InputBoxSettingsSection,
  AppearanceSettingsSection,
  NotificationsAndSoundSection,
  ModelsAndUsageSection,
  BrowserSettingsSection,
} from './Priority8SettingsSections';

export const SettingsContent: React.FC = () => {
  const { activeCategory, searchQuery, filteredProperties } = useConfigurationStore();

  const content = useMemo(() => {
    if (searchQuery.trim().length > 0) {
      if (filteredProperties.length === 0) {
        return <div className="text-ide-muted">No settings found.</div>;
      }
      return <SettingGroup title="Search Results" properties={filteredProperties} />;
    }

    if (!activeCategory) {
      return null;
    }

    const node = SettingsRegistry.getNodes().find((n) => n.id === activeCategory);
    if (!node) {
      return null;
    }

    return (
      <>
        <h2 className="text-2xl font-semibold mb-6">{node.title}</h2>
        {node.id === 'general-permissions' && <GeneralPermissionsSection />}
        {node.id === 'input-box' && <InputBoxSettingsSection />}
        {node.id === 'appearance' && <AppearanceSettingsSection />}
        {node.id === 'notifications' && <NotificationsAndSoundSection />}
        {node.id === 'models-usage' && <ModelsAndUsageSection />}
        {node.id === 'browser' && <BrowserSettingsSection />}
        {node.id === 'ai' && (
          <div className="mb-8 rounded-xl border border-ide-border bg-ide-background/50 p-4">
            <AgentSettingsView compact initialSection="providers" />
          </div>
        )}
        {![
          'general-permissions',
          'input-box',
          'appearance',
          'notifications',
          'models-usage',
          'browser',
        ].includes(node.id) && <SettingGroup properties={node.properties} />}
      </>
    );
  }, [activeCategory, searchQuery, filteredProperties]);

  return <div className="max-w-4xl mx-auto">{content}</div>;
};
