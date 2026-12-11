// src/services/quickInput/providers/CommandProvider.ts
import {
  QuickInputProvider,
  QuickInputItem,
  QuickInputProviderMetadata,
} from '../../../types/quickInput';
import { CommandRegistry } from '../../../lib/registries/CommandRegistry';
import { SettingsRegistry } from '../../../lib/registries/SettingsRegistry';
import { useConfigurationStore } from '../../../stores/ide/configurationStore';
import { Ranker } from '../search/Ranker';
import { Settings as SettingsIcon, TerminalIcon } from 'lucide-react';
import React from 'react';

export class CommandProvider implements QuickInputProvider {
  metadata: QuickInputProviderMetadata = {
    id: 'command',
    title: 'Show All Commands',
    prefixes: ['>'],
    priority: 100,
    supportsEmptyQuery: true, // when typing '>', it shows all commands
    supportsAsync: true,
    supportsCancellation: false,
    supportsPreview: false,
  };

  async initialize() {}
  async dispose() {}
  async refresh() {}

  async search(query: string, signal: AbortSignal): Promise<QuickInputItem[]> {
    const commands = CommandRegistry.getCommands();

    const commandItems: QuickInputItem[] = commands.map((c) => ({
      id: c.id,
      label: c.title,
      description: c.category,
      icon: React.createElement(TerminalIcon, { size: 16 }),
      // @ts-ignore - 'shortcut' will be added to Command interface in Commit 6
      shortcut: c.shortcut,
      metadata: { commandId: c.id },
    }));

    const settingItems: QuickInputItem[] = SettingsRegistry.getAllProperties().map((prop) => ({
      id: `setting:${prop.id}`,
      label: `Setting: ${prop.title || prop.id}`,
      description: [prop.id, prop.description, ...(prop.tags || [])].filter(Boolean).join(' · '),
      icon: React.createElement(SettingsIcon, { size: 16 }),
      metadata: { settingId: prop.id },
    }));

    return Ranker.rank(query, [...commandItems, ...settingItems], this.metadata.id);
  }

  async execute(item: QuickInputItem): Promise<void> {
    if (item.metadata?.settingId) {
      useConfigurationStore.getState().jumpToSetting(item.metadata.settingId);
      return;
    }
    if (item.metadata?.commandId) {
      CommandRegistry.executeCommand(item.metadata.commandId);
    }
  }
}
