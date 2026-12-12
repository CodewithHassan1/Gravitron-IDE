import { app } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Channels } from '@ag/protocol';
import type { IService, IIpcService, IpcHandlerRegistration } from '../IService';
import { ServiceId, ServiceIds } from '../ServiceIds';
import type { ExecutionPolicyService } from './ExecutionPolicyService';

export const SUPPORTED_HOOK_EVENTS = [
  'pre_tool_use',
  'post_tool_use',
  'on_task_complete',
  'on_task_error',
] as const;

export type HookLifecycleEvent = (typeof SUPPORTED_HOOK_EVENTS)[number];

export type HookSupportStatus =
  | 'supported_executable'
  | 'unsupported_command_hook'
  | 'invalid';

export interface AgentHookManifestEntry {
  id: string;
  name: string;
  description?: string;
  event: HookLifecycleEvent;
  action: 'audit_note' | 'command';
  command?: string;
  modifiesFiles?: boolean;
  requiresNetwork?: boolean;
  timeoutMs?: number;
  provenance: 'builtin' | 'user' | 'workspace';
  enabled: boolean;
  valid: boolean;
  supportStatus: HookSupportStatus;
  error?: string;
}

export const BUILTIN_HOOK_TEMPLATES: Array<{
  slug: string;
  name: string;
  description: string;
  event: HookLifecycleEvent;
  action: 'audit_note';
}> = [
  {
    slug: 'audit-tool-invocations',
    name: 'Audit Tool Invocations',
    description: 'Records an audit note before every agent tool call.',
    event: 'pre_tool_use',
    action: 'audit_note',
  },
  {
    slug: 'audit-tool-results',
    name: 'Audit Tool Results',
    description: 'Records an audit note after every completed agent tool call.',
    event: 'post_tool_use',
    action: 'audit_note',
  },
  {
    slug: 'log-task-completion',
    name: 'Log Task Completion',
    description: 'Writes a structured audit entry whenever an agent task finishes.',
    event: 'on_task_complete',
    action: 'audit_note',
  },
  {
    slug: 'log-task-errors',
    name: 'Log Task Errors',
    description: 'Captures an audit note when an agent task fails or is interrupted.',
    event: 'on_task_error',
    action: 'audit_note',
  },
  {
    slug: 'checkpoint-completion-marker',
    name: 'Checkpoint Completion Marker',
    description: 'Marks completed runs in hooks-audit.jsonl for post-run review.',
    event: 'on_task_complete',
    action: 'audit_note',
  },
];

export interface HookAuditRecord {
  timestamp: number;
  hookId: string;
  event: string;
  workspacePath?: string;
  decision: 'allowed' | 'denied' | 'failed' | 'timeout' | 'recursion_blocked';
  reason: string;
  outputPreview?: string;
}

export interface AgentHooksServiceOptions {
  userHooksPath?: string;
  stateFilePath?: string;
  auditFilePath?: string;
  executionPolicyService?: ExecutionPolicyService;
}

const SUPPORTED_EVENT_SET = new Set<string>(SUPPORTED_HOOK_EVENTS);
const MAX_HOOK_OUTPUT_BYTES = 4096;
const DEFAULT_HOOK_TIMEOUT_MS = 5000;

/**
 * Policy-gated Agent Hooks service (compatible subset of Agent Plugins 1.1 hooks).
 * Enforces:
 * - Strict manifest and lifecycle event validation (fail-closed)
 * - Recursion depth guard (prevents infinite hook loops)
 * - Main-process ExecutionPolicyService trust/permission checks (restricted workspaces
 *   cannot execute modifying or command hooks; command/modifying hooks require explicit approval)
 * - Persistent audit trail for every allowed, denied, failed, timed-out, or blocked hook
 */
export class AgentHooksService implements IService, IIpcService {
  public readonly id = ServiceIds.Hooks;
  public readonly dependencies: readonly ServiceId[] = [];

  private userHooksPath: string;
  private stateFilePath: string;
  private auditFilePath: string;
  private executionPolicyService?: ExecutionPolicyService;
  private activeDepth = 0;

