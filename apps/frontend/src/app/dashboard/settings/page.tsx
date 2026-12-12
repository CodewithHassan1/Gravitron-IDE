'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { cn } from '@/lib/utils';
import { ArrowLeft, Clock, KeyRound, RefreshCw, ShieldCheck, CheckCircle2, AlertTriangle } from 'lucide-react';
import { AgentSettingsView } from '../../../components/ide/ai/AgentSettingsView';
import { useAuthStore } from '../../../stores/auth';
import { UpdateProtocol } from '@ag/protocol';

export default function SettingsPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const [activeTab, setActiveTab] = useState<'profile' | 'agent' | 'providers' | 'about'>('profile');
  const [updateState, setUpdateState] = useState<UpdateProtocol.UpdateStateSnapshot | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tab = params.get('tab');
      if (tab === 'agent' || tab === 'providers' || tab === 'profile' || tab === 'about') {
        setActiveTab(tab);
      }
      const api = (window as any).agApi?.update;
      if (api) {
        api.getState().then((s: UpdateProtocol.UpdateStateSnapshot) => setUpdateState(s)).catch(() => {});
        const sub = api.onStateChanged?.((next: UpdateProtocol.UpdateStateSnapshot) => setUpdateState(next));
        return () => sub?.dispose?.();
      }
    }
  }, []);

  return (
    <div className="h-full w-full overflow-y-auto">
      <div className="flex p-8 max-w-5xl mx-auto w-full">
        <div className="w-52 border-r border-border pr-6 shrink-0">
        <button
          type="button"
          onClick={() => router.back()}
          className="inline-flex items-center space-x-1.5 text-xs text-muted-foreground hover:text-foreground mb-4 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Workspace</span>
        </button>

        <h2 className="font-semibold text-lg mb-4">Settings</h2>
        <div className="space-y-1.5 text-sm">
          <button
            type="button"
            onClick={() => setActiveTab('profile')}
            className={cn(
              'w-full text-left p-2 rounded-md transition-colors',
              activeTab === 'profile'
                ? 'bg-muted text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            Profile
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('agent')}
            className={cn(
              'w-full text-left p-2 rounded-md transition-colors',
              activeTab === 'agent'
                ? 'bg-muted text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            AI Agent & Timeouts
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('providers')}
            className={cn(
              'w-full text-left p-2 rounded-md transition-colors',
              activeTab === 'providers'
                ? 'bg-muted text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            AI Provider Connections
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('about')}
            className={cn(
              'w-full text-left p-2 rounded-md transition-colors',
              activeTab === 'about'
                ? 'bg-muted text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            About &amp; Updates
          </button>
        </div>
      </div>

      <div className="flex-1 min-w-0 pl-8">
        {activeTab === 'profile' && (
          <div>
            <h3 className="text-xl font-medium mb-6">Gravitron Account Profile</h3>
            <div className="space-y-6">
              <div className="space-y-2">
                <label className="text-sm font-medium text-muted-foreground">Email Address</label>
                <input
                  type="email"
                  disabled
                  value={user?.email || 'Not signed in'}
                  className="w-full max-w-md h-9 bg-card border border-border rounded-md px-3 text-sm text-muted-foreground opacity-80"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground">Display Name</label>
                <input
                  type="text"
                  disabled
                  value={user?.displayName || 'Local User'}
                  className="w-full max-w-md h-9 bg-card border border-border rounded-md px-3 text-sm text-foreground opacity-80"
                />
              </div>
              <div className="p-4 rounded-lg border border-border bg-card/60 max-w-md space-y-1.5">
                <div className="text-sm font-medium text-foreground">Identity &amp; External AI Access</div>
                <p className="text-xs text-muted-foreground">
                  Your Gravitron account (Email or Google Sign-In) is solely for Gravitron identity.
                  Connect Gemini, OpenAI, and Anthropic Claude separately under AI Provider Connections.
                </p>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'agent' && (
          <div className="space-y-4">
            <div className="space-y-1">
              <div className="flex items-center space-x-2">
                <Clock className="w-5 h-5 text-primary" />
                <h3 className="text-xl font-medium">AI Agent Configuration</h3>
              </div>
              <p className="text-sm text-muted-foreground">
                Configure AI provider credentials, test connections, set command execution timeouts,
                and govern AgentRouter specialists.
              </p>
            </div>
            <AgentSettingsView initialSection="timeouts" />
          </div>
        )}

        {activeTab === 'providers' && (
          <div className="space-y-4">
            <div className="space-y-1">
              <div className="flex items-center space-x-2">
                <KeyRound className="w-5 h-5 text-primary" />
                <h3 className="text-xl font-medium">AI Provider Connections</h3>
              </div>
              <p className="text-sm text-muted-foreground">
                Connect your Google Gemini, OpenAI, and Anthropic Claude developer accounts.
                Local GGUF models work independently without any cloud account.
              </p>
            </div>
            <AgentSettingsView initialSection="providers" />
          </div>
        )}

        {activeTab === 'about' && (
          <div className="space-y-5 max-w-xl">
            <div className="space-y-1">
              <h3 className="text-xl font-medium">About &amp; Updates</h3>
              <p className="text-sm text-muted-foreground">
                Inspect your installed Gravitron IDE version, release channel, integrity
                verification status, and automatic update preferences.
              </p>
            </div>

            <div className="p-4 rounded-xl border border-border bg-card space-y-3 text-sm">
              <div className="flex items-center justify-between py-1 border-b border-border/50">
                <span className="text-muted-foreground">Installed Version</span>
                <span className="font-mono font-semibold text-foreground">
                  {updateState?.currentVersion || '1.0.0'}
                </span>
              </div>
              <div className="flex items-center justify-between py-1 border-b border-border/50">
                <span className="text-muted-foreground">Release Channel</span>
                <select
                  value={updateState?.channel || 'stable'}
                  onChange={async (e) => {
                    const ch = e.target.value as 'stable' | 'beta';
                    const next = await (window as any).agApi?.update?.setPreferences?.({ channel: ch });
                    if (next) setUpdateState(next);
                  }}
                  className="bg-background border border-border rounded px-2 py-1 text-xs font-medium"
                >
                  <option value="stable">Stable (Default)</option>
                  <option value="beta">Beta</option>
                </select>
              </div>
              <div className="flex items-center justify-between py-1 border-b border-border/50">
                <span className="text-muted-foreground">Automatic Update Checks</span>
                <input
                  type="checkbox"
                  checked={updateState?.autoCheckEnabled !== false}
                  onChange={async (e) => {
                    const next = await (window as any).agApi?.update?.setPreferences?.({
                      autoCheckEnabled: e.target.checked,
                    });
                    if (next) setUpdateState(next);
                  }}
                />
              </div>
              <div className="flex items-center justify-between py-1">
                <span className="text-muted-foreground">Last Checked</span>
                <span className="text-xs text-foreground">
                  {updateState?.lastCheckedAt
                    ? new Date(updateState.lastCheckedAt).toLocaleString()
                    : 'Not checked yet'}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={checkingUpdates}
                onClick={async () => {
                  const api = (window as any).agApi?.update;
                  if (!api) return;
                  setCheckingUpdates(true);
                  try {
                    const next = await api.checkForUpdates(true);
                    if (next) setUpdateState(next);
                  } finally {
                    setCheckingUpdates(false);
                  }
                }}
                className="px-4 py-2 rounded-md bg-primary text-primary-foreground text-xs font-semibold inline-flex items-center space-x-2 disabled:opacity-50"
              >
                <RefreshCw className={cn('w-3.5 h-3.5', checkingUpdates && 'animate-spin')} />
                <span>{checkingUpdates ? 'Checking...' : 'Check for Updates'}</span>
              </button>

              {updateState?.status === 'available' && (
                <button
                  type="button"
                  onClick={() => void (window as any).agApi?.update?.downloadUpdate?.()}
                  className="px-4 py-2 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
                >
                  Update Now ({updateState.availableRelease?.version})
                </button>
              )}

              {updateState?.status === 'ready' && (
                <button
                  type="button"
                  onClick={() => void (window as any).agApi?.update?.installAndRestart?.(false)}
                  className="px-4 py-2 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
                >
                  Restart and Update
                </button>
              )}
            </div>

            {updateState?.status === 'not_available' && (
              <div className="p-3 rounded-lg border border-emerald-800/50 bg-emerald-950/30 text-xs text-emerald-300 flex items-center space-x-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span data-testid="update-up-to-date">You are up to date (v{updateState.currentVersion}).</span>
              </div>
            )}

            {updateState?.status === 'no_published_release' && (
              <div className="p-3 rounded-lg border border-zinc-700/70 bg-zinc-900/60 text-xs text-zinc-200 flex items-start space-x-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-zinc-400" />
                <div>
                  <div data-testid="update-no-published-release" className="font-semibold">
                    No published release available.
                  </div>
                  {updateState.recoveryHint && (
                    <div className="text-zinc-400 mt-0.5">{updateState.recoveryHint}</div>
                  )}
                </div>
              </div>
            )}

            {updateState?.status === 'error' && updateState.error && (
              <div className="p-3 rounded-lg border border-red-800/60 bg-red-950/30 text-xs text-red-300 flex items-start space-x-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold">{updateState.error}</div>
                  {updateState.recoveryHint && <div className="opacity-80">{updateState.recoveryHint}</div>}
                </div>
              </div>
            )}

            {updateState?.signatureVerification && (
              <div className="p-3 rounded-lg border border-border bg-card/60 text-xs flex items-center space-x-2 text-muted-foreground">
                <ShieldCheck className="w-4 h-4 text-primary shrink-0" />
                <span>
                  Artifact signature: {updateState.signatureVerification.statusMessage}
                </span>
              </div>
            )}
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
