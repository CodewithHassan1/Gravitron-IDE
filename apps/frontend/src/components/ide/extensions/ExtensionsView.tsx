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
  runningCount: number;
}

interface RegistryExtension {
  namespace: string; name: string; version: string; displayName: string; description: string;
  categories: string[]; tags: string[]; icon?: string; downloadCount?: number; averageRating?: number;
  timestamp?: string; homepage?: string; license?: string; files?: Record<string, string>;
  extensionId: string; detailUrl: string; cached?: boolean;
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
        Running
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
        Isolation unavailable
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
  const [hostStatus, setHostStatus] = useState<HostStatus | null>(null);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [domainDraft, setDomainDraft] = useState<string>('');
  const [lastCommandOutput, setLastCommandOutput] = useState<CommandOutputState | null>(null);
  const [marketplaceTab, setMarketplaceTab] = useState<'discover' | 'installed'>('discover');
  const [registryResults, setRegistryResults] = useState<RegistryExtension[]>([]);
  const [registryTotal, setRegistryTotal] = useState(0);
  const [registryCached, setRegistryCached] = useState(false);
  const [registryLoading, setRegistryLoading] = useState(false);
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [registryOffset, setRegistryOffset] = useState(0);
  const [registrySort, setRegistrySort] = useState<'relevance' | 'downloadCount' | 'timestamp'>('downloadCount');
  const [registryCategory, setRegistryCategory] = useState('');
  const [registryDetail, setRegistryDetail] = useState<RegistryExtension | null>(null);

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
          setNotice(`Command "${command}" completed (${res.durationMs}ms).`);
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
        marketplaceTab === 'installed' && extApi.getHostStatus ? extApi.getHostStatus().catch(() => null) : Promise.resolve(null),
      ]);
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      if (status) setHostStatus(status);
      syncCommandContributions(list);
    } catch (err: any) {
      setError(err?.message || 'Failed to load extensions.');
    } finally {
      setLoading(false);
    }
  }, [extApi, marketplaceTab, syncCommandContributions]);

  const refreshMarketplace = useCallback(async (offset = 0, force = false) => {
    if (!extApi?.marketplaceSearch) return;
    setRegistryLoading(true); setRegistryError(null);
    try {
      const result = await extApi.marketplaceSearch({ query, category: registryCategory || undefined, sortBy: query.trim() ? 'relevance' : registrySort, offset, size: 20, refresh: force });
      setRegistryResults(Array.isArray(result?.extensions) ? result.extensions : []);
      setRegistryTotal(Number(result?.totalSize) || 0); setRegistryOffset(offset); setRegistryCached(Boolean(result?.cached));
    } catch (err: any) {
      setRegistryError(err?.message || 'Open VSX is unavailable. Check your connection and retry.');
      setRegistryResults([]); setRegistryTotal(0);
    } finally { setRegistryLoading(false); }
  }, [extApi, query, registrySort, registryCategory]);

  const openRegistryDetail = useCallback(async (extension: RegistryExtension) => {
    setRegistryDetail(extension); setRegistryError(null);
    if (!extApi?.marketplaceDetail) return;
    try {
      const detail = await extApi.marketplaceDetail(extension.namespace, extension.name);
      if (detail?.extensionId === extension.extensionId) setRegistryDetail(detail);
    } catch (err: any) {
      setRegistryError(err?.message || 'Could not load current extension details.');
    }
  }, [extApi]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (activeTab !== 'extensions' || marketplaceTab !== 'discover') return;
    const timer = setTimeout(() => void refreshMarketplace(0), 300);
    return () => clearTimeout(timer);
  }, [activeTab, marketplaceTab, refreshMarketplace]);

  useEffect(() => {
    if (activeTab === 'extensions' && marketplaceTab === 'installed') void refresh();
  }, [activeTab, marketplaceTab, refresh]);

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
        setNotice(`Started ${ext.displayName}.`);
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
      <div className="flex items-center gap-1 px-2.5 pt-2 shrink-0">
        {(['discover', 'installed'] as const).map((tab) => (
          <button key={tab} type="button" onClick={() => setMarketplaceTab(tab)}
            className={cn('px-3 py-1.5 rounded-md capitalize text-[11px] border transition-colors', marketplaceTab === tab ? 'bg-sky-500/15 text-sky-200 border-sky-400/30' : 'border-transparent text-muted-foreground hover:bg-muted/50')}>
            {tab}{tab === 'installed' ? ` (${extensions.length})` : ''}
          </button>
        ))}
        <span className="ml-auto text-[10px] text-muted-foreground">Open VSX Registry</span>
      </div>
      {/* Header */}
      <div className="p-2.5 border-b border-border flex flex-col gap-2 shrink-0">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder={marketplaceTab === 'discover' ? 'Search Open VSX extensions...' : 'Filter installed extensions...'}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full pl-7 pr-2 py-1 rounded bg-background border border-border text-xs outline-none focus:border-[#00f0ff]"
            />
          </div>
          {marketplaceTab === 'discover' && <>
            <select aria-label="Sort marketplace results" value={registrySort} onChange={(event) => setRegistrySort(event.target.value as typeof registrySort)} className="px-2 py-1 rounded bg-background border border-border text-[10px] text-foreground">
              <option value="downloadCount">Popular</option><option value="timestamp">Recently published</option><option value="relevance">Relevance</option>
            </select>
            <select aria-label="Filter marketplace category" value={registryCategory} onChange={(event) => setRegistryCategory(event.target.value)} className="px-2 py-1 rounded bg-background border border-border text-[10px] text-foreground">
              <option value="">All categories</option>{Array.from(new Set(registryResults.flatMap((item) => item.categories))).sort().map((category) => <option key={category} value={category}>{category}</option>)}
            </select>
          </>}
          {marketplaceTab === 'installed' && <button
            type="button"
            title="Install extension from local folder"
            onClick={() => void handleInstallFromFolder()}
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#0055ff] hover:bg-[#1a66ff] text-white font-medium shrink-0"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            <span>Install</span>
          </button>}
          <button
            type="button"
            title="Refresh extensions"
            onClick={() => marketplaceTab === 'discover' ? void refreshMarketplace(0, true) : void refresh()}
            className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground shrink-0"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
          </button>
        </div>

        {marketplaceTab === 'installed' && !hostStatus?.available && (
          <div role="status" className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-2 flex items-center justify-between gap-2">
            <span>Extension host unavailable. Installed extensions cannot be started right now.</span>
            <button type="button" onClick={() => void refresh()} className="underline underline-offset-2 shrink-0">Retry</button>
          </div>
        )}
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

      {marketplaceTab === 'discover' ? (
      <>
      <div data-testid="marketplace-list" className="flex-1 overflow-y-auto divide-y divide-border/50">
        {registryLoading && registryResults.length === 0 ? <div className="p-6 text-center text-muted-foreground">Loading Open VSX catalogue…</div> : null}
        {registryError && <div role="alert" className="p-4 text-center text-amber-200">{registryError}</div>}
        {!registryLoading && !registryError && registryResults.length === 0 && <div className="p-6 text-center text-muted-foreground">No extensions found. Try another search.</div>}
        {registryResults.map((extension) => {
          const installed = extensions.find((item) => item.id.toLowerCase() === extension.extensionId.toLowerCase());
          return <button key={extension.extensionId} type="button" onClick={() => void openRegistryDetail(extension)}
            className="w-full text-left p-3 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400">
            <div className="flex gap-3">
              <div className="w-9 h-9 rounded-md bg-sky-500/10 text-sky-300 flex items-center justify-center shrink-0"><Blocks className="w-4 h-4" /></div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2"><span className="font-semibold text-foreground truncate">{extension.displayName}</span><span className="text-[10px] text-muted-foreground">v{extension.version}</span>{installed && <span className="text-[9px] text-emerald-300 border border-emerald-500/25 rounded px-1">Installed</span>}</div>
                <div className="text-[10px] text-muted-foreground">{extension.namespace} · {extension.extensionId}</div>
                <p className="text-[11px] text-zinc-400 mt-1 line-clamp-2">{extension.description || 'No description provided by publisher.'}</p>
                <div className="flex gap-2 mt-1 text-[9px] text-muted-foreground">{extension.downloadCount !== undefined && <span>{extension.downloadCount.toLocaleString()} downloads</span>}{extension.averageRating !== undefined && <span>★ {extension.averageRating.toFixed(1)}</span>}{extension.categories.slice(0, 2).map((category) => <span key={category} className="rounded bg-muted px-1">{category}</span>)}</div>
              </div>
            </div>
          </button>;
        })}
      </div>
      {registryDetail && <div className="border-t border-border bg-background/95 p-3 max-h-64 overflow-y-auto shrink-0" data-testid="marketplace-detail">
        <div className="flex items-start justify-between gap-2"><div><h3 className="font-semibold text-foreground">{registryDetail.displayName}</h3><div className="text-[10px] text-muted-foreground">{registryDetail.extensionId} · v{registryDetail.version}</div></div><button type="button" onClick={() => setRegistryDetail(null)} className="text-muted-foreground hover:text-foreground" aria-label="Close extension details">×</button></div>
        <p className="text-[11px] text-zinc-300 mt-2 whitespace-pre-wrap">{registryDetail.description || 'No description provided.'}</p>
        <p className="text-[10px] text-amber-200 mt-2">Compatibility with Gravitron API v1 has not been assessed. Marketplace extensions are browseable; installation is unavailable until package validation and compatibility checks are implemented.</p>
        <div className="flex flex-wrap gap-2 text-[10px] text-muted-foreground mt-2">{registryDetail.license && <span>License: {registryDetail.license}</span>}{registryDetail.categories.map((category) => <span key={category} className="rounded bg-muted px-1.5 py-0.5">{category}</span>)}</div>
        <a href={registryDetail.detailUrl} target="_blank" rel="noreferrer" className="inline-block mt-2 text-[10px] text-sky-300 hover:underline">View on Open VSX</a>
      </div>}
      <div className="flex items-center justify-between px-3 py-2 border-t border-border text-[10px] text-muted-foreground shrink-0">
        <span>{registryCached ? 'Cached catalogue results' : 'Live registry results'} · {registryTotal.toLocaleString()} total</span>
        <div className="flex items-center gap-2"><button type="button" disabled={registryOffset === 0 || registryLoading} onClick={() => void refreshMarketplace(Math.max(0, registryOffset - 20))} className="px-2 py-1 rounded border border-border disabled:opacity-40">Previous</button><span>{Math.floor(registryOffset / 20) + 1}</span><button type="button" disabled={registryOffset + 20 >= registryTotal || registryLoading} onClick={() => void refreshMarketplace(registryOffset + 20)} className="px-2 py-1 rounded border border-border disabled:opacity-40">Next</button></div>
      </div>
      </>
      ) : (
      <>
      {/* Installed extensions */}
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
                            ? 'Start extension in the isolated host'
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
              {selected.runtimeStatus === 'running' ? 'Isolated host active' : 'Isolated host starts when enabled'} · Network: {' '}
              {selected.networkActive
                    ? `approved domains (${(selected.allowedDomains || []).join(', ') || 'none'})`
                    : 'blocked'}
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
                    Network access starts blocked. Approved HTTPS hosts use the main-process egress guard; private addresses and unsafe redirects are blocked.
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
      </>
      )}
    </div>
  );
}
