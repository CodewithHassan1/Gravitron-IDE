import React, { useMemo } from 'react';
import { useConfigurationStore } from '../../../stores/ide/configurationStore';
import { SettingsRegistry } from '../../../lib/registries/SettingsRegistry';
import { SettingGroup } from './SettingGroup';
import { AgentSettingsView } from '../ai/AgentSettingsView';
import { useNotificationPreferencesStore } from '../../../stores/ide/notificationPreferencesStore';

function NotificationPreferencesSection() {
  const { preferences, setPreference } = useNotificationPreferencesStore();
  const rows: Array<{
    key: 'agentTaskComplete' | 'agentTaskFailed' | 'providerAuthOrQuota' | 'backgroundTaskStatus';
    label: string;
    desc: string;
  }> = [
    { key: 'agentTaskComplete', label: 'Agent task completion', desc: 'Notify when an autonomous agent run finishes.' },
    { key: 'agentTaskFailed', label: 'Agent task failure or interruption', desc: 'Notify when a run fails or stops unexpectedly.' },
    { key: 'providerAuthOrQuota', label: 'Provider authentication or quota errors', desc: 'Notify on expired OAuth sessions or rate-limit errors.' },
    { key: 'backgroundTaskStatus', label: 'Background task status', desc: 'Notify when workspace tasks succeed or fail.' },
  ];

  return (
    <div
      data-testid="notification-preferences-section"
      className="mt-8 rounded-xl border border-ide-border bg-ide-background/50 p-4 space-y-3"
    >
      <h3 className="text-base font-semibold">Notification Preferences</h3>
      <div className="flex items-center justify-between py-1.5 border-b border-ide-border/40">
        <div>
          <div className="text-sm font-medium">Approval required (Security-critical)</div>
          <div className="text-xs text-ide-muted">Always enabled — cannot be suppressed.</div>
        </div>
        <input
          type="checkbox"
          checked={true}
          disabled
          aria-label="Approval required notifications (always enabled)"
        />
      </div>
      {rows.map((row) => (
        <label
          key={row.key}
          className="flex items-center justify-between py-1.5 border-b border-ide-border/40 last:border-b-0 cursor-pointer"
        >
          <div>
            <div className="text-sm font-medium">{row.label}</div>
            <div className="text-xs text-ide-muted">{row.desc}</div>
          </div>
          <input
            type="checkbox"
            checked={preferences[row.key]}
            onChange={(e) => setPreference(row.key, e.target.checked)}
            aria-label={row.label}
          />
        </label>
      ))}
    </div>
  );
}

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
        {node.id === 'ai' && (
          <div className="mb-8 rounded-xl border border-ide-border bg-ide-background/50 p-4">
            <AgentSettingsView compact initialSection="providers" />
          </div>
        )}
        <SettingGroup properties={node.properties} />
        <NotificationPreferencesSection />
      </>
    );
  }, [activeCategory, searchQuery, filteredProperties]);

  return <div className="max-w-4xl mx-auto">{content}</div>;
};
