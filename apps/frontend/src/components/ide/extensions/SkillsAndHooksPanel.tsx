'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, BookOpen, Power, RefreshCw, Shield, Webhook } from 'lucide-react';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { cn } from '@/lib/utils';

interface DiscoveredSkillRecord {
  id: string;
  name: string;
  description: string;
  provenance: 'builtin' | 'user' | 'workspace';
  filePath: string;
  enabled: boolean;
  valid: boolean;
  trusted: boolean;
  duplicateOf?: string;
  error?: string;
}

interface AgentHookManifestEntry {
  id: string;
  name: string;
  event: string;
  action: 'audit_note' | 'command';
  modifiesFiles?: boolean;
  requiresNetwork?: boolean;
  provenance: 'user' | 'workspace';
  enabled: boolean;
  valid: boolean;
  supportStatus?: 'supported_executable' | 'unsupported_command_hook' | 'invalid';
  error?: string;
}

interface HookAuditRecord {
  timestamp: number;
  hookId: string;
  event: string;
  decision: string;
  reason: string;
}

export function SkillsAndHooksPanel({ mode }: { mode: 'skills' | 'hooks' }) {
  const [skills, setSkills] = useState<DiscoveredSkillRecord[]>([]);
  const [userSkillsDir, setUserSkillsDir] = useState('~/.agents/skills');
  const [activeSkillNames, setActiveSkillNames] = useState<string[]>([]);
  const [hooks, setHooks] = useState<AgentHookManifestEntry[]>([]);
  const [hookAudit, setHookAudit] = useState<HookAuditRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agApi = typeof window !== 'undefined' ? (window as any).agApi : null;
  const activeWs = WorkspaceManager.getActiveWorkspaceId?.() || undefined;

  const refresh = useCallback(async () => {
    if (!agApi) return;
    setLoading(true);
    setError(null);
    try {
      if (mode === 'skills' && agApi.skills) {
        const [res, ctx] = await Promise.all([
          agApi.skills.list(activeWs),
          agApi.skills.getActiveContext(activeWs),
        ]);
        setSkills(Array.isArray(res?.skills) ? res.skills : []);
        setUserSkillsDir(res?.userSkillsDir || '~/.agents/skills');
        setActiveSkillNames(Array.isArray(ctx?.activeSkillNames) ? ctx.activeSkillNames : []);
      } else if (mode === 'hooks' && agApi.hooks) {
        const [list, audit] = await Promise.all([
          agApi.hooks.list(activeWs),
          agApi.hooks.getAuditLog ? agApi.hooks.getAuditLog(15).catch(() => []) : Promise.resolve([]),
        ]);
        setHooks(Array.isArray(list) ? list : []);
        setHookAudit(Array.isArray(audit) ? audit : []);
      }
    } catch (err: any) {
      setError(err?.message || `Failed to load ${mode}.`);
    } finally {
      setLoading(false);
    }
  }, [agApi, activeWs, mode]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const toggleSkill = async (skill: DiscoveredSkillRecord) => {
    if (!agApi?.skills) return;
    try {
      const res = await agApi.skills.setEnabled(skill.id, !skill.enabled, activeWs);
      setSkills(Array.isArray(res?.skills) ? res.skills : []);
      const ctx = await agApi.skills.getActiveContext(activeWs);
      setActiveSkillNames(Array.isArray(ctx?.activeSkillNames) ? ctx.activeSkillNames : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to toggle skill.');
    }
  };

  const toggleHook = async (hook: AgentHookManifestEntry) => {
    if (!agApi?.hooks) return;
    try {
      const list = await agApi.hooks.setEnabled(hook.id, !hook.enabled, activeWs);
      setHooks(Array.isArray(list) ? list : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to toggle hook.');
    }
  };

  if (mode === 'skills') {
    return (
      <div data-testid="skills-panel" className="flex flex-col flex-1 overflow-hidden">
        <div className="px-2.5 py-2 border-b border-border flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span className="truncate">
            Active in agent context: <strong className="text-foreground">{activeSkillNames.length}</strong> ·{' '}
            <span className="font-mono">{userSkillsDir}</span>
          </span>
          <button
            type="button"
            onClick={() => void refresh()}
            title="Refresh local skills"
            className="p-1 rounded hover:bg-muted shrink-0"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
          </button>
        </div>
        {error && <div className="px-2.5 py-1.5 text-[11px] text-red-300 bg-red-500/10">{error}</div>}
        <div className="flex-1 overflow-y-auto divide-y divide-border/50">
          {skills.length === 0 ? (
            <div className="p-6 text-center text-muted-foreground flex flex-col items-center gap-1.5">
              <BookOpen className="w-6 h-6 opacity-40" />
              <div className="font-medium text-foreground">No local skills discovered</div>
              <div className="text-[11px]">
                Add folders containing <code className="font-mono">SKILL.md</code> under{' '}
                <code className="font-mono">~/.agents/skills</code> or a trusted workspace&apos;s{' '}
                <code className="font-mono">.agents/skills</code>.
              </div>
            </div>
          ) : (
            skills.map((skill) => (
              <div key={skill.id} data-testid={`skill-item-${skill.id}`} className="p-2.5 flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-semibold text-foreground">{skill.name}</span>
                    <span className="px-1.5 py-0.5 rounded bg-muted text-[10px] font-mono">
                      {skill.provenance}
                    </span>
                    {!skill.valid && (
                      <span className="px-1.5 py-0.5 rounded bg-red-500/15 text-red-300 text-[10px]">
                        Invalid
                      </span>
                    )}
                    {skill.duplicateOf && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px]">
                        Shadowed duplicate
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-zinc-400 mt-0.5">{skill.description}</p>
                  {skill.error && (
                    <div className="mt-1 text-[10px] text-red-300 flex items-start gap-1">
                      <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                      <span>{skill.error}</span>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  disabled={!skill.valid || !skill.trusted || Boolean(skill.duplicateOf)}
                  onClick={() => void toggleSkill(skill)}
                  title={skill.enabled ? 'Disable skill' : 'Enable skill'}
                  className={cn(
                    'p-1 rounded border shrink-0 disabled:opacity-30',
                    skill.enabled
                      ? 'border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/10'
                      : 'border-border text-muted-foreground hover:bg-muted'
                  )}
                >
                  <Power className="w-3.5 h-3.5" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  return (
    <div data-testid="hooks-panel" className="flex flex-col flex-1 overflow-hidden">
      <div className="px-2.5 py-2 border-b border-border flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1 truncate">
          <Shield className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          Policy-gated hooks (fail-closed, audited)
        </span>
        <button
          type="button"
          onClick={() => void refresh()}
          title="Refresh agent hooks"
          className="p-1 rounded hover:bg-muted shrink-0"
        >
          <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
        </button>
      </div>
      {error && <div className="px-2.5 py-1.5 text-[11px] text-red-300 bg-red-500/10">{error}</div>}
      <div className="flex-1 overflow-y-auto divide-y divide-border/50">
        {hooks.length === 0 ? (
          <div className="p-6 text-center text-muted-foreground flex flex-col items-center gap-1.5">
            <Webhook className="w-6 h-6 opacity-40" />
            <div className="font-medium text-foreground">No agent hooks configured</div>
            <div className="text-[11px]">
              Define hooks in <code className="font-mono">~/.gravitron/hooks.json</code> or{' '}
              <code className="font-mono">.gravitron/hooks.json</code>. Privileged hooks require workspace trust and explicit approval.
            </div>
          </div>
        ) : (
          hooks.map((hook) => (
            <div key={hook.id} data-testid={`hook-item-${hook.id}`} className="p-2.5 flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-semibold text-foreground">{hook.name}</span>
                  <span className="px-1.5 py-0.5 rounded bg-muted text-[10px] font-mono">{hook.event}</span>
                  <span className="px-1.5 py-0.5 rounded bg-muted text-[10px] font-mono">{hook.provenance}</span>
                  {hook.supportStatus === 'unsupported_command_hook' ? (
                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px]">
                      Unsupported (command)
                    </span>
                  ) : !hook.valid ? (
                    <span className="px-1.5 py-0.5 rounded bg-red-500/15 text-red-300 text-[10px]">
                      Invalid
                    </span>
                  ) : !hook.enabled ? (
                    <span className="px-1.5 py-0.5 rounded bg-zinc-500/15 text-zinc-400 text-[10px]">
                      Disabled
                    </span>
                  ) : (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px]">
                      Executable (audit_note)
                    </span>
                  )}
                </div>
                <div className="text-[10px] text-zinc-400 mt-0.5">
                  Action: {hook.action}
                  {hook.modifiesFiles ? ' · modifies files (approval required)' : ''}
                  {hook.requiresNetwork ? ' · network (approval required)' : ''}
                </div>
                {hook.error && <div className="mt-1 text-[10px] text-red-300">{hook.error}</div>}
              </div>
              <button
                type="button"
                disabled={!hook.valid || hook.supportStatus === 'unsupported_command_hook'}
                onClick={() => void toggleHook(hook)}
                title={hook.enabled ? 'Disable hook' : 'Enable hook'}
                className={cn(
                  'p-1 rounded border shrink-0 disabled:opacity-30',
                  hook.enabled
                    ? 'border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/10'
                    : 'border-border text-muted-foreground hover:bg-muted'
                )}
              >
                <Power className="w-3.5 h-3.5" />
              </button>
            </div>
          ))
        )}
      </div>
      {hookAudit.length > 0 && (
        <div
          data-testid="hooks-audit-list"
          className="border-t border-border bg-background/80 p-2 max-h-36 overflow-y-auto shrink-0 space-y-1"
        >
          <div className="text-[10px] font-semibold text-muted-foreground uppercase">
            Recent Hook Audit ({hookAudit.length})
          </div>
          {hookAudit.map((entry, idx) => (
            <div key={idx} className="text-[10px] font-mono flex items-center justify-between gap-2">
              <span className="truncate text-zinc-300">
                {entry.hookId} ({entry.event})
              </span>
              <span
                className={cn(
                  'shrink-0 px-1 rounded',
                  entry.decision === 'allowed'
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-red-500/15 text-red-300'
                )}
              >
                {entry.decision}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
