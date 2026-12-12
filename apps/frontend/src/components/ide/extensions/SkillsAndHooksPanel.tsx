'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Copy,
  Play,
  Plus,
  Power,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  Upload,
  Webhook,
  X,
} from 'lucide-react';
import { WorkspaceManager } from '../../../services/workspace/WorkspaceManager';
import { cn } from '@/lib/utils';

interface DiscoveredSkillRecord {
  id: string;
  name: string;
  description: string;
  category?: string;
  version?: string;
  provenance: 'builtin' | 'user' | 'workspace';
  filePath: string;
  enabled: boolean;
  valid: boolean;
  trusted: boolean;
  duplicateOf?: string;
  error?: string;
  bodyPreview?: string;
  instructions?: string;
}

interface AgentHookManifestEntry {
  id: string;
  name: string;
  description?: string;
  event: string;
  action: 'audit_note' | 'command';
  modifiesFiles?: boolean;
  requiresNetwork?: boolean;
  provenance: 'builtin' | 'user' | 'workspace';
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
  const [notice, setNotice] = useState<string | null>(null);

  // Skills Library UI state
  const [skillSearch, setSkillSearch] = useState('');
  const [skillCategory, setSkillCategory] = useState<string>('All');
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null);
  const [showCreateSkill, setShowCreateSkill] = useState(false);
  const [showImportSkill, setShowImportSkill] = useState(false);
  const [newSkillName, setNewSkillName] = useState('');
  const [newSkillDesc, setNewSkillDesc] = useState('');
  const [newSkillInstructions, setNewSkillInstructions] = useState('');
  const [importMarkdown, setImportMarkdown] = useState('');
  const [confirmDeleteSkillId, setConfirmDeleteSkillId] = useState<string | null>(null);

  // Hooks Manager UI state
  const [showCreateHook, setShowCreateHook] = useState(false);
  const [newHookName, setNewHookName] = useState('');
  const [newHookEvent, setNewHookEvent] = useState<string>('on_task_complete');
  const [confirmDeleteHookId, setConfirmDeleteHookId] = useState<string | null>(null);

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
      setNotice(`${skill.name} ${!skill.enabled ? 'enabled' : 'disabled'}.`);
    } catch (err: any) {
      setError(err?.message || 'Failed to toggle skill.');
    }
  };

  const handleCreateSkill = async () => {
    if (!agApi?.skills?.saveCustom) return;
    if (!newSkillName.trim() || !newSkillDesc.trim()) {
      setError('Skill name and description are required.');
      return;
    }
    setError(null);
    try {
      const res = await agApi.skills.saveCustom({
        name: newSkillName.trim(),
        description: newSkillDesc.trim(),
        instructions: newSkillInstructions.trim() || 'Follow this skill carefully.',
        workspacePath: activeWs,
      });
      setSkills(Array.isArray(res?.skills) ? res.skills : []);
      const ctx = await agApi.skills.getActiveContext(activeWs);
      setActiveSkillNames(Array.isArray(ctx?.activeSkillNames) ? ctx.activeSkillNames : []);
      setNewSkillName('');
      setNewSkillDesc('');
      setNewSkillInstructions('');
      setShowCreateSkill(false);
      setNotice('Custom skill created and saved to ~/.agents/skills.');
    } catch (err: any) {
      setError(err?.message || 'Failed to save custom skill.');
    }
  };

  const handleImportSkill = async () => {
    if (!agApi?.skills?.importMarkdown) return;
    if (!importMarkdown.trim()) {
      setError('Paste valid SKILL.md markdown with YAML frontmatter.');
      return;
    }
    setError(null);
    try {
      const res = await agApi.skills.importMarkdown(importMarkdown, activeWs);
      setSkills(Array.isArray(res?.skills) ? res.skills : []);
      setImportMarkdown('');
      setShowImportSkill(false);
      setNotice('Skill imported safely.');
    } catch (err: any) {
      setError(err?.message || 'Failed to import SKILL.md.');
    }
  };

  const handleDeleteSkill = async (id: string) => {
    if (!agApi?.skills?.deleteCustom) return;
    try {
      const res = await agApi.skills.deleteCustom(id, activeWs);
      setSkills(Array.isArray(res?.skills) ? res.skills : []);
      setConfirmDeleteSkillId(null);
      setNotice('Custom skill deleted.');
    } catch (err: any) {
      setError(err?.message || 'Failed to delete skill.');
    }
  };

  const handleExportSkill = async (skill: DiscoveredSkillRecord) => {
    const md = `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.instructions || skill.bodyPreview || ''}\n`;
    try {
      await navigator.clipboard.writeText(md);
      setNotice(`Copied SKILL.md for "${skill.name}" to clipboard.`);
    } catch {
      setNotice('Clipboard unavailable; inspect instructions in expanded view.');
    }
  };

  const toggleHook = async (hook: AgentHookManifestEntry) => {
    if (!agApi?.hooks) return;
    try {
      const list = await agApi.hooks.setEnabled(hook.id, !hook.enabled, activeWs);
      setHooks(Array.isArray(list) ? list : []);
      setNotice(`Hook "${hook.name}" ${!hook.enabled ? 'enabled' : 'disabled'}.`);
    } catch (err: any) {
      setError(err?.message || 'Failed to toggle hook.');
    }
  };

  const handleCreateHook = async () => {
    if (!agApi?.hooks?.saveHook) return;
    if (!newHookName.trim()) {
      setError('Hook name is required.');
      return;
    }
    setError(null);
    try {
      const res = await agApi.hooks.saveHook({
        name: newHookName.trim(),
        event: newHookEvent,
        action: 'audit_note',
        workspacePath: activeWs,
      });
      setHooks(Array.isArray(res?.hooks) ? res.hooks : []);
      setNewHookName('');
      setShowCreateHook(false);
      setNotice('Hook saved atomically to ~/.gravitron/hooks.json.');
    } catch (err: any) {
      setError(err?.message || 'Failed to save hook.');
    }
  };

  const handleDeleteHook = async (id: string) => {
    if (!agApi?.hooks?.deleteHook) return;
    try {
      const list = await agApi.hooks.deleteHook(id, activeWs);
      setHooks(Array.isArray(list) ? list : []);
      setConfirmDeleteHookId(null);
      setNotice('Custom hook deleted.');
    } catch (err: any) {
      setError(err?.message || 'Failed to delete hook.');
    }
  };

  const handleTestHook = async (hook: AgentHookManifestEntry) => {
    if (!agApi?.hooks?.testHook) return;
    setError(null);
    try {
      const res = await agApi.hooks.testHook(hook.id, activeWs);
      setNotice(res?.message || `Hook test: ${res?.decision}`);
      if (agApi.hooks.getAuditLog) {
        const audit = await agApi.hooks.getAuditLog(15).catch(() => []);
        setHookAudit(Array.isArray(audit) ? audit : []);
      }
    } catch (err: any) {
      setError(err?.message || 'Hook test failed.');
    }
  };

  const skillCategories = useMemo(() => {
    const cats = new Set<string>(['All']);
    for (const s of skills) {
      if (s.category) cats.add(s.category);
      else if (s.provenance === 'user') cats.add('Custom');
      else if (s.provenance === 'workspace') cats.add('Workspace');
    }
    return Array.from(cats);
  }, [skills]);

  const filteredSkills = useMemo(() => {
    const q = skillSearch.trim().toLowerCase();
    return skills.filter((s) => {
      if (skillCategory !== 'All') {
        const cat = s.category || (s.provenance === 'user' ? 'Custom' : 'Workspace');
        if (cat !== skillCategory) return false;
      }
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.provenance.toLowerCase().includes(q)
      );
    });
  }, [skills, skillSearch, skillCategory]);

  if (mode === 'skills') {
    return (
      <div data-testid="skills-panel" className="flex flex-col flex-1 overflow-hidden">
        <div className="px-2.5 py-2 border-b border-border flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span className="truncate">
            Active: <strong className="text-foreground">{activeSkillNames.length}</strong> ·{' '}
            Library: <strong className="text-foreground">{skills.length}</strong>
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-testid="skills-new-btn"
              onClick={() => {
                setShowCreateSkill((v) => !v);
                setShowImportSkill(false);
              }}
              className="px-2 py-0.5 rounded-full bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 text-cyan-200 text-[10px] font-medium flex items-center gap-1"
            >
              <Plus className="w-3 h-3" />
              New
            </button>
            <button
              type="button"
              data-testid="skills-import-btn"
              onClick={() => {
                setShowImportSkill((v) => !v);
                setShowCreateSkill(false);
              }}
              title="Import SKILL.md"
              className="p-1 rounded hover:bg-muted text-zinc-300"
            >
              <Upload className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void refresh()}
              title="Refresh skills"
              className="p-1 rounded hover:bg-muted shrink-0"
            >
              <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
            </button>
          </div>
        </div>

        {/* Search & Category Pills */}
        <div className="px-2.5 py-2 border-b border-border/60 space-y-1.5 bg-background/40">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              data-testid="skills-search-input"
              value={skillSearch}
              onChange={(e) => setSkillSearch(e.target.value)}
              placeholder="Search built-in & custom skills..."
              className="w-full pl-7 pr-2 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-[11px] text-zinc-100 outline-none focus:border-cyan-500/50"
            />
          </div>
          <div className="flex flex-wrap gap-1">
            {skillCategories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setSkillCategory(cat)}
                className={cn(
                  'px-2 py-0.5 rounded-full text-[10px] border transition-colors',
                  skillCategory === cat
                    ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-200'
                    : 'bg-zinc-900/60 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                )}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {/* Create Custom Skill Wizard */}
        {showCreateSkill && (
          <div
            data-testid="create-skill-form"
            className="p-2.5 border-b border-border bg-zinc-900/80 space-y-2 text-[11px]"
          >
            <div className="flex items-center justify-between font-semibold text-zinc-200">
              <span>Create Custom Skill</span>
              <button type="button" onClick={() => setShowCreateSkill(false)}>
                <X className="w-3.5 h-3.5 text-zinc-400" />
              </button>
            </div>
            <input
              type="text"
              data-testid="create-skill-name"
              value={newSkillName}
              onChange={(e) => setNewSkillName(e.target.value)}
              placeholder="Skill name (e.g. API Contract Reviewer)"
              className="w-full px-2 py-1 rounded bg-zinc-950 border border-zinc-800 text-zinc-100 outline-none focus:border-cyan-500"
            />
            <input
              type="text"
              data-testid="create-skill-desc"
              value={newSkillDesc}
              onChange={(e) => setNewSkillDesc(e.target.value)}
              placeholder="Short description of when to use this skill"
              className="w-full px-2 py-1 rounded bg-zinc-950 border border-zinc-800 text-zinc-100 outline-none focus:border-cyan-500"
            />
            <textarea
              data-testid="create-skill-instructions"
              value={newSkillInstructions}
              onChange={(e) => setNewSkillInstructions(e.target.value)}
              rows={3}
              placeholder="Skill instructions (saved as SKILL.md under ~/.agents/skills)..."
              className="w-full px-2 py-1 rounded bg-zinc-950 border border-zinc-800 text-zinc-100 outline-none focus:border-cyan-500 resize-none"
            />
            <button
              type="button"
              data-testid="create-skill-submit"
              onClick={() => void handleCreateSkill()}
              className="w-full py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold"
            >
              Save Custom Skill
            </button>
          </div>
        )}

        {/* Import SKILL.md Form */}
        {showImportSkill && (
          <div
            data-testid="import-skill-form"
            className="p-2.5 border-b border-border bg-zinc-900/80 space-y-2 text-[11px]"
          >
            <div className="flex items-center justify-between font-semibold text-zinc-200">
              <span>Import SKILL.md</span>
              <button type="button" onClick={() => setShowImportSkill(false)}>
                <X className="w-3.5 h-3.5 text-zinc-400" />
              </button>
            </div>
            <textarea
              value={importMarkdown}
              onChange={(e) => setImportMarkdown(e.target.value)}
              rows={4}
              placeholder={'---\nname: my-skill\ndescription: Brief summary\n---\nInstructions...'}
              className="w-full px-2 py-1 rounded bg-zinc-950 border border-zinc-800 font-mono text-[10px] text-zinc-100 outline-none focus:border-cyan-500 resize-none"
            />
            <button
              type="button"
              onClick={() => void handleImportSkill()}
              className="w-full py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold"
            >
              Validate &amp; Import
            </button>
          </div>
        )}

        {error && <div className="px-2.5 py-1.5 text-[11px] text-red-300 bg-red-500/10">{error}</div>}
        {notice && (
          <div className="px-2.5 py-1.5 text-[11px] text-emerald-300 bg-emerald-500/10 flex items-center justify-between">
            <span className="truncate flex items-center gap-1">
              <CheckCircle2 className="w-3 h-3 shrink-0" />
              {notice}
            </span>
            <button type="button" onClick={() => setNotice(null)}>
              <X className="w-3 h-3" />
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto divide-y divide-border/50">
          {filteredSkills.length === 0 ? (
            <div className="p-6 text-center text-muted-foreground flex flex-col items-center gap-1.5">
              <BookOpen className="w-6 h-6 opacity-40" />
              <div className="font-medium text-foreground">No matching skills</div>
              <div className="text-[11px]">
                Clear your search or click <strong>New</strong> to create a custom skill in{' '}
                <code className="font-mono">{userSkillsDir}</code>.
              </div>
            </div>
          ) : (
            filteredSkills.map((skill) => {
              const expanded = expandedSkillId === skill.id;
              return (
                <div
                  key={skill.id}
                  data-testid={`skill-item-${skill.id}`}
                  className="p-2.5 space-y-1.5 hover:bg-zinc-900/40 transition-colors"
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setExpandedSkillId(expanded ? null : skill.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-foreground text-xs">{skill.name}</span>
                        <span
                          className={cn(
                            'px-1.5 py-0.5 rounded-full text-[9px] font-mono border',
                            skill.provenance === 'builtin'
                              ? 'bg-cyan-500/10 border-cyan-500/30 text-cyan-300'
                              : skill.provenance === 'user'
                                ? 'bg-indigo-500/10 border-indigo-500/30 text-indigo-300'
                                : 'bg-zinc-800 border-zinc-700 text-zinc-300'
                          )}
                        >
                          {skill.provenance}
                        </span>
                        {skill.category && (
                          <span className="px-1.5 py-0.5 rounded-full bg-muted text-[9px] text-zinc-400">
                            {skill.category}
                          </span>
                        )}
                        {!skill.valid && (
                          <span className="px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-300 text-[9px]">
                            Invalid
                          </span>
                        )}
                        {skill.duplicateOf && (
                          <span className="px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[9px]">
                            Shadowed
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-zinc-400 mt-0.5">{skill.description}</p>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleExportSkill(skill)}
                        title="Copy SKILL.md"
                        className="p-1 rounded border border-border text-muted-foreground hover:text-foreground hover:bg-muted"
                      >
                        <Copy className="w-3 h-3" />
                      </button>
                      {skill.provenance === 'user' &&
                        (confirmDeleteSkillId === skill.id ? (
                          <button
                            type="button"
                            data-testid={`skill-delete-confirm-${skill.id}`}
                            onClick={() => void handleDeleteSkill(skill.id)}
                            className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px]"
                          >
                            Confirm
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-testid={`skill-delete-${skill.id}`}
                            onClick={() => setConfirmDeleteSkillId(skill.id)}
                            title="Delete custom skill"
                            className="p-1 rounded border border-border text-muted-foreground hover:text-red-300 hover:bg-muted"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        ))}
                      <button
                        type="button"
                        data-testid={`skill-toggle-${skill.id}`}
                        disabled={!skill.valid || !skill.trusted || Boolean(skill.duplicateOf)}
                        onClick={() => void toggleSkill(skill)}
                        title={skill.enabled ? 'Disable skill' : 'Enable skill'}
                        className={cn(
                          'p-1 rounded border shrink-0 disabled:opacity-30',
                          skill.enabled
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                            : 'border-border text-muted-foreground hover:bg-muted'
                        )}
                      >
                        <Power className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {expanded && (skill.instructions || skill.bodyPreview) && (
                    <div className="rounded-lg bg-zinc-950/70 border border-zinc-800/80 p-2 text-[11px] text-zinc-300 whitespace-pre-wrap">
                      {skill.instructions || skill.bodyPreview}
                    </div>
                  )}

                  {skill.error && (
                    <div className="text-[10px] text-red-300 flex items-start gap-1">
                      <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                      <span>{skill.error}</span>
                    </div>
                  )}
                </div>
              );
            })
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
          Policy-gated hooks ({hooks.length})
        </span>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="hooks-new-btn"
            onClick={() => setShowCreateHook((v) => !v)}
            className="px-2 py-0.5 rounded-full bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 text-cyan-200 text-[10px] font-medium flex items-center gap-1"
          >
            <Plus className="w-3 h-3" />
            New Hook
          </button>
          <button
            type="button"
            onClick={() => void refresh()}
            title="Refresh agent hooks"
            className="p-1 rounded hover:bg-muted shrink-0"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
          </button>
        </div>
      </div>

      {showCreateHook && (
        <div
          data-testid="create-hook-form"
          className="p-2.5 border-b border-border bg-zinc-900/80 space-y-2 text-[11px]"
        >
          <div className="flex items-center justify-between font-semibold text-zinc-200">
            <span>Create Audit Hook</span>
            <button type="button" onClick={() => setShowCreateHook(false)}>
              <X className="w-3.5 h-3.5 text-zinc-400" />
            </button>
          </div>
          <input
            type="text"
            data-testid="create-hook-name"
            value={newHookName}
            onChange={(e) => setNewHookName(e.target.value)}
            placeholder="Hook name (e.g. Track Test Runs)"
            className="w-full px-2 py-1 rounded bg-zinc-950 border border-zinc-800 text-zinc-100 outline-none focus:border-cyan-500"
          />
          <select
            data-testid="create-hook-event"
            value={newHookEvent}
            onChange={(e) => setNewHookEvent(e.target.value)}
            className="w-full px-2 py-1 rounded bg-zinc-950 border border-zinc-800 text-zinc-100 outline-none focus:border-cyan-500"
          >
            <option value="pre_tool_use">pre_tool_use (before tool execution)</option>
            <option value="post_tool_use">post_tool_use (after tool execution)</option>
            <option value="on_task_complete">on_task_complete (task finished)</option>
            <option value="on_task_error">on_task_error (task failed)</option>
          </select>
          <p className="text-[10px] text-zinc-400">
            Persists atomically to <code className="font-mono">~/.gravitron/hooks.json</code> as
            an audited <code className="font-mono">audit_note</code> hook. Direct shell{' '}
            <code className="font-mono">command</code> hooks remain unsupported for host safety.
          </p>
          <button
            type="button"
            data-testid="create-hook-submit"
            onClick={() => void handleCreateHook()}
            className="w-full py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold"
          >
            Save Hook
          </button>
        </div>
      )}

      {error && <div className="px-2.5 py-1.5 text-[11px] text-red-300 bg-red-500/10">{error}</div>}
      {notice && (
        <div className="px-2.5 py-1.5 text-[11px] text-emerald-300 bg-emerald-500/10 flex items-center justify-between">
          <span className="truncate flex items-center gap-1">
            <CheckCircle2 className="w-3 h-3 shrink-0" />
            {notice}
          </span>
          <button type="button" onClick={() => setNotice(null)}>
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto divide-y divide-border/50">
        {hooks.length === 0 ? (
          <div className="p-6 text-center text-muted-foreground flex flex-col items-center gap-1.5">
            <Webhook className="w-6 h-6 opacity-40" />
            <div className="font-medium text-foreground">No agent hooks configured</div>
          </div>
        ) : (
          hooks.map((hook) => (
            <div
              key={hook.id}
              data-testid={`hook-item-${hook.id}`}
              className="p-2.5 flex items-start justify-between gap-2 hover:bg-zinc-900/40 transition-colors"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-semibold text-foreground text-xs">{hook.name}</span>
                  <span className="px-1.5 py-0.5 rounded-full bg-muted text-[9px] font-mono">
                    {hook.event}
                  </span>
                  <span
                    className={cn(
                      'px-1.5 py-0.5 rounded-full text-[9px] font-mono border',
                      hook.provenance === 'builtin'
                        ? 'bg-cyan-500/10 border-cyan-500/30 text-cyan-300'
                        : 'bg-zinc-800 border-zinc-700 text-zinc-300'
                    )}
                  >
                    {hook.provenance}
                  </span>
                  {hook.supportStatus === 'unsupported_command_hook' ? (
                    <span className="px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[9px]">
                      Unsupported (command)
                    </span>
                  ) : !hook.valid ? (
                    <span className="px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-300 text-[9px]">
                      Invalid
                    </span>
                  ) : !hook.enabled ? (
                    <span className="px-1.5 py-0.5 rounded-full bg-zinc-500/15 text-zinc-400 text-[9px]">
                      Disabled
                    </span>
                  ) : (
                    <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 text-[9px]">
                      Executable (audit_note)
                    </span>
                  )}
                </div>
                {hook.description && (
                  <p className="text-[11px] text-zinc-400 mt-0.5">{hook.description}</p>
                )}
                {hook.error && <div className="mt-1 text-[10px] text-red-300">{hook.error}</div>}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  data-testid={`hook-test-${hook.id}`}
                  onClick={() => void handleTestHook(hook)}
                  title="Run dry-run test"
                  className="p-1 rounded border border-border text-muted-foreground hover:text-cyan-300 hover:bg-muted"
                >
                  <Play className="w-3 h-3" />
                </button>
                {hook.provenance === 'user' &&
                  (confirmDeleteHookId === hook.id ? (
                    <button
                      type="button"
                      data-testid={`hook-delete-confirm-${hook.id}`}
                      onClick={() => void handleDeleteHook(hook.id)}
                      className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px]"
                    >
                      Confirm
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid={`hook-delete-${hook.id}`}
                      onClick={() => setConfirmDeleteHookId(hook.id)}
                      title="Delete custom hook"
                      className="p-1 rounded border border-border text-muted-foreground hover:text-red-300 hover:bg-muted"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  ))}
                <button
                  type="button"
                  data-testid={`hook-toggle-${hook.id}`}
                  disabled={!hook.valid || hook.supportStatus === 'unsupported_command_hook'}
                  onClick={() => void toggleHook(hook)}
                  title={hook.enabled ? 'Disable hook' : 'Enable hook'}
                  className={cn(
                    'p-1 rounded border shrink-0 disabled:opacity-30',
                    hook.enabled
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                      : 'border-border text-muted-foreground hover:bg-muted'
                  )}
                >
                  <Power className="w-3.5 h-3.5" />
                </button>
              </div>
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
                  'shrink-0 px-1.5 py-0.2 rounded-full',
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
