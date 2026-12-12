'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Blocks,
  CheckCircle2,
  FolderPlus,
  Play,
  Power,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { CommandRegistry } from '../../../lib/registries/CommandRegistry';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { SkillsAndHooksPanel } from './SkillsAndHooksPanel';
import { cn } from '@/lib/utils';

type ExtensionRuntimeStatus =
  | 'stopped'
  | 'running'
  | 'failed'
  | 'unsupported'
  | 'blocked_isolation_unavailable';

interface ExtensionCommandContribution {
  command: string;
  title: string;
  category?: string;
}

interface InstalledExtensionRecord {
  id: string;
  name: string;
  displayName: string;
  publisher: string;
  version: string;
  description: string;
  categories: string[];
  permissions: string[];
  invalidPermissions?: string[];
  unsupportedContributions?: string[];
  apiVersion?: string;
  main?: string;
  installPath: string;
  enabled: boolean;
  installedAt: number;
  commands: ExtensionCommandContribution[];
  registeredCommands: string[];
  runtimeStatus: ExtensionRuntimeStatus;
  backend: 'docker_isolated' | 'windows_appcontainer';
  networkRequested?: boolean;
  networkApproved?: boolean;
  networkActive?: boolean;
  allowedDomains?: string[];
  activatedAt?: number;
  workspaceMounted?: string | null;
  lastError?: string;
  error?: string;
}

interface HostStatus {
  available: boolean;
  backend: 'docker_isolated' | 'windows_appcontainer';
  image: string;
  apiVersion: string;
  dockerVersion?: string;
  reason?: string;
  runningCount: number;
}

interface CommandOutputState {
  extensionId: string;
  command: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
  durationMs: number;
  notifications: Array<{ level: string; message: string }>;
}

function StatusBadge({ ext }: { ext: InstalledExtensionRecord }) {
  if (ext.runtimeStatus === 'running') {
    return (
      <span
        data-testid={`ext-status-${ext.id}`}
        className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] font-medium shrink-0"
      >
        Running (Docker)
      </span>
    );
  }
  if (ext.runtimeStatus === 'unsupported') {
    return (
      <span
        data-testid={`ext-status-${ext.id}`}
        className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[10px] font-medium shrink-0"
      >
        Unsupported
      </span>
    );
  }
  if (ext.runtimeStatus === 'blocked_isolation_unavailable') {
    return (
      <span
        data-testid={`ext-status-${ext.id}`}
        className="px-1.5 py-0.5 rounded bg-red-500/15 border border-red-500/30 text-red-300 text-[10px] font-medium shrink-0"
      >
        Blocked (No Docker)
      </span>
    );
  }
  if (ext.runtimeStatus === 'failed') {
    return (
      <span
        data-testid={`ext-status-${ext.id}`}
        className="px-1.5 py-0.5 rounded bg-red-500/15 border border-red-500/30 text-red-300 text-[10px] font-medium shrink-0"
      >
        Failed
      </span>
    );
  }
  if (!ext.enabled) {
    return (
      <span
        data-testid={`ext-status-${ext.id}`}
        className="px-1.5 py-0.5 rounded bg-zinc-500/15 border border-zinc-500/30 text-zinc-400 text-[10px] font-medium shrink-0"
      >
        Disabled
      </span>
    );
  }
  return (
    <span
      data-testid={`ext-status-${ext.id}`}
      className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 text-[10px] font-medium shrink-0"
    >
      Enabled · Stopped
    </span>
  );
}

