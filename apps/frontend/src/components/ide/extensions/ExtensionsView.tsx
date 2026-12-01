'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Blocks,
  CheckCircle2,
  FolderPlus,
  Power,
  RefreshCw,
  Search,
  Shield,
  Trash2,
} from 'lucide-react';
import { CommandRegistry } from '../../../lib/registries/CommandRegistry';
import { cn } from '@/lib/utils';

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
  installPath: string;
  enabled: boolean;
  installedAt: number;
  commands: ExtensionCommandContribution[];
  error?: string;
}

export function ExtensionsView() {
  const [extensions, setExtensions] = useState<InstalledExtensionRecord[]>([]);
  const [extensionsDir, setExtensionsDir] = useState('');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const extApi = typeof window !== 'undefined' ? (window as any).agApi?.extensions : null;
  const registeredCmdsRef = React.useRef<Set<string>>(new Set());

  const syncCommandContributions = useCallback((list: InstalledExtensionRecord[]) => {
    const activeCommands = new Set<string>();
    for (const ext of list) {
      if (!ext.enabled || ext.error) continue;
      for (const cmd of ext.commands || []) {
        activeCommands.add(cmd.command);
        registeredCmdsRef.current.add(cmd.command);
        if (!CommandRegistry.getCommand(cmd.command)) {
          CommandRegistry.registerCommand({
            id: cmd.command,
            title: `${ext.displayName}: ${cmd.title}`,
            category: cmd.category || 'Extensions',
            handler: () => {
              setNotice(`Executed extension command "${cmd.command}" (${ext.displayName})`);
            },
          });
        }
      }
    }
    for (const oldCmd of Array.from(registeredCmdsRef.current)) {
      if (!activeCommands.has(oldCmd)) {
        CommandRegistry.unregisterCommand(oldCmd);
        registeredCmdsRef.current.delete(oldCmd);
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!extApi) return;
    setLoading(true);
    setError(null);
    try {
      const res = await extApi.list();
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      setExtensionsDir(res?.extensionsDir || '');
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
        await refresh();
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to install extension.');
    }
  };

  const handleToggle = async (ext: InstalledExtensionRecord) => {
    if (!extApi) return;
    setError(null);
    try {
      const res = await extApi.setEnabled(ext.id, !ext.enabled);
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      syncCommandContributions(list);
    } catch (err: any) {
      setError(err?.message || 'Failed to update extension state.');
    }
  };

  const handleUninstall = async (ext: InstalledExtensionRecord) => {
    if (!extApi) return;
    setError(null);
    try {
      const res = await extApi.uninstall(ext.id);
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      setExtensions(list);
      syncCommandContributions(list);
      if (selectedId === ext.id) setSelectedId(null);
      setNotice(`Uninstalled ${ext.displayName}`);
    } catch (err: any) {
      setError(err?.message || 'Failed to uninstall extension.');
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

        <div className="text-[11px] text-muted-foreground bg-background/60 border border-border/60 rounded px-2 py-1.5">
          Local extension runtime active (<span className="font-mono">{extensionsDir || '~/.gravitron/extensions'}</span>). No remote public marketplace server is configured.
        </div>
      </div>

      {error && (
        <div className="px-2.5 py-2 bg-red-500/10 border-b border-red-500/30 text-red-300 flex items-start gap-1.5 text-[11px] shrink-0">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-red-400" />
          <span className="break-words">{error}</span>
        </div>
      )}
      {notice && (
        <div className="px-2.5 py-1.5 bg-emerald-500/10 border-b border-emerald-500/30 text-emerald-300 text-[11px] shrink-0">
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
              Click <strong>Install</strong> to load a local extension package containing a{' '}
              <code className="font-mono">package.json</code> manifest.
            </p>
          </div>
        ) : (
          filtered.map((ext) => (
            <div
              key={ext.id}
              onClick={() => setSelectedId(ext.id === selectedId ? null : ext.id)}
              className={cn(
                'p-2.5 cursor-pointer hover:bg-muted/40 transition-colors',
                selectedId === ext.id && 'bg-muted/60'
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-foreground truncate">{ext.displayName}</span>
                    <span className="text-[10px] font-mono text-muted-foreground">v{ext.version}</span>
                    {ext.enabled ? (
                      <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                    ) : (
                      <span className="text-[10px] text-zinc-500">(disabled)</span>
                    )}
                  </div>
                  <div className="text-[11px] text-muted-foreground truncate">{ext.publisher}</div>
                  <p className="text-[11px] text-zinc-400 mt-1 line-clamp-2">{ext.description}</p>
                </div>

                <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    title={ext.enabled ? 'Disable extension' : 'Enable extension'}
                    onClick={() => void handleToggle(ext)}
                    className={cn(
                      'p-1 rounded border text-[10px]',
                      ext.enabled
                        ? 'border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/10'
                        : 'border-border text-muted-foreground hover:bg-muted'
                    )}
                  >
                    <Power className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Uninstall extension"
                    onClick={() => void handleUninstall(ext)}
                    className="p-1 rounded border border-border text-muted-foreground hover:text-red-400 hover:bg-red-500/10"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Selected Details & Permissions */}
      {selected && (
        <div className="border-t border-border bg-background/90 p-3 flex flex-col gap-2 max-h-56 overflow-y-auto shrink-0">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-foreground">{selected.displayName}</span>
            <span className="font-mono text-[10px] text-[#00f0ff]">{selected.id}</span>
          </div>
          <div className="text-[11px] text-muted-foreground break-all font-mono">{selected.installPath}</div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <Shield className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="text-[11px] text-muted-foreground">Permissions:</span>
            {selected.permissions.length === 0 ? (
              <span className="text-[11px] text-zinc-400">Declarative only (none)</span>
            ) : (
              selected.permissions.map((p) => (
                <span key={p} className="px-1.5 py-0.5 rounded bg-muted text-[10px] font-mono">
                  {p}
                </span>
              ))
            )}
          </div>
          {selected.commands.length > 0 && (
            <div className="text-[11px]">
              <div className="text-muted-foreground mb-1">Contributed Commands:</div>
              <div className="flex flex-col gap-0.5 font-mono text-[10px] text-zinc-300">
                {selected.commands.map((c) => (
                  <div key={c.command}>
                    {c.command} — {c.title}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
