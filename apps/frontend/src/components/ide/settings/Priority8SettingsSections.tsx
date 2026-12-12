import React, { useEffect, useState } from 'react';
import {
  Shield,
  Volume2,
  VolumeX,
  Globe,
  Cpu,
  Sliders,
  MessageSquare,
  Plus,
  X,
  CheckCircle2,
  AlertTriangle,
  Lock,
  Sparkles,
} from 'lucide-react';
import {
  useIdePreferencesStore,
  playAgentSound,
  type QueueDeliveryMode,
  type QueueCombineMode,
  type SendShortcutMode,
  type ConversationDensity,
  type ConversationWidth,
  type BrowserJsPolicy,
} from '../../../stores/ide/idePreferencesStore';
import { useNotificationPreferencesStore } from '../../../stores/ide/notificationPreferencesStore';
import { useModelStore } from '../../../stores/useModelStore';
import { useAgentStore } from '../../../stores/useAgentStore';
import { useLayoutStore } from '../../../stores/ide/layoutStore';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { AgentProtocol } from '@ag/protocol';

function getActiveWorkspaceId(): string {
  try {
    const id = WorkspaceManager?.getActiveWorkspaceId?.();
    if (id) return id;
  } catch {}
  return useLayoutStore.getState().currentWorkspaceId || 'default';
}

const TOOL_CATEGORY_META: Array<{
  category: AgentProtocol.ToolPermissionCategory;
  label: string;
  desc: string;
  destructive?: boolean;
}> = [
  {
    category: 'file_read',
    label: 'File Reading & Search',
    desc: 'Read workspace files, list directories, and search code.',
  },
  {
    category: 'file_write',
    label: 'File Creation & Modification',
    desc: 'Create or edit files inside the active workspace.',
  },
  {
    category: 'file_delete',
    label: 'File Deletion',
    desc: 'Delete files or directories. Destructive action — explicit denies always win.',
    destructive: true,
  },
  {
    category: 'terminal_execute',
    label: 'Terminal & Command Execution',
    desc: 'Run shell or build commands via the execution policy boundary.',
    destructive: true,
  },
  {
    category: 'mcp_delegation',
    label: 'MCP & Specialist Delegation',
    desc: 'Invoke MCP servers and specialist subagents.',
  },
  {
    category: 'network_access',
    label: 'Network & External Requests',
    desc: 'Network-enabled shell tools require one-time approval; persistent grants are unavailable because shell egress is not covered by the extension EgressGuard.',
  },
  {
    category: 'browser_action',
    label: 'Browser Actions',
    desc: 'Inspect or interact with local/remote browser pages.',
  },
];