export function ExtensionsView() {
  const [extensions, setExtensions] = useState<InstalledExtensionRecord[]>([]);
  const [activeTab, setActiveTab] = useState<'extensions' | 'skills' | 'hooks'>('extensions');
  const [extensionsDir, setExtensionsDir] = useState('');
  const [hostStatus, setHostStatus] = useState<HostStatus | null>(null);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [domainDraft, setDomainDraft] = useState<string>('');
  const [lastCommandOutput, setLastCommandOutput] = useState<CommandOutputState | null>(null);

  const extApi = typeof window !== 'undefined' ? (window as any).agApi?.extensions : null;
  const registeredCmdsRef = React.useRef<Set<string>>(new Set());

  const runExtensionCommand = useCallback(
    async (extId: string, command: string) => {
      if (!extApi?.executeCommand) return;
      setError(null);
      setNotice(null);
      setBusyId(extId);
      try {
        const res = await extApi.executeCommand(extId, command, []);
        setLastCommandOutput({
          extensionId: extId,
          command,
          ok: Boolean(res?.ok),
          result: res?.result,
          error: res?.error,
          code: res?.code,
          durationMs: Number(res?.durationMs || 0),
          notifications: Array.isArray(res?.notifications) ? res.notifications : [],
        });
        if (res?.ok) {
          const backendLabel =
            res.backend === 'windows_appcontainer'
              ? 'Windows AppContainer sandbox'
              : 'Docker host';
          setNotice(`Command "${command}" succeeded in ${backendLabel} (${res.durationMs}ms).`);
        } else {
          setError(`Command "${command}" failed: ${res?.error || 'Unknown error'}`);
        }
        // Refresh list in case the extension crashed during command execution
        const listRes = await extApi.list();
        if (Array.isArray(listRes?.extensions)) {
          setExtensions(listRes.extensions);
        }
      } catch (err: any) {
        setError(err?.message || `Failed to execute command "${command}".`);
      } finally {
        setBusyId(null);
      }
    },
    [extApi]
  );

  const syncCommandContributions = useCallback(
    (list: InstalledExtensionRecord[]) => {
      const activeCommands = new Set<string>();
      for (const ext of list) {
        if (!ext.enabled || ext.runtimeStatus !== 'running') continue;
        const cmds = ext.commands || [];
        for (const cmd of cmds) {
          if (ext.registeredCommands.length > 0 && !ext.registeredCommands.includes(cmd.command)) {
            continue;
          }
          activeCommands.add(cmd.command);
          registeredCmdsRef.current.add(cmd.command);
          if (CommandRegistry.getCommand(cmd.command)) {
            CommandRegistry.unregisterCommand(cmd.command);
          }
          CommandRegistry.registerCommand({
            id: cmd.command,
            title: `${ext.displayName}: ${cmd.title}`,
            category: cmd.category || 'Extensions',
            handler: () => {
              void runExtensionCommand(ext.id, cmd.command);
            },
          });
        }
      }
      for (const oldCmd of Array.from(registeredCmdsRef.current)) {
        if (!activeCommands.has(oldCmd)) {
          CommandRegistry.unregisterCommand(oldCmd);
          registeredCmdsRef.current.delete(oldCmd);
        }
      }
    },
    [runExtensionCommand]
  );

  const refresh = useCallback(async () => {
    if (!extApi) return;
    setLoading(true);
    setError(null);
    try {
      const [res, status] = await Promise.all([
        extApi.list(),
        extApi.getHostStatus ? extApi.getHostStatus().catch(() => null) : Promise.resolve(null),
      ]);
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      setExtensionsDir(res?.extensionsDir || '');
      if (status) setHostStatus(status);
      syncCommandContributions(list);
    } catch (err: any) {
      setError(err?.message || 'Failed to load extensions.');
    } finally {
      setLoading(false);
    }
  }, [extApi, syncCommandContributions]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return extensions;
    return extensions.filter(
      (e) =>
        e.displayName.toLowerCase().includes(q) ||
        e.publisher.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q)
    );
  }, [extensions, query]);

  const selected = extensions.find((e) => e.id === selectedId) || null;

  const handleInstallFromFolder = async () => {
    if (!extApi) return;
    setError(null);
    setNotice(null);
    try {
      const res = await extApi.installFromFolder();
      if (res?.installed) {
        setNotice(`Installed ${res.installed.displayName} v${res.installed.version}`);
        setSelectedId(res.installed.id);
        await refresh();
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to install extension.');
    }
  };

  const handleToggle = async (ext: InstalledExtensionRecord) => {
    if (!extApi) return;
    setError(null);
    setNotice(null);
    setBusyId(ext.id);
    try {
      const res = await extApi.setEnabled(ext.id, !ext.enabled);
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      syncCommandContributions(list);
      setNotice(`${!ext.enabled ? 'Enabled' : 'Disabled'} ${ext.displayName}`);
    } catch (err: any) {
      setError(err?.message || 'Failed to update extension state.');
    } finally {
      setBusyId(null);
    }
  };

  const handleActivate = async (ext: InstalledExtensionRecord) => {
    if (!extApi?.activate) return;
    setError(null);
    setNotice(null);
    setBusyId(ext.id);
    try {
      const activeWs = WorkspaceManager.getActiveWorkspaceId?.() || undefined;
      const res = await extApi.activate(ext.id, activeWs);
      if (res?.ok) {
        setNotice(`Started ${ext.displayName} in Docker-isolated extension host.`);
      } else {
        setError(res?.error || `Failed to start ${ext.displayName}.`);
      }
      await refresh();
    } catch (err: any) {
      setError(err?.message || `Failed to start ${ext.displayName}.`);
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const handleDeactivate = async (ext: InstalledExtensionRecord) => {
    if (!extApi?.deactivate) return;
    setError(null);
    setNotice(null);
    setBusyId(ext.id);
    try {
      const res = await extApi.deactivate(ext.id);
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      syncCommandContributions(list);
      setNotice(`Stopped ${ext.displayName}.`);
      if (extApi.getHostStatus) {
        setHostStatus(await extApi.getHostStatus().catch(() => null));
      }
    } catch (err: any) {
      setError(err?.message || `Failed to stop ${ext.displayName}.`);
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleNetwork = async (ext: InstalledExtensionRecord) => {
    if (!extApi?.setNetworkPermission) return;
    setError(null);
    setNotice(null);
    setBusyId(ext.id);
    try {
      const nextApproved = !ext.networkApproved;
      const parsedDomains = domainDraft
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await extApi.setNetworkPermission(
        ext.id,
        nextApproved,
        nextApproved ? parsedDomains : []
      );
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      syncCommandContributions(list);
      setNotice(
        nextApproved
          ? `Approved main-process egress guard for ${ext.displayName} (container remains --network none; domains: ${parsedDomains.join(', ') || 'none'}).`
          : `Revoked egress access for ${ext.displayName}${res?.restartedOffline ? ' and restarted container offline' : ''} (audited).`
      );
    } catch (err: any) {
      setError(err?.message || 'Failed to update network permission.');
    } finally {
      setBusyId(null);
    }
  };

  const handleUninstall = async (ext: InstalledExtensionRecord) => {
    if (!extApi) return;
    setError(null);
    setNotice(null);
    setBusyId(ext.id);
    try {
      const res = await extApi.uninstall(ext.id);
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      syncCommandContributions(list);
      if (selectedId === ext.id) setSelectedId(null);
      if (lastCommandOutput?.extensionId === ext.id) setLastCommandOutput(null);
      setNotice(`Uninstalled ${ext.displayName}`);
    } catch (err: any) {
      setError(err?.message || 'Failed to uninstall extension.');
    } finally {
      setBusyId(null);
    }
  };

  if (!extApi) {
    return (
      <div className="p-4 text-xs text-muted-foreground">
        Extensions IPC bridge is unavailable in this environment.
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-card text-xs overflow-hidden select-none">
      {/* Sub-view tabs: Extensions | Skills | Hooks */}
      <div className="flex items-center border-b border-border bg-background/60 px-2 pt-1.5 gap-1 shrink-0">
        {(['extensions', 'skills', 'hooks'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            data-testid={`ext-subtab-${tab}`}
            onClick={() => setActiveTab(tab)}
            className={cn(
              'px-2.5 py-1 rounded-t text-[11px] font-medium capitalize border-b-2 transition-colors',
              activeTab === tab
                ? 'border-[#00f0ff] text-foreground bg-card'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            {tab}
          </button>
        ))}
      </div>

      {activeTab !== 'extensions' ? (
        <SkillsAndHooksPanel mode={activeTab} />
      ) : (
      <>
      {/* Header */}
      <div className="p-2.5 border-b border-border flex flex-col gap-2 shrink-0">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Filter installed extensions..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full pl-7 pr-2 py-1 rounded bg-background border border-border text-xs outline-none focus:border-[#00f0ff]"
            />
          </div>
          <button
            type="button"
            title="Install extension from local folder"
            onClick={() => void handleInstallFromFolder()}
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#0055ff] hover:bg-[#1a66ff] text-white font-medium shrink-0"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            <span>Install</span>
          </button>
          <button
            type="button"
            title="Refresh extensions"
            onClick={() => void refresh()}
            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground shrink-0"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
          </button>
        </div>

        <div
          data-testid="extension-host-status"
          className={cn(
            'text-[11px] border rounded-xl px-2.5 py-2 flex items-start justify-between gap-2',
            hostStatus?.available
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
              : 'bg-amber-500/10 border-amber-500/30 text-amber-200'
          )}
        >
          <div className="flex items-start gap-2 min-w-0">
            {hostStatus?.available ? (
              <Shield className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
            ) : (
              <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
            )}
            <div className="min-w-0">
              <div className="font-medium flex items-center gap-1.5 flex-wrap">
                <span>
                  {hostStatus?.available
                    ? hostStatus.backend === 'windows_appcontainer'
                      ? `Windows AppContainer Sandbox Ready (API v${hostStatus.apiVersion})`
                      : `Docker Extension Host Ready (API v${hostStatus.apiVersion})`
                    : 'Isolated Extension Host Unavailable'}
                </span>
                <span
                  data-testid="extension-host-backend-pill"
                  className={cn(
                    'px-1.5 py-0.2 rounded-full text-[9px] border',
                    hostStatus?.available
                      ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                      : 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                  )}
                >
                  {hostStatus?.available
                    ? hostStatus.backend === 'windows_appcontainer'
                      ? 'Windows-Native · No Docker'
                      : 'Docker Isolated'
                    : 'Fail-Closed'}
                </span>
              </div>
              <div className="text-[10px] opacity-85 mt-0.5 leading-relaxed">
                {hostStatus?.available
                  ? hostStatus.backend === 'windows_appcontainer'
                    ? `Local store: ${extensionsDir || '~/.gravitron/extensions'} · OS AppContainer + Job Object sandbox active (Docker optional)`
                    : `Local store: ${extensionsDir || '~/.gravitron/extensions'} · Docker container sandbox active`
                  : hostStatus?.reason &&
                      !/failed to connect to the docker|npipe:|dockerDesktopLinuxEngine|pipe\/docker/i.test(
                        hostStatus.reason
                      )
                    ? hostStatus.reason
                    : 'No verified isolation backend is available. Unsandboxed host execution is intentionally disabled.'}
              </div>
            </div>
          </div>
          {!hostStatus?.available && (
            <button
              type="button"
              data-testid="extension-host-retry-btn"
              onClick={() => void refresh()}
              className="px-2 py-0.5 rounded-full bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-100 text-[10px] font-medium shrink-0"
            >
              Retry
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          data-testid="extensions-error"
          className="px-2.5 py-2 bg-red-500/10 border-b border-red-500/30 text-red-300 flex items-start gap-1.5 text-[11px] shrink-0"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-red-400" />
          <span className="break-words">{error}</span>
        </div>
      )}
      {notice && (
        <div
          data-testid="extensions-notice"
          className="px-2.5 py-1.5 bg-emerald-500/10 border-b border-emerald-500/30 text-emerald-300 text-[11px] shrink-0"
        >
          {notice}
        </div>
      )}

      {/* List */}
      <div className="flex-1 overflow-y-auto divide-y divide-border/50">
        {filtered.length === 0 ? (
          <div className="p-6 text-center flex flex-col items-center gap-2 text-muted-foreground">
            <Blocks className="w-7 h-7 opacity-40" />
            <p className="font-medium text-foreground">No extensions installed</p>
            <p className="text-[11px]">
              Click <strong>Install</strong> to load a local Gravitron API v1 extension folder containing{' '}
              <code className="font-mono">package.json</code>.
            </p>
          </div>
        ) : (
          filtered.map((ext) => {
            const isBusy = busyId === ext.id;
            const canStart =
              ext.enabled &&
              ext.runtimeStatus !== 'running' &&
              ext.runtimeStatus !== 'unsupported' &&
              !ext.error;
            const isRunning = ext.runtimeStatus === 'running';

            return (
              <div
                key={ext.id}
                data-testid={`ext-item-${ext.id}`}
                onClick={() => setSelectedId(ext.id === selectedId ? null : ext.id)}
                className={cn(
                  'p-2.5 cursor-pointer hover:bg-muted/40 transition-colors',
                  selectedId === ext.id && 'bg-muted/60'
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-semibold text-foreground truncate">{ext.displayName}</span>
                      <span className="text-[10px] font-mono text-muted-foreground">v{ext.version}</span>
                      <StatusBadge ext={ext} />
                    </div>
                    <div className="text-[11px] text-muted-foreground truncate">{ext.publisher}</div>
                    <p className="text-[11px] text-zinc-400 mt-1 line-clamp-2">{ext.description}</p>
                    {(ext.error || ext.lastError) && (
                      <div className="mt-1 text-[10px] text-red-300 flex items-start gap-1">
                        <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-red-400" />
                        <span className="break-words">{ext.error || ext.lastError}</span>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                    {isRunning ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        data-testid={`ext-stop-${ext.id}`}
                        title="Stop isolated extension host"
                        onClick={() => void handleDeactivate(ext)}
                        className="p-1 rounded border border-amber-500/40 text-amber-300 hover:bg-amber-500/10 disabled:opacity-40"
                      >
                        <Square className="w-3.5 h-3.5" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy || !canStart}
                        data-testid={`ext-start-${ext.id}`}
                        title={
                          canStart
                            ? 'Start extension in Docker-isolated host'
                            : 'Extension must be enabled and compatible to start'
                        }
                        onClick={() => void handleActivate(ext)}
                        className="p-1 rounded border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-30"
                      >
                        <Play className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      data-testid={`ext-toggle-${ext.id}`}
                      title={ext.enabled ? 'Disable extension' : 'Enable extension'}
                      onClick={() => void handleToggle(ext)}
                      className={cn(
                        'p-1 rounded border text-[10px] disabled:opacity-40',
                        ext.enabled
                          ? 'border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/10'
                          : 'border-border text-muted-foreground hover:bg-muted'
                      )}
                    >
                      <Power className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      data-testid={`ext-uninstall-${ext.id}`}
                      title="Uninstall extension"
                      onClick={() => void handleUninstall(ext)}
                      className="p-1 rounded border border-border text-muted-foreground hover:text-red-400 hover:bg-red-500/10 disabled:opacity-40"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Selected Details, Permissions & Real Command Execution */}
      {selected && (
        <div className="border-t border-border bg-background/90 p-3 flex flex-col gap-2 max-h-72 overflow-y-auto shrink-0">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-foreground truncate">{selected.displayName}</span>
            <span className="font-mono text-[10px] text-[#00f0ff] shrink-0">{selected.id}</span>
          </div>

          <div className="flex items-center gap-2 flex-wrap text-[10px] text-muted-foreground">
            <span>API: {selected.apiVersion || 'missing'}</span>
            <span>·</span>
            <span>
              Backend: Docker Isolated (--network none, read-only rootfs ·{' '}
              {selected.networkActive
                ? `Egress Guard (${(selected.allowedDomains || []).join(', ') || '0 domains'})`
                : 'Egress: Denied'}
              )
            </span>
            {selected.workspaceMounted && (
              <>
                <span>·</span>
                <span className="text-emerald-300">Workspace RO mounted</span>
              </>
            )}
          </div>

          {selected.networkRequested && (
            <div
              data-testid={`ext-network-panel-${selected.id}`}
              className="rounded border border-amber-500/30 bg-amber-500/10 p-2 flex flex-col gap-1.5 text-[10px]"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 text-amber-200">
                  <div className="font-semibold">
                    Audited Egress Guard ({selected.networkApproved ? 'Approved' : 'Default-Deny'})
                  </div>
                  <div className="opacity-85">
                    Container always runs with --network none. Approved HTTPS hostnames route through the main-process guard (private/loopback/metadata IPs &amp; redirects blocked).
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyId === selected.id}
                  data-testid={`ext-network-toggle-${selected.id}`}
                  onClick={() => void handleToggleNetwork(selected)}
                  className={cn(
                    'px-2 py-1 rounded font-medium shrink-0 border',
                    selected.networkApproved
                      ? 'border-red-500/40 bg-red-500/15 text-red-200 hover:bg-red-500/25'
                      : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                  )}
                >
                  {selected.networkApproved ? 'Revoke Egress' : 'Approve Egress'}
                </button>
              </div>
              {!selected.networkApproved ? (
                <input
                  type="text"
                  data-testid={`ext-network-domains-${selected.id}`}
                  value={domainDraft}
                  onChange={(e) => setDomainDraft(e.target.value)}
                  placeholder="Allowed hostnames (comma-separated, e.g. api.github.com)"
                  className="w-full px-2 py-1 rounded bg-background/80 border border-amber-500/30 text-[10px] font-mono text-foreground outline-none"
                />
              ) : (
                <div className="text-[10px] font-mono text-emerald-300">
                  Allowed domains: {(selected.allowedDomains || []).join(', ') || '(none — all denied)'}
                </div>
              )}
            </div>
          )}

          <div className="flex items-center gap-1.5 flex-wrap">
            <Shield className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="text-[11px] text-muted-foreground">Permissions:</span>
            {selected.permissions.length === 0 ? (
              <span className="text-[11px] text-zinc-400">None</span>
            ) : (
              selected.permissions.map((p) => (
                <span key={p} className="px-1.5 py-0.5 rounded bg-muted text-[10px] font-mono">
                  {p}
                </span>
              ))
            )}
          </div>

          {selected.unsupportedContributions && selected.unsupportedContributions.length > 0 && (
            <div className="text-[10px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-2 py-1">
              Unsupported VS Code contributions ignored: {selected.unsupportedContributions.join(', ')}
            </div>
          )}

          {selected.commands.length > 0 && (
            <div className="text-[11px]">
              <div className="text-muted-foreground mb-1 flex items-center gap-1">
                <Terminal className="w-3 h-3" />
                <span>Contributed Commands:</span>
              </div>
              <div className="flex flex-col gap-1">
                {selected.commands.map((c) => {
                  const canRun =
                    selected.enabled &&
                    selected.runtimeStatus === 'running' &&
                    busyId !== selected.id;
                  return (
                    <div
                      key={c.command}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-muted/50 border border-border/50"
                    >
                      <div className="min-w-0 truncate">
                        <span className="font-mono text-[10px] text-zinc-200">{c.command}</span>
                        <span className="text-[10px] text-muted-foreground ml-1.5">{c.title}</span>
                      </div>
                      <button
                        type="button"
                        disabled={!canRun}
                        data-testid={`ext-run-cmd-${c.command}`}
                        onClick={() => void runExtensionCommand(selected.id, c.command)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#0055ff] hover:bg-[#1a66ff] text-white text-[10px] font-medium shrink-0 disabled:opacity-35"
                      >
                        <Play className="w-2.5 h-2.5" />
                        <span>Run</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {lastCommandOutput && lastCommandOutput.extensionId === selected.id && (
            <div
              data-testid="ext-command-output"
              className={cn(
                'rounded border p-2 text-[10px] font-mono whitespace-pre-wrap break-words',
                lastCommandOutput.ok
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                  : 'bg-red-500/10 border-red-500/30 text-red-200'
              )}
            >
              <div className="flex items-center gap-1 font-sans font-semibold mb-1">
                {lastCommandOutput.ok ? (
                  <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                ) : (
                  <AlertCircle className="w-3 h-3 text-red-400" />
                )}
                <span>
                  {lastCommandOutput.command} ({lastCommandOutput.ok ? 'OK' : lastCommandOutput.code || 'ERROR'} ·{' '}
                  {lastCommandOutput.durationMs}ms)
                </span>
              </div>
              {lastCommandOutput.ok
                ? JSON.stringify(lastCommandOutput.result, null, 2)
                : lastCommandOutput.error}
              {lastCommandOutput.notifications.length > 0 && (
                <div className="mt-1 pt-1 border-t border-white/10 text-sky-300">
                  Notifications:{' '}
                  {lastCommandOutput.notifications.map((n) => `[${n.level}] ${n.message}`).join(' | ')}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      </>
      )}
    </div>
  );
}
