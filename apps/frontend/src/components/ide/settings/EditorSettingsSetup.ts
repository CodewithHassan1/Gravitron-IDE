import { SettingsRegistry } from '../../../lib/registries/SettingsRegistry';
import { ConfigurationScope } from '../../../lib/config/ConfigurationScopes';
import { systemEventBus } from '../../../lib/events/SystemEvents';
import { ConfigurationEvents } from '../../../lib/config/ConfigurationEvents';
import { useEditorStore } from '../../../stores/ide/editorStore';

let editorSyncBound = false;

export function registerEditorSettings() {
  SettingsRegistry.register({
    id: 'editor',
    title: 'Editor',
    properties: [
      {
        id: 'editor.fontSize',
        title: 'Editor Font Size',
        description: 'Controls the font size in pixels used in the Monaco code editor.',
        type: 'number',
        defaultValue: 14,
        category: 'Editor',
        scope: ConfigurationScope.User,
        tags: ['font', 'size', 'typography', 'editor'],
      },
      {
        id: 'editor.fontLigatures',
        title: 'Editor Font Ligatures',
        description: 'Enables or disables font ligatures in the code editor.',
        type: 'boolean',
        defaultValue: false,
        category: 'Editor',
        scope: ConfigurationScope.User,
        tags: ['font', 'ligatures', 'typography', 'editor'],
      },
      {
        id: 'editor.tabSize',
        title: 'Editor Tab Size',
        description: 'Number of spaces a tab is equal to in the editor.',
        type: 'number',
        defaultValue: 2,
        category: 'Editor',
        scope: ConfigurationScope.Workspace,
        tags: ['tab', 'indent', 'spaces', 'editor'],
      },
      {
        id: 'editor.wordWrap',
        title: 'Editor Word Wrap',
        description: 'Controls how lines should wrap in the code editor.',
        type: 'enum',
        enum: ['on', 'off', 'wordWrapColumn', 'bounded'],
        defaultValue: 'on',
        category: 'Editor',
        scope: ConfigurationScope.User,
        tags: ['wrap', 'lines', 'editor'],
      },
      {
        id: 'editor.minimap',
        title: 'Editor Minimap',
        description: 'Controls whether the minimap overview is displayed in the editor.',
        type: 'boolean',
        defaultValue: true,
        category: 'Editor',
        scope: ConfigurationScope.User,
        tags: ['minimap', 'overview', 'editor'],
      },
    ],
  });

  if (!editorSyncBound) {
    editorSyncBound = true;
    systemEventBus.on(ConfigurationEvents.ConfigurationChanged, (payload: any) => {
      if (!payload || typeof payload.key !== 'string') return;
      const update = useEditorStore.getState().updateConfig;
      if (payload.key === 'editor.fontSize' && typeof payload.value === 'number') {
        update({ fontSize: payload.value });
      } else if (payload.key === 'editor.fontLigatures' && typeof payload.value === 'boolean') {
        update({ fontLigatures: payload.value });
      } else if (payload.key === 'editor.tabSize' && typeof payload.value === 'number') {
        update({ tabSize: payload.value });
      } else if (payload.key === 'editor.wordWrap' && typeof payload.value === 'string') {
        update({ wordWrap: payload.value as any });
      } else if (payload.key === 'editor.minimap' && typeof payload.value === 'boolean') {
        update({ minimap: payload.value });
      }
    });
  }
}
