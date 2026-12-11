import React, { useState, useEffect } from 'react';
import { IConfigurationPropertySchema } from '../../../lib/config/ConfigurationSchema';
import { SettingRendererRegistry } from '../../../lib/registries/SettingRendererRegistry';
import { ConfigurationManager } from '../../../services/config/ConfigurationManager';
import { systemEventBus } from '../../../lib/events/SystemEvents';
import { ConfigurationEvents } from '../../../lib/config/ConfigurationEvents';
import { useConfigurationStore } from '../../../stores/ide/configurationStore';

interface SettingItemProps {
  schema: IConfigurationPropertySchema;
}

export const SettingItem: React.FC<SettingItemProps> = ({ schema }) => {
  const [value, setValue] = useState<any>(schema.defaultValue);
  const [saveState, setSaveState] = useState<'idle' | 'saved' | 'error'>('idle');
  const highlightedSettingId = useConfigurationStore((s) => s.highlightedSettingId);
  const isHighlighted = highlightedSettingId === schema.id;
  const Renderer = SettingRendererRegistry.getRenderer(schema.type);

  useEffect(() => {
    // Initial fetch
    setValue(ConfigurationManager.get(schema.id, schema.defaultValue));

    // Listen for external updates
    const unsubscribe = systemEventBus.on(ConfigurationEvents.ConfigurationChanged, (payload) => {
      if (payload && payload.key === schema.id) {
        // payload.value might be undefined on reset, fallback to default
        setValue(payload.value !== undefined ? payload.value : schema.defaultValue);
      }
    });

    return () => unsubscribe();
  }, [schema]);

  const handleChange = async (newValue: any) => {
    try {
      await ConfigurationManager.set(schema.id, newValue);
      setValue(newValue); // Optimistic UI update, true source of truth relies on event bus above
      setSaveState('saved');
      setTimeout(() => setSaveState('idle'), 1800);
    } catch (err) {
      console.error('Failed to set configuration:', err);
      setSaveState('error');
      // Revert if failed
      setValue(ConfigurationManager.get(schema.id, schema.defaultValue));
    }
  };

  const handleReset = async () => {
    try {
      await ConfigurationManager.reset(schema.id);
      setValue(schema.defaultValue);
      setSaveState('saved');
      setTimeout(() => setSaveState('idle'), 1800);
    } catch (err) {
      console.error('Failed to reset configuration:', err);
      setSaveState('error');
    }
  };

  if (!Renderer) {
    return <div className="text-red-500">No renderer found for type: {schema.type}</div>;
  }

  return (
    <div
      data-setting-id={schema.id}
      className={`flex flex-col py-2 px-2 rounded border-b border-ide-border border-opacity-30 transition-colors ${
        isHighlighted ? 'ring-1 ring-[#00f0ff] bg-[#00f0ff]/10' : ''
      }`}
    >
      <div className="flex justify-between items-start mb-1 gap-2">
        <label className="text-sm font-medium">{schema.title || schema.id}</label>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-[10px] font-mono text-ide-muted">{schema.id}</span>
          {saveState === 'saved' && (
            <span className="text-[10px] text-emerald-400 font-medium">Saved</span>
          )}
          {saveState === 'error' && (
            <span className="text-[10px] text-red-400 font-medium">Save failed</span>
          )}
        </div>
      </div>
      <p className="text-xs text-ide-muted mb-3">{schema.description}</p>
      <div className="w-full max-w-sm">
        <Renderer schema={schema} value={value} onChange={handleChange} onReset={handleReset} />
      </div>
    </div>
  );
};