  constructor(options: AgentHooksServiceOptions = {}) {
    this.userHooksPath = options.userHooksPath ?? path.join(os.homedir(), '.gravitron', 'hooks.json');
    let userData = os.tmpdir();
    try {
      if (app?.getPath) userData = app.getPath('userData');
    } catch {
      userData = os.tmpdir();
    }
    this.stateFilePath = options.stateFilePath ?? path.join(userData, 'hooks-state.json');
    this.auditFilePath = options.auditFilePath ?? path.join(path.dirname(this.stateFilePath), 'hooks-audit.jsonl');
    this.executionPolicyService = options.executionPolicyService;
  }

  public async initialize(): Promise<void> {}
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}
  public dispose(): void {}

  private loadState(): { disabledIds: Set<string>; enabledBuiltinIds: Set<string> } {
    try {
      if (fs.existsSync(this.stateFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
        return {
          disabledIds: new Set(Array.isArray(parsed?.disabledIds) ? parsed.disabledIds : []),
          enabledBuiltinIds: new Set(
            Array.isArray(parsed?.enabledBuiltinIds) ? parsed.enabledBuiltinIds : []
          ),
        };
      }
    } catch {
      // ignore corrupt state
    }
    return { disabledIds: new Set(), enabledBuiltinIds: new Set() };
  }

  private saveState(disabled: Set<string>, enabledBuiltins: Set<string>): void {
    const dir = path.dirname(this.stateFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      this.stateFilePath,
      JSON.stringify(
        {
          disabledIds: Array.from(disabled),
          enabledBuiltinIds: Array.from(enabledBuiltins),
        },
        null,
        2
      ),
      'utf8'
    );
  }

  private appendAudit(entry: Omit<HookAuditRecord, 'timestamp'>): void {
    try {
      const dir = path.dirname(this.auditFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const rec: HookAuditRecord = { timestamp: Date.now(), ...entry };
      fs.appendFileSync(this.auditFilePath, JSON.stringify(rec) + '\n', 'utf8');
    } catch {
      // ignore disk errors
    }
  }

  public async getAuditLog(limit = 50): Promise<HookAuditRecord[]> {
    try {
      if (!fs.existsSync(this.auditFilePath)) return [];
      const lines = fs
        .readFileSync(this.auditFilePath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-Math.max(1, Math.min(limit, 200)));
      const records: HookAuditRecord[] = [];
      for (const line of lines) {
        try {
          records.push(JSON.parse(line));
        } catch {
          // skip corrupt
        }
      }
      return records.reverse();
    } catch {
      return [];
    }
  }

  private parseHooksFile(
    filePath: string,
    provenance: 'user' | 'workspace',
    disabled: Set<string>
  ): AgentHookManifestEntry[] {
    if (!filePath || !fs.existsSync(filePath)) return [];
    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err: any) {
      return [
        {
          id: `${provenance}:malformed`,
          name: `${provenance} hooks.json`,
          event: 'pre_tool_use',
          action: 'audit_note',
          provenance,
          enabled: false,
          valid: false,
          supportStatus: 'invalid',
          error: `Malformed hooks.json: ${err?.message || 'parse error'}`,
        },
      ];
    }

    const list = Array.isArray(parsed?.hooks) ? parsed.hooks : [];
    const results: AgentHookManifestEntry[] = [];
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      const rawId = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : `hook-${i}`;
      const id = `${provenance}:${rawId}`;
      const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : rawId;
      const event = typeof raw?.event === 'string' ? raw.event.trim() : '';
      const action = raw?.action === 'audit_note' || raw?.action === 'command' ? raw.action : null;

      if (!SUPPORTED_EVENT_SET.has(event)) {
        results.push({
          id,
          name,
          event: 'pre_tool_use',
          action: 'audit_note',
          provenance,
          enabled: false,
          valid: false,
          supportStatus: 'invalid',
          error: `Unsupported hook event "${event}". Supported: ${SUPPORTED_HOOK_EVENTS.join(', ')}.`,
        });
        continue;
      }
      if (!action) {
        results.push({
          id,
          name,
          event: event as HookLifecycleEvent,
          action: 'audit_note',
          provenance,
          enabled: false,
          valid: false,
          supportStatus: 'invalid',
          error: 'Hook action must be "audit_note" or "command".',
        });
        continue;
      }
      if (action === 'command' && (typeof raw?.command !== 'string' || !raw.command.trim())) {
        results.push({
          id,
          name,
          event: event as HookLifecycleEvent,
          action,
          provenance,
          enabled: false,
          valid: false,
          supportStatus: 'invalid',
          error: 'Command hook must declare a non-empty "command" string.',
        });
        continue;
      }

      const isCommandHook = action === 'command';
      results.push({
        id,
        name,
        event: event as HookLifecycleEvent,
        action,
        command: typeof raw?.command === 'string' ? raw.command.trim() : undefined,
        modifiesFiles: Boolean(raw?.modifiesFiles),
        requiresNetwork: Boolean(raw?.requiresNetwork),
        timeoutMs: Math.min(Math.max(Number(raw?.timeoutMs || DEFAULT_HOOK_TIMEOUT_MS), 500), 15000),
        provenance,
        enabled: !isCommandHook && !disabled.has(id),
        valid: true,
        supportStatus: isCommandHook ? 'unsupported_command_hook' : 'supported_executable',
        error: isCommandHook
          ? 'Unsupported: command hooks require an isolated Docker hook runner and cannot execute directly on the host.'
          : undefined,
      });
    }
    return results;
  }

  public async listHooks(workspacePath?: string): Promise<AgentHookManifestEntry[]> {
    const { disabledIds, enabledBuiltinIds } = this.loadState();
    const builtinHooks: AgentHookManifestEntry[] = BUILTIN_HOOK_TEMPLATES.map((tpl) => {
      const id = `builtin:${tpl.slug}`;
      return {
        id,
        name: tpl.name,
        description: tpl.description,
        event: tpl.event,
        action: tpl.action,
        provenance: 'builtin',
        enabled: enabledBuiltinIds.has(id),
        valid: true,
        supportStatus: 'supported_executable',
      };
    });
    const userHooks = this.parseHooksFile(this.userHooksPath, 'user', disabledIds);
    const wsHooks =
      workspacePath && workspacePath.trim()
        ? this.parseHooksFile(
            path.join(path.resolve(workspacePath), '.gravitron', 'hooks.json'),
            'workspace',
            disabledIds
          )
        : [];
    return [...wsHooks, ...userHooks, ...builtinHooks];
  }

  public async setHookEnabled(
    id: string,
    enabled: boolean,
    workspacePath?: string
  ): Promise<AgentHookManifestEntry[]> {
    const { disabledIds, enabledBuiltinIds } = this.loadState();
    if (id.startsWith('builtin:')) {
      if (enabled) enabledBuiltinIds.add(id);
      else enabledBuiltinIds.delete(id);
    } else {
      if (enabled) disabledIds.delete(id);
      else disabledIds.add(id);
    }
    this.saveState(disabledIds, enabledBuiltinIds);
    return await this.listHooks(workspacePath);
  }

  private readUserHooksRaw(): Array<Record<string, any>> {
    try {
      if (fs.existsSync(this.userHooksPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.userHooksPath, 'utf8'));
        return Array.isArray(parsed?.hooks) ? parsed.hooks : [];
      }
    } catch {
      // treat corrupt file carefully — do not crash
    }
    return [];
  }

  private writeUserHooksRaw(hooks: Array<Record<string, any>>): void {
    const dir = path.dirname(this.userHooksPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.userHooksPath}.tmp.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ hooks }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.userHooksPath);
  }

  public async saveUserHook(params: {
    id?: string;
    name: string;
    event: HookLifecycleEvent;
    action?: 'audit_note' | 'command';
    command?: string;
    workspacePath?: string;
  }): Promise<{ hookId: string; hooks: AgentHookManifestEntry[] }> {
    const name = String(params.name || '').trim();
    if (!name) throw new Error('Hook name is required.');
    if (!SUPPORTED_EVENT_SET.has(params.event)) {
      throw new Error(`Unsupported hook event "${params.event}".`);
    }
    const action = params.action === 'command' ? 'command' : 'audit_note';
    if (action === 'command' && !String(params.command || '').trim()) {
      throw new Error('Command hook requires a non-empty command.');
    }

    const rawId =
      (params.id && params.id.replace(/^user:/, '').trim()) ||
      name
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) ||
      `hook-${Date.now()}`;

    const existing = this.readUserHooksRaw();
    const entry: Record<string, any> = {
      id: rawId,
      name,
      event: params.event,
      action,
      ...(action === 'command' ? { command: String(params.command).trim() } : {}),
    };
    const idx = existing.findIndex((h) => String(h?.id) === rawId);
    if (idx >= 0) existing[idx] = entry;
    else existing.push(entry);

    this.writeUserHooksRaw(existing);
    return { hookId: `user:${rawId}`, hooks: await this.listHooks(params.workspacePath) };
  }

  public async deleteUserHook(params: {
    id: string;
    workspacePath?: string;
  }): Promise<AgentHookManifestEntry[]> {
    if (!params.id || !params.id.startsWith('user:')) {
      throw new Error('Only custom user hooks can be deleted.');
    }
    const rawId = params.id.slice('user:'.length);
    const existing = this.readUserHooksRaw().filter((h) => String(h?.id) !== rawId);
    this.writeUserHooksRaw(existing);
    return await this.listHooks(params.workspacePath);
  }

  public async testHook(params: {
    id: string;
    workspacePath?: string;
  }): Promise<{ ok: boolean; decision: string; message: string }> {
    const hooks = await this.listHooks(params.workspacePath);
    const target = hooks.find((h) => h.id === params.id);
    if (!target) {
      return { ok: false, decision: 'denied', message: 'Hook not found.' };
    }
    if (!target.valid) {
      return { ok: false, decision: 'denied', message: target.error || 'Hook manifest is invalid.' };
    }
    if (target.supportStatus === 'unsupported_command_hook') {
      this.appendAudit({
        hookId: target.id,
        event: target.event,
        workspacePath: params.workspacePath,
        decision: 'denied',
        reason: 'Test blocked: command hooks are unsupported for direct host execution.',
      });
      return {
        ok: false,
        decision: 'denied',
        message: 'Command hooks cannot execute directly on the host (fail-closed).',
      };
    }
    this.appendAudit({
      hookId: target.id,
      event: target.event,
      workspacePath: params.workspacePath,
      decision: 'allowed',
      reason: `Manual hook test succeeded for "${target.name}" (${target.event}).`,
      outputPreview: `Dry-run audit_note verified for ${target.event}.`,
    });
    return {
      ok: true,
      decision: 'allowed',
      message: `Test passed: "${target.name}" recorded an audit_note entry for ${target.event}.`,
    };
  }

  /**
   * Evaluates and executes matching hooks for a lifecycle event under main-process policy.
   * - Prevents recursive invocation
   * - Blocks modifying/command hooks in restricted or untrusted workspaces
   * - Requires explicit approval for command/modifying/network hooks
   * - Fails closed and records every outcome in hooks-audit.jsonl
   */
  public async dispatchEvent(params: {
    event: HookLifecycleEvent;
    workspacePath?: string;
    detail?: string;
    approvedHookIds?: string[];
  }): Promise<{ executed: number; denied: number; errors: string[] }> {
    if (this.activeDepth >= 1) {
      this.appendAudit({
        hookId: 'system',
        event: params.event,
        workspacePath: params.workspacePath,
        decision: 'recursion_blocked',
        reason: 'Recursive hook invocation blocked to prevent infinite event loops.',
      });
      return { executed: 0, denied: 1, errors: ['Recursive hook invocation blocked.'] };
    }

    this.activeDepth += 1;
    let executed = 0;
    let denied = 0;
    const errors: string[] = [];

    try {
      const hooks = (await this.listHooks(params.workspacePath)).filter(
        (h) => h.event === params.event && h.enabled
      );
      const approvedSet = new Set(params.approvedHookIds || []);
      const policy =
        this.executionPolicyService && params.workspacePath
          ? this.executionPolicyService.getWorkspacePolicy(params.workspacePath)
          : null;
      const isPolicyCorrupt = this.executionPolicyService?.isPolicyStoreCorrupt() ?? false;
      const trustState = policy?.trustState ?? 'untrusted';

      for (const hook of hooks) {
        if (!hook.valid) {
          denied += 1;
          this.appendAudit({
            hookId: hook.id,
            event: params.event,
            workspacePath: params.workspacePath,
            decision: 'denied',
            reason: hook.error || 'Malformed hook manifest (fail-closed).',
          });
          continue;
        }

        const isPrivileged = hook.action === 'command' || hook.modifiesFiles || hook.requiresNetwork;

        if (isPolicyCorrupt || (hook.provenance === 'workspace' && trustState !== 'trusted')) {
          denied += 1;
          const reason = `Hook "${hook.name}" blocked: workspace trust state is "${trustState}".`;
          errors.push(reason);
          this.appendAudit({
            hookId: hook.id,
            event: params.event,
            workspacePath: params.workspacePath,
            decision: 'denied',
            reason,
          });
          continue;
        }

        if (isPrivileged && trustState === 'restricted') {
          denied += 1;
          const reason = `Privileged/modifying hook "${hook.name}" is prohibited in restricted workspaces.`;
          errors.push(reason);
          this.appendAudit({
            hookId: hook.id,
            event: params.event,
            workspacePath: params.workspacePath,
            decision: 'denied',
            reason,
          });
          continue;
        }

        if (isPrivileged && !approvedSet.has(hook.id)) {
          denied += 1;
          const reason = `Hook "${hook.name}" requires explicit user approval before executing privileged actions.`;
          errors.push(reason);
          this.appendAudit({
            hookId: hook.id,
            event: params.event,
            workspacePath: params.workspacePath,
            decision: 'denied',
            reason,
          });
          continue;
        }

        if (hook.action === 'audit_note') {
          executed += 1;
          const preview = String(params.detail || `Event ${params.event}`).slice(0, MAX_HOOK_OUTPUT_BYTES);
          this.appendAudit({
            hookId: hook.id,
            event: params.event,
            workspacePath: params.workspacePath,
            decision: 'allowed',
            reason: 'Non-modifying audit_note hook executed safely.',
            outputPreview: preview,
          });
          continue;
        }

        // Command hooks are NOT executed as raw arbitrary shell in Electron main;
        // fail closed with explicit message noting isolated command policy boundary.
        denied += 1;
        const reason = `Approved command hook "${hook.name}" cannot run directly in Electron main process; route through isolated tool execution.`;
        errors.push(reason);
        this.appendAudit({
          hookId: hook.id,
          event: params.event,
          workspacePath: params.workspacePath,
          decision: 'denied',
          reason,
        });
      }
    } finally {
      this.activeDepth = Math.max(0, this.activeDepth - 1);
    }

    return { executed, denied, errors };
  }

  public registerHandlers(): IpcHandlerRegistration[] {
    return [
      {
        channel: Channels.Hooks.ListRequest,
        handler: async (p?: { workspacePath?: string }) => await this.listHooks(p?.workspacePath),
      },
      {
        channel: Channels.Hooks.SetEnabledRequest,
        handler: async (p: { id: string; enabled: boolean; workspacePath?: string }) =>
          await this.setHookEnabled(p.id, Boolean(p.enabled), p.workspacePath),
      },
      {
        channel: Channels.Hooks.GetAuditLogRequest,
        handler: async (p?: { limit?: number }) => await this.getAuditLog(p?.limit),
      },
      {
        channel: Channels.Hooks.SaveHookRequest,
        handler: async (p: {
          id?: string;
          name: string;
          event: HookLifecycleEvent;
          action?: 'audit_note' | 'command';
          command?: string;
          workspacePath?: string;
        }) => await this.saveUserHook(p),
      },
      {
        channel: Channels.Hooks.DeleteHookRequest,
        handler: async (p: { id: string; workspacePath?: string }) =>
          await this.deleteUserHook(p),
      },
      {
        channel: Channels.Hooks.TestHookRequest,
        handler: async (p: { id: string; workspacePath?: string }) => await this.testHook(p),
      },
    ];
  }
}