export const GeneralPermissionsSection: React.FC = () => {
  const workspaceId = getActiveWorkspaceId();
  const activeAgentId = useAgentStore((s) => s.agentId);
  const [policy, setPolicy] = useState<AgentProtocol.WorkspaceTrustPolicyRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const preferences = useIdePreferencesStore((s) => s.preferences);
  const updatePreferences = useIdePreferencesStore((s) => s.updatePreferences);
  const addDomainRule = useIdePreferencesStore((s) => s.addDomainRule);
  const removeDomainRule = useIdePreferencesStore((s) => s.removeDomainRule);
  const [networkSyncedMain, setNetworkSyncedMain] = useState(false);

  const [allowInput, setAllowInput] = useState('');
  const [denyInput, setDenyInput] = useState('');
  const [ruleError, setRuleError] = useState<string | null>(null);

  // Sync authoritative main-process network policy on mount
  useEffect(() => {
    const extApi = (window as any).agApi?.extensions;
    if (!extApi?.getNetworkPolicy) return;
    void extApi
      .getNetworkPolicy()
      .then((pol: { allowRules?: string[]; denyRules?: string[] }) => {
        if (pol && (Array.isArray(pol.allowRules) || Array.isArray(pol.denyRules))) {
          updatePreferences({
            networkAllowRules: Array.isArray(pol.allowRules) ? pol.allowRules : [],
            networkDenyRules: Array.isArray(pol.denyRules) ? pol.denyRules : [],
          });
          setNetworkSyncedMain(true);
        }
      })
      .catch(() => {});
  }, [updatePreferences]);

  const syncNetworkPolicyToMain = async (allowRules: string[], denyRules: string[]) => {
    const extApi = (window as any).agApi?.extensions;
    if (!extApi?.setNetworkPolicy) return;
    try {
      const saved = await extApi.setNetworkPolicy({ allowRules, denyRules });
      if (saved) {
        updatePreferences({
          networkAllowRules: Array.isArray(saved.allowRules) ? saved.allowRules : allowRules,
          networkDenyRules: Array.isArray(saved.denyRules) ? saved.denyRules : denyRules,
        });
        setNetworkSyncedMain(true);
        if (Array.isArray(saved.rejected) && saved.rejected.length > 0) {
          setRuleError(`Rejected by main-process validator (raw IPs/wildcards prohibited): ${saved.rejected.join(', ')}`);
        }
      }
    } catch (err: any) {
      setRuleError(err?.message || 'Failed to persist network policy in main process.');
    }
  };

  const refreshPolicy = async () => {
    const api = (window as any).agApi?.agent;
    if (!api?.getWorkspacePolicy || !workspaceId || workspaceId === 'default') return;
    setLoading(true);
    try {
      const res = await api.getWorkspacePolicy(workspaceId, activeAgentId || undefined);
      if (res) setPolicy(res);
    } catch {
      // ignore if no workspace open
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refreshPolicy();
  }, [workspaceId, activeAgentId]);

  const applyPreset = async (preset: 'ask' | 'trusted' | 'restricted') => {
    const api = (window as any).agApi?.agent;
    if (!api?.setWorkspaceTrust || !workspaceId || workspaceId === 'default') {
      setStatusMsg('Open a workspace folder to apply main-process execution presets.');
      return;
    }
    try {
      const trustState: AgentProtocol.WorkspaceTrustState =
        preset === 'trusted' ? 'trusted' : preset === 'restricted' ? 'restricted' : 'untrusted';
      await api.setWorkspaceTrust(workspaceId, trustState);
      if (api.setToolPermission) {
        if (preset === 'ask') {
          await api.setToolPermission({ workspaceId, category: 'file_write', rule: 'ask' });
          await api.setToolPermission({ workspaceId, category: 'terminal_execute', rule: 'ask' });
        } else if (preset === 'trusted') {
          await api.setToolPermission({ workspaceId, category: 'file_read', rule: 'allow_workspace' });
          await api.setToolPermission({ workspaceId, category: 'file_write', rule: 'allow_workspace' });
          if (policy?.permissions?.file_delete !== 'deny') {
            await api.setToolPermission({ workspaceId, category: 'file_delete', rule: 'ask' });
          }
          if (policy?.permissions?.terminal_execute !== 'deny') {
            await api.setToolPermission({ workspaceId, category: 'terminal_execute', rule: 'ask' });
          }
        } else if (preset === 'restricted') {
          await api.setToolPermission({ workspaceId, category: 'file_write', rule: 'deny' });
          await api.setToolPermission({ workspaceId, category: 'file_delete', rule: 'deny' });
          await api.setToolPermission({ workspaceId, category: 'terminal_execute', rule: 'deny' });
        }
      }
      await refreshPolicy();
      setStatusMsg(`Applied "${preset}" preset to ExecutionPolicyService.`);
    } catch (err: any) {
      setStatusMsg(err?.message || 'Failed to update execution policy.');
    }
  };

  const handleCategoryChange = async (
    category: AgentProtocol.ToolPermissionCategory,
    rule: AgentProtocol.ToolPermissionRule
  ) => {
    const api = (window as any).agApi?.agent;
    if (!api?.setToolPermission || !workspaceId || workspaceId === 'default') {
      setStatusMsg('Open a workspace folder to update persisted tool permissions.');
      return;
    }
    try {
      await api.setToolPermission({ workspaceId, category, rule, sessionId: rule === 'allow_session' ? activeAgentId || undefined : undefined });
      await refreshPolicy();
      setStatusMsg(`Updated ${category} -> ${rule}`);
    } catch (err: any) {
      setStatusMsg(err?.message || 'Failed to update permission.');
    }
  };

  const handleAddRule = (kind: 'allow' | 'deny') => {
    const raw = kind === 'allow' ? allowInput : denyInput;
    const res = addDomainRule(kind === 'allow' ? 'networkAllowRules' : 'networkDenyRules', raw);
    if (!res.ok) {
      setRuleError(res.error || 'Enter a valid domain or URL.');
      return;
    }
    setRuleError(null);
    if (kind === 'allow') setAllowInput('');
    else setDenyInput('');
    const latest = useIdePreferencesStore.getState().preferences;
    void syncNetworkPolicyToMain(latest.networkAllowRules, latest.networkDenyRules);
  };

  const handleRemoveRule = (kind: 'allow' | 'deny', domain: string) => {
    removeDomainRule(kind === 'allow' ? 'networkAllowRules' : 'networkDenyRules', domain);
    const latest = useIdePreferencesStore.getState().preferences;
    void syncNetworkPolicyToMain(latest.networkAllowRules, latest.networkDenyRules);
  };

  return (
    <div data-testid="settings-general-permissions" className="space-y-6">
      <div className="gt-card p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-semibold">Global Permission Preset</h3>
          </div>
          <span className="gt-pill text-[10px]">
            Workspace Trust:{' '}
            {policy?.trustState || (workspaceId === 'default' ? 'No Workspace' : 'Loading...')}
          </span>
        </div>
        <p className="text-xs text-zinc-400">
          Enforced by the trusted main-process ExecutionPolicyService. Presets never override
          explicit tool denials, workspace restrictions, or Docker isolation boundaries.
        </p>

        <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 14rem), 1fr))" }}>
          {[
            {
              id: 'ask' as const,
              title: 'Ask for Approval',
              desc: 'Prompts before writes, deletions, and terminal commands.',
            },
            {
              id: 'trusted' as const,
              title: 'Controlled Automation',
              desc: 'Allows workspace reads/writes; destructive & shell ops still require approval.',
            },
            {
              id: 'restricted' as const,
              title: 'Restricted / Read-Only',
              desc: 'Blocks writes, deletions, and process execution.',
            },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              data-testid={`permission-preset-${item.id}`}
              onClick={() => void applyPreset(item.id)}
              disabled={loading}
              className="text-left p-3.5 rounded-xl border border-zinc-800 bg-zinc-900/60 hover:border-cyan-500/40 hover:bg-zinc-900 transition-colors space-y-1"
            >
              <div className="text-xs font-semibold text-zinc-100">{item.title}</div>
              <div className="text-[11px] text-zinc-400 leading-relaxed">{item.desc}</div>
            </button>
          ))}
        </div>

        {statusMsg && (
          <div className="text-[11px] text-cyan-300 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>{statusMsg}</span>
          </div>
        )}
      </div>

      <div className="gt-card p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Tool Permissions</h3>
          <span className="text-[11px] text-zinc-500">
            {workspaceId === 'default' ? 'Open a workspace to customize' : 'Enforced per workspace'}
          </span>
        </div>
        <div className="divide-y divide-zinc-800/70">
          {TOOL_CATEGORY_META.map((row) => {
            const currentRule: AgentProtocol.ToolPermissionRule =
              policy?.sessionGrants?.[row.category] === 'allow_session'
                ? 'allow_session'
                : policy?.permissions?.[row.category] || 'ask';
            return (
              <div key={row.category} className="py-2.5 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-zinc-100 flex items-center gap-1.5">
                    <span>{row.label}</span>
                    {row.destructive && (
                      <span className="px-1.5 py-0.5 rounded-full text-[9px] bg-amber-500/15 text-amber-300 border border-amber-500/30">
                        High Risk
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-zinc-400">{row.desc}</div>
                  <div className="text-[10px] text-zinc-500">Session grants expire with this agent run. Workspace grants persist for this canonical workspace. Destructive actions always ask.</div>
                </div>
                <select
                  aria-label={`${row.label} permission`}
                  data-testid={`tool-perm-${row.category}`}
                  value={currentRule}
                  onChange={(e) =>
                    void handleCategoryChange(
                      row.category,
                      e.target.value as AgentProtocol.ToolPermissionRule
                    )
                  }
                  className="bg-zinc-900 border border-zinc-700 rounded-lg px-2.5 py-1 text-xs text-zinc-100 focus:border-cyan-400 outline-none shrink-0"
                >
                  <option value="ask">Ask every time</option>
                  <option value="allow_session" disabled={!activeAgentId || row.destructive || row.category === 'network_access'}>Allow for this session</option>
                  <option value="allow_workspace" disabled={row.category === 'network_access'}>Allow for workspace</option>
                  <option value="deny">Deny</option>
                </select>
              </div>
            );
          })}
        </div>
      </div>

      <div className="gt-card p-5 space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Globe className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-semibold">Network Access Rules</h3>
          </div>
          <span
            data-testid="network-policy-enforcement-badge"
            className="px-2 py-0.5 rounded-full text-[10px] border bg-emerald-500/10 border-emerald-500/30 text-emerald-300"
          >
            {networkSyncedMain ? 'Enforced in Main Process (EgressGuard)' : 'Main-Process Egress Policy'}
          </span>
        </div>
        <p className="text-xs text-zinc-400">
          Validated and persisted in the Electron main process (ExtensionEgressGuard). Deny rules
          always take precedence over allow rules and immediately abort active egress; raw IPs and
          wildcards are rejected.
        </p>

        {ruleError && (
          <div className="text-xs text-amber-300 flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>{ruleError}</span>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-2">
            <div className="text-xs font-medium text-emerald-300">Allowed Domains</div>
            <div className="flex gap-1.5">
              <input
                type="text"
                data-testid="network-allow-input"
                value={allowInput}
                onChange={(e) => setAllowInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAddRule('allow')}
                placeholder="e.g. docs.github.com"
                className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-cyan-500"
              />
              <button
                type="button"
                data-testid="network-allow-add-btn"
                onClick={() => handleAddRule('allow')}
                className="shrink-0 px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-200 text-xs flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                Add
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {preferences.networkAllowRules.length === 0 && (
                <span className="text-[11px] text-zinc-500">No explicit allow rules.</span>
              )}
              {preferences.networkAllowRules.map((domain) => (
                <span
                  key={domain}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-950/60 border border-emerald-500/30 text-emerald-200 text-[11px] font-mono"
                >
                  {domain}
                  <button
                    type="button"
                    onClick={() => handleRemoveRule('allow', domain)}
                    aria-label={`Remove ${domain}`}
                    className="hover:text-white"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-red-300">Denied Domains</div>
            <div className="flex gap-1.5">
              <input
                type="text"
                data-testid="network-deny-input"
                value={denyInput}
                onChange={(e) => setDenyInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAddRule('deny')}
                placeholder="e.g. internal.local"
                className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-red-500"
              />
              <button
                type="button"
                data-testid="network-deny-add-btn"
                onClick={() => handleAddRule('deny')}
                className="shrink-0 px-2.5 py-1.5 rounded-lg bg-red-600/20 hover:bg-red-600/30 border border-red-500/30 text-red-200 text-xs flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                Deny
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {preferences.networkDenyRules.length === 0 && (
                <span className="text-[11px] text-zinc-500">No explicit deny rules.</span>
              )}
              {preferences.networkDenyRules.map((domain) => (
                <span
                  key={domain}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-950/60 border border-red-500/30 text-red-200 text-[11px] font-mono"
                >
                  {domain}
                  <button
                    type="button"
                    onClick={() => handleRemoveRule('deny', domain)}
                    aria-label={`Remove ${domain}`}
                    className="hover:text-white"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export const InputBoxSettingsSection: React.FC = () => {
  const preferences = useIdePreferencesStore((s) => s.preferences);
  const updatePreferences = useIdePreferencesStore((s) => s.updatePreferences);

  return (
    <div data-testid="settings-input-box" className="space-y-5">
      <div className="gt-card p-5 space-y-4">
        <div className="flex items-center gap-2">
          <MessageSquare className="w-4 h-4 text-cyan-400" />
          <h3 className="text-sm font-semibold">Queued Messages</h3>
        </div>
        <p className="text-xs text-zinc-400">
          The agent composer stays active while a task runs. Follow-up prompts are safely queued
          and never discarded if a run fails or is cancelled.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-200">Delivery Mode</label>
            <select
              data-testid="setting-queue-delivery"
              value={preferences.queueDeliveryMode}
              onChange={(e) =>
                updatePreferences({ queueDeliveryMode: e.target.value as QueueDeliveryMode })
              }
              className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 outline-none focus:border-cyan-400"
            >
              <option value="auto">Auto-deliver when current run completes</option>
              <option value="manual">Manual — hold until I click Send Next</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-200">Queued Batching</label>
            <select
              data-testid="setting-queue-combine"
              value={preferences.queueCombineMode}
              onChange={(e) =>
                updatePreferences({ queueCombineMode: e.target.value as QueueCombineMode })
              }
              className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 outline-none focus:border-cyan-400"
            >
              <option value="individual">Send queued messages one by one</option>
              <option value="combined">Combine queued messages into one turn</option>
            </select>
          </div>
        </div>
      </div>

      <div className="gt-card p-5 space-y-3">
        <h3 className="text-sm font-semibold">Send Shortcut</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {(
            [
              {
                id: 'enter' as SendShortcutMode,
                title: 'Enter to send',
                desc: 'Press Enter to send or queue; Shift+Enter inserts a newline.',
              },
              {
                id: 'ctrl_enter' as SendShortcutMode,
                title: 'Ctrl+Enter to send',
                desc: 'Press Ctrl+Enter (or Cmd+Enter) to send; Enter inserts a newline.',
              },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              data-testid={`setting-send-shortcut-${opt.id}`}
              onClick={() => updatePreferences({ sendShortcut: opt.id })}
              className={`text-left p-3.5 rounded-xl border transition-colors ${
                preferences.sendShortcut === opt.id
                  ? 'border-cyan-400/70 bg-cyan-500/10 text-zinc-100'
                  : 'border-zinc-800 bg-zinc-900/50 text-zinc-300 hover:border-zinc-700'
              }`}
            >
              <div className="text-xs font-semibold">{opt.title}</div>
              <div className="text-[11px] text-zinc-400 mt-0.5">{opt.desc}</div>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};

export const AppearanceSettingsSection: React.FC = () => {
  const preferences = useIdePreferencesStore((s) => s.preferences);
  const updatePreferences = useIdePreferencesStore((s) => s.updatePreferences);

  return (
    <div data-testid="settings-appearance" className="space-y-5">
      <div className="gt-card p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Sliders className="w-4 h-4 text-cyan-400" />
          <h3 className="text-sm font-semibold">Conversation Layout</h3>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-200">
              Conversation Steps Density
            </label>
            <select
              data-testid="setting-conversation-density"
              value={preferences.conversationDensity}
              onChange={(e) =>
                updatePreferences({
                  conversationDensity: e.target.value as ConversationDensity,
                })
              }
              className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 outline-none focus:border-cyan-400"
            >
              <option value="compact">Compact — denser spacing for long runs</option>
              <option value="balanced">Balanced — default comfortable spacing</option>
              <option value="detailed">Detailed — generous spacing &amp; larger text</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-200">Conversation Width</label>
            <select
              data-testid="setting-conversation-width"
              value={preferences.conversationWidth}
              onChange={(e) =>
                updatePreferences({
                  conversationWidth: e.target.value as ConversationWidth,
                })
              }
              className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 outline-none focus:border-cyan-400"
            >
              <option value="standard">Standard (readable column)</option>
              <option value="wide">Wide (expanded code &amp; diffs)</option>
              <option value="full">Full Width (edge-to-edge)</option>
            </select>
          </div>
        </div>
      </div>

      <div className="gt-card p-5">
        <label className="flex items-center justify-between gap-4 cursor-pointer">
          <div>
            <div className="text-sm font-semibold text-zinc-100">Screen Reader Mode</div>
            <div className="text-xs text-zinc-400 mt-0.5">
              Enables polite ARIA live-region announcements for agent completion, failures,
              approvals, and queued messages.
            </div>
          </div>
          <input
            type="checkbox"
            data-testid="setting-screen-reader-mode"
            checked={preferences.screenReaderMode}
            onChange={(e) => updatePreferences({ screenReaderMode: e.target.checked })}
            className="w-4 h-4 accent-cyan-400"
          />
        </label>
      </div>
    </div>
  );
};

export const NotificationsAndSoundSection: React.FC = () => {
  const { preferences: notifPrefs, setPreference } = useNotificationPreferencesStore();
  const idePrefs = useIdePreferencesStore((s) => s.preferences);
  const updatePreferences = useIdePreferencesStore((s) => s.updatePreferences);

  const rows: Array<{
    key: 'agentTaskComplete' | 'agentTaskFailed' | 'providerAuthOrQuota' | 'backgroundTaskStatus';
    label: string;
    desc: string;
  }> = [
    {
      key: 'agentTaskComplete',
      label: 'Agent task completion',
      desc: 'Notify when an autonomous agent run finishes.',
    },
    {
      key: 'agentTaskFailed',
      label: 'Agent task failure or interruption',
      desc: 'Notify when a run fails or stops unexpectedly.',
    },
    {
      key: 'providerAuthOrQuota',
      label: 'Provider authentication or quota errors',
      desc: 'Notify on expired OAuth sessions or rate-limit errors.',
    },
    {
      key: 'backgroundTaskStatus',
      label: 'Background task status',
      desc: 'Notify when workspace tasks succeed or fail.',
    },
  ];

  return (
    <div data-testid="settings-notifications-sound" className="space-y-5">
      <div className="gt-card p-5 space-y-3">
        <h3 className="text-sm font-semibold">Notification Alerts</h3>
        <div className="flex items-center justify-between py-2 border-b border-zinc-800/70">
          <div>
            <div className="text-xs font-medium text-zinc-100 flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 text-amber-400" />
              Approval required (Security-critical)
            </div>
            <div className="text-[11px] text-zinc-400">
              Always enabled — cannot be suppressed.
            </div>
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
            className="flex items-center justify-between py-2 border-b border-zinc-800/70 last:border-b-0 cursor-pointer"
          >
            <div>
              <div className="text-xs font-medium text-zinc-100">{row.label}</div>
              <div className="text-[11px] text-zinc-400">{row.desc}</div>
            </div>
            <input
              type="checkbox"
              checked={notifPrefs[row.key]}
              onChange={(e) => setPreference(row.key, e.target.checked)}
              aria-label={row.label}
              className="w-4 h-4 accent-cyan-400"
            />
          </label>
        ))}
      </div>

      <div className="gt-card p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {idePrefs.soundEnabled ? (
              <Volume2 className="w-4 h-4 text-cyan-400" />
            ) : (
              <VolumeX className="w-4 h-4 text-zinc-500" />
            )}
            <h3 className="text-sm font-semibold">Local Sound Effects</h3>
          </div>
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <span className="text-zinc-400">{idePrefs.soundEnabled ? 'Enabled' : 'Muted'}</span>
            <input
              type="checkbox"
              data-testid="setting-sound-enabled"
              checked={idePrefs.soundEnabled}
              onChange={(e) => updatePreferences({ soundEnabled: e.target.checked })}
              className="w-4 h-4 accent-cyan-400"
            />
          </label>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-zinc-300">Volume</span>
            <span className="font-mono text-zinc-400">{Math.round(idePrefs.soundVolume)}%</span>
          </div>
          <input
            type="range"
            data-testid="setting-sound-volume"
            min={0}
            max={100}
            value={Math.round(idePrefs.soundVolume)}
            onChange={(e) => updatePreferences({ soundVolume: Number(e.target.value) })}
            className="w-full accent-cyan-400"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="setting-sound-test-complete"
            onClick={() => playAgentSound('test', idePrefs.soundVolume)}
            className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-100 border border-zinc-700"
          >
            Preview Complete Tone
          </button>
          <button
            type="button"
            onClick={() => playAgentSound('approval', idePrefs.soundVolume)}
            className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-100 border border-zinc-700"
          >
            Preview Approval Tone
          </button>
          <button
            type="button"
            onClick={() => playAgentSound('error', idePrefs.soundVolume)}
            className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-100 border border-zinc-700"
          >
            Preview Error Tone
          </button>
        </div>
      </div>
    </div>
  );
};

export const ModelsAndUsageSection: React.FC = () => {
  const providerConnections = useModelStore((s) => s.providerConnections);
  const localSnapshot = useModelStore((s) => s.localSnapshot);
  const preferences = useIdePreferencesStore((s) => s.preferences);
  const updatePreferences = useIdePreferencesStore((s) => s.updatePreferences);

  const allModels: Array<{ id: string; label: string; provider: string }> = [];
  for (const conn of providerConnections) {
    if (conn.status === 'connected') {
      for (const m of conn.availableModels || []) {
        allModels.push({ id: m, label: `${m} (${conn.providerType})`, provider: conn.providerType });
      }
    }
  }
  for (const lm of localSnapshot?.models || []) {
    if (lm.entry?.id) {
      allModels.push({
        id: lm.entry.id,
        label: `${lm.entry.name || lm.entry.id} (Local GGUF)`,
        provider: 'local',
      });
    }
  }

  const providerCards: Array<{
    type: 'gemini' | 'anthropic' | 'openai';
    name: string;
  }> = [
    { type: 'gemini', name: 'Google Gemini' },
    { type: 'anthropic', name: 'Anthropic Claude' },
    { type: 'openai', name: 'OpenAI GPT' },
  ];

  return (
    <div data-testid="settings-models-usage" className="space-y-5">
      <div className="gt-card p-5 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-cyan-400" />
            <h3 className="text-sm font-semibold">Plan &amp; Credits</h3>
          </div>
          <span className="gt-pill text-[10px]">BYO Provider / Local Desktop</span>
        </div>
        <p className="text-xs text-zinc-400">
          Gravitron connects directly to your own authorized provider accounts (Google OAuth,
          developer API keys, or local GGUF models). Managed credit overage billing is{' '}
          <strong className="text-zinc-200">not available for this account/provider</strong>.
        </p>
      </div>

      <div className="gt-card p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Cpu className="w-4 h-4 text-cyan-400" />
          <h3 className="text-sm font-semibold">Role-Based Model Routing</h3>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-200">Orchestrator Model</label>
            <p className="text-[11px] text-zinc-500">
              Used for planning, decomposition, and multi-agent coordination.
            </p>
            <select
              data-testid="setting-orchestrator-model"
              value={preferences.orchestratorModel}
              onChange={(e) => updatePreferences({ orchestratorModel: e.target.value })}
              className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 outline-none focus:border-cyan-400"
            >
              <option value="">Use active chat model (default)</option>
              {allModels.map((m) => (
                <option key={`orch-${m.provider}-${m.id}`} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-zinc-200">Executor Model</label>
            <p className="text-[11px] text-zinc-500">
              Used for direct file edits, tool calls, and verification runs.
            </p>
            <select
              data-testid="setting-executor-model"
              value={preferences.executorModel}
              onChange={(e) => updatePreferences({ executorModel: e.target.value })}
              className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 outline-none focus:border-cyan-400"
            >
              <option value="">Use active chat model (default)</option>
              {allModels.map((m) => (
                <option key={`exec-${m.provider}-${m.id}`} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      <div className="gt-card p-5 space-y-3">
        <h3 className="text-sm font-semibold">Provider Quota Availability</h3>
        <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 14rem), 1fr))" }}>
          {providerCards.map((p) => {
            const conn = providerConnections.find((c) => c.providerType === p.type);
            const connected = conn?.status === 'connected';
            return (
              <div
                key={p.type}
                data-testid={`provider-quota-card-${p.type}`}
                className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3.5 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-zinc-100">{p.name}</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] border ${
                      connected
                        ? 'bg-emerald-950/60 border-emerald-500/30 text-emerald-300'
                        : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                    }`}
                  >
                    {connected ? 'Connected' : 'Not connected'}
                  </span>
                </div>
                <div className="text-[11px] text-zinc-400">
                  {connected
                    ? conn?.usage?.summaryText ||
                      (conn?.usage?.quotaGroups?.length
                        ? `${conn.usage.quotaGroups.length} live quota limit(s) synced.`
                        : 'Live usage percentage not exposed by provider API.')
                    : 'Connect provider in AI Assistant settings to discover authorized models.'}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export const BrowserSettingsSection: React.FC = () => {
  const preferences = useIdePreferencesStore((s) => s.preferences);
  const updatePreferences = useIdePreferencesStore((s) => s.updatePreferences);
  const addDomainRule = useIdePreferencesStore((s) => s.addDomainRule);
  const removeDomainRule = useIdePreferencesStore((s) => s.removeDomainRule);

  const [allowInput, setAllowInput] = useState('');
  const [denyInput, setDenyInput] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const handleAdd = (kind: 'allow' | 'deny') => {
    const res = addDomainRule(
      kind === 'allow' ? 'browserAllowedDomains' : 'browserDeniedDomains',
      kind === 'allow' ? allowInput : denyInput
    );
    if (!res.ok) {
      setErr(res.error || 'Enter a valid hostname or URL.');
      return;
    }
    setErr(null);
    if (kind === 'allow') setAllowInput('');
    else setDenyInput('');
  };

  return (
    <div data-testid="settings-browser" className="space-y-5">
      <div
        data-testid="browser-not-enforced-banner"
        className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-200 flex items-start gap-2.5"
      >
        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <div>
          <div className="font-semibold">Saved Preferences Only — Not Enforced</div>
          <div className="text-[11px] opacity-90 mt-0.5">
            Gravitron IDE does not currently run a main-process browser-navigation automation
            service. These browser JS and domain rules are stored as user preferences for future
            integration and do <strong>not</strong> act as an active runtime security boundary.
          </div>
        </div>
      </div>

      <div className="gt-card p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Globe className="w-4 h-4 text-cyan-400" />
          <h3 className="text-sm font-semibold">Browser Subagent Policy</h3>
        </div>
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-zinc-200">
            Page JavaScript Execution Policy
          </label>
          <select
            data-testid="setting-browser-js-policy"
            value={preferences.browserJsPolicy}
            onChange={(e) =>
              updatePreferences({ browserJsPolicy: e.target.value as BrowserJsPolicy })
            }
            className="w-full max-w-md bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-2 text-xs text-zinc-100 outline-none focus:border-cyan-400"
          >
            <option value="disabled">Disabled — never execute arbitrary page scripts</option>
            <option value="ask">Ask every time — require explicit approval</option>
            <option value="allowed">Allowed — permit on allowed domains only</option>
          </select>
        </div>
        <p className="text-[11px] text-zinc-400">
          Browser automation requires a local Chromium/Chrome runtime when invoked. Denied
          domains always block navigation even when JS execution is enabled.
        </p>
      </div>

      <div className="gt-card p-5 space-y-4">
        <h3 className="text-sm font-semibold">Browser Domain Rules</h3>
        {err && <div className="text-xs text-amber-300">{err}</div>}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-2">
            <div className="text-xs font-medium text-emerald-300">Allowed Domains</div>
            <div className="flex gap-1.5">
              <input
                type="text"
                data-testid="browser-allow-input"
                value={allowInput}
                onChange={(e) => setAllowInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAdd('allow')}
                placeholder="e.g. localhost"
                className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-cyan-500"
              />
              <button
                type="button"
                data-testid="browser-allow-add-btn"
                onClick={() => handleAdd('allow')}
                className="shrink-0 px-2.5 py-1.5 rounded-lg bg-emerald-600/20 border border-emerald-500/30 text-emerald-200 text-xs"
              >
                Add
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {preferences.browserAllowedDomains.map((d) => (
                <span
                  key={d}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-950/60 border border-emerald-500/30 text-emerald-200 text-[11px] font-mono"
                >
                  {d}
                  <button
                    type="button"
                    onClick={() => removeDomainRule('browserAllowedDomains', d)}
                    aria-label={`Remove ${d}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-red-300">Denied Domains</div>
            <div className="flex gap-1.5">
              <input
                type="text"
                data-testid="browser-deny-input"
                value={denyInput}
                onChange={(e) => setDenyInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleAdd('deny')}
                placeholder="e.g. metadata.google.internal"
                className="flex-1 min-w-0 bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-red-500"
              />
              <button
                type="button"
                data-testid="browser-deny-add-btn"
                onClick={() => handleAdd('deny')}
                className="shrink-0 px-2.5 py-1.5 rounded-lg bg-red-600/20 border border-red-500/30 text-red-200 text-xs"
              >
                Deny
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {preferences.browserDeniedDomains.map((d) => (
                <span
                  key={d}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-950/60 border border-red-500/30 text-red-200 text-[11px] font-mono"
                >
                  {d}
                  <button
                    type="button"
                    onClick={() => removeDomainRule('browserDeniedDomains', d)}
                    aria-label={`Remove ${d}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
