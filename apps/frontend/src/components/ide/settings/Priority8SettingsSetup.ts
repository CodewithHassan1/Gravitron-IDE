import { SettingsRegistry } from '../../../lib/registries/SettingsRegistry';
import { ConfigurationScope } from '../../../lib/config/ConfigurationScopes';

export function registerPriority8Settings() {
  SettingsRegistry.register({
    id: 'general-permissions',
    title: 'General & Permissions',
    properties: [
      {
        id: 'permissions.preset',
        title: 'Global Permission Preset',
        description:
          'Choose a baseline permission posture (Ask for approval, Controlled automation, or Restricted read-only). Explicit denials are never overridden.',
        type: 'string',
        defaultValue: 'ask',
        category: 'General & Permissions',
        scope: ConfigurationScope.Machine,
      },
      {
        id: 'permissions.tools.matrix',
        title: 'Tool Permissions Matrix',
        description:
          'Granular allow, ask, and deny rules for file reads, writes, deletion, terminal commands, MCP tools, and extensions.',
        type: 'string',
        defaultValue: 'workspace',
        category: 'General & Permissions',
        scope: ConfigurationScope.Workspace,
      },
      {
        id: 'permissions.network.rules',
        title: 'Network Access Rules',
        description:
          'Configure allowed and denied domains or URLs for agent network access and web reading.',
        type: 'string',
        defaultValue: '',
        category: 'General & Permissions',
        scope: ConfigurationScope.Machine,
      },
    ],
  });

  SettingsRegistry.register({
    id: 'input-box',
    title: 'Input Box',
    properties: [
      {
        id: 'chat.queue.deliveryMode',
        title: 'Queued Messages Delivery',
        description:
          'Deliver queued follow-up messages automatically when the active run finishes, or hold them for manual sending.',
        type: 'string',
        defaultValue: 'auto',
        category: 'Input Box',
        scope: ConfigurationScope.Machine,
      },
      {
        id: 'chat.queue.combineMode',
        title: 'Queued Messages Batching',
        description:
          'Send queued follow-up messages one by one or combine pending messages into a single turn.',
        type: 'string',
        defaultValue: 'one_by_one',
        category: 'Input Box',
        scope: ConfigurationScope.Machine,
      },
      {
        id: 'chat.composer.sendShortcut',
        title: 'Send Message Shortcut',
        description:
          'Choose whether Enter or Ctrl+Enter submits prompts in the agent composer.',
        type: 'string',
        defaultValue: 'enter',
        category: 'Input Box',
        scope: ConfigurationScope.Machine,
      },
    ],
  });

  SettingsRegistry.register({
    id: 'appearance',
    title: 'Appearance',
    properties: [
      {
        id: 'appearance.conversation.density',
        title: 'Conversation Steps Density',
        description:
          'Control spacing and vertical density of conversation turns and tool steps (compact, balanced, detailed).',
        type: 'string',
        defaultValue: 'balanced',
        category: 'Appearance',
        scope: ConfigurationScope.Machine,
      },
      {
        id: 'appearance.conversation.width',
        title: 'Conversation Width',
        description:
          'Choose standard, wide, or full-width layout for the AI conversation stream.',
        type: 'string',
        defaultValue: 'standard',
        category: 'Appearance',
        scope: ConfigurationScope.Machine,
      },
      {
        id: 'appearance.accessibility.screenReaderMode',
        title: 'Screen Reader Mode',
        description:
          'Enable ARIA live-region announcements and enhanced accessible labels for agent state transitions.',
        type: 'boolean',
        defaultValue: false,
        category: 'Appearance',
        scope: ConfigurationScope.Machine,
      },
    ],
  });

  SettingsRegistry.register({
    id: 'notifications',
    title: 'Notifications & Sound',
    properties: [
      {
        id: 'notifications.sound.enabled',
        title: 'Agent Sound Effects',
        description:
          'Play subtle local synthesized Web Audio cues on agent completion, approval prompts, and errors.',
        type: 'boolean',
        defaultValue: false,
        category: 'Notifications & Sound',
        scope: ConfigurationScope.Machine,
      },
      {
        id: 'notifications.sound.volume',
        title: 'Notification Sound Volume',
        description: 'Adjust local notification audio volume from 0% to 100%.',
        type: 'number',
        defaultValue: 50,
        category: 'Notifications & Sound',
        scope: ConfigurationScope.Machine,
      },
    ],
  });

  SettingsRegistry.register({
    id: 'models-usage',
    title: 'Models & Usage',
    properties: [
      {
        id: 'models.orchestrator',
        title: 'Orchestrator Model',
        description:
          'Model used for high-level planning, delegation, and multi-agent coordination.',
        type: 'string',
        defaultValue: '',
        category: 'Models & Usage',
        scope: ConfigurationScope.Machine,
      },
      {
        id: 'models.executor',
        title: 'Executor Model',
        description:
          'Model used for direct tool execution, code edits, and verification steps.',
        type: 'string',
        defaultValue: '',
        category: 'Models & Usage',
        scope: ConfigurationScope.Machine,
      },
    ],
  });

  SettingsRegistry.register({
    id: 'browser',
    title: 'Browser',
    properties: [
      {
        id: 'browser.jsExecutionPolicy',
        title: 'Browser JavaScript Execution Policy',
        description:
          'Control whether browser subagent actions may execute page JavaScript (disabled, ask, allowed).',
        type: 'string',
        defaultValue: 'ask',
        category: 'Browser',
        scope: ConfigurationScope.Machine,
      },
      {
        id: 'browser.domainRules',
        title: 'Browser Allowed & Denied Domains',
        description:
          'Manage explicit allowlist and denylist domains for browser navigation and inspection.',
        type: 'string',
        defaultValue: '',
        category: 'Browser',
        scope: ConfigurationScope.Machine,
      },
    ],
  });
}
