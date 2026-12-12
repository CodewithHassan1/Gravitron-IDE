import { AgentProtocol } from '@ag/protocol';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { resolveSafeWorkspacePath } from './AgentCheckpointService';

export const ALL_TOOL_PERMISSION_CATEGORIES: readonly AgentProtocol.ToolPermissionCategory[] = [
  'file_read',
  'file_write',
  'file_delete',
  'terminal_execute',
  'network_access',
  'browser_action',
  'mcp_delegation',
] as const;

const VALID_TRUST_STATES = new Set<AgentProtocol.WorkspaceTrustState>([
  'untrusted',
  'trusted',
  'restricted',
]);

const VALID_PERSISTED_RULES = new Set<AgentProtocol.ToolPermissionRule>([
  'ask',
  'allow_workspace',
  'deny',
]);

const VALID_CATEGORIES = new Set<AgentProtocol.ToolPermissionCategory>(
  ALL_TOOL_PERMISSION_CATEGORIES
);

const MAX_AUDIT_FILE_BYTES = 2 * 1024 * 1024; // 2 MB rotation threshold
const MAX_AUDIT_ENTRIES_BEFORE_ROTATE = 2000;

const VALID_ISOLATION_MODES = new Set<AgentProtocol.WorkspaceIsolationMode>([
  'local_host_unsandboxed',
  'docker_isolated',
]);

interface StoredWorkspacePolicy {
  canonicalWorkspaceId: string;
  workspacePath: string;
  trustState: AgentProtocol.WorkspaceTrustState;
  isolationMode?: AgentProtocol.WorkspaceIsolationMode;
  updatedAt: number;
  permissions: Partial<Record<AgentProtocol.ToolPermissionCategory, AgentProtocol.ToolPermissionRule>>;
}

interface PersistedPolicyDocument {
  version: 1;
  workspaces: Record<string, StoredWorkspacePolicy>;
}

export interface CanonicalWorkspaceResolution {
  canonicalWorkspaceId: string;
  canonicalPath: string;
  pathValid: boolean;
  warning?: string;
}

export interface ClassifiedToolOperation {
  category: AgentProtocol.ToolPermissionCategory;
  riskLevel: AgentProtocol.ExecutionRiskLevel;
  executionEnvironment: AgentProtocol.ExecutionEnvironmentKind;
  destructive: boolean;
  resourceSummary: string;
  targetPath?: string;
  targetCwd?: string;
}

const DESTRUCTIVE_COMMAND_PATTERNS: RegExp[] = [
  /(^|[;&|]\s*|\s)rm\s+[^\n]*(-[a-z]*[rf]|--force|--recursive)/i,
  /(^|[;&|]\s*|\s)rm\s+[^\n]+/i,
  /(^|[;&|]\s*|\s)(del|erase|rmdir|rd)\s+/i,
  /\bremove-item\b/i,
  /\bclear-content\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bgit\s+push\s+[^\n]*(--force|-f)\b/i,
  /\b(format|mkfs|fdisk|diskpart)\b/i,
  /\bdd\s+if=/i,
  /\b(shutdown|reboot|halt|poweroff)\b/i,
  /\bdrop\s+(table|database|schema)\b/i,
  /\btruncate\s+table\b/i,
  /\bchmod\s+-R\s+777\b/i,
  /\bchown\s+-R\b/i,
];

const NETWORK_COMMAND_PATTERNS: RegExp[] = [
  /(^|[;&|]\s*|\s)(curl|wget|ssh|scp|sftp|nc|netcat|telnet|ftp)\b/i,
  /\b(invoke-webrequest|invoke-restmethod|iwr|irm)\b/i,
  /\b(npm|pnpm|yarn)\s+publish\b/i,
  /\bgit\s+(push|pull|fetch|clone)\b/i,
];

const READ_ONLY_TOOLS = new Set([
  'read_file',
  'search_workspace',
  'find_definition',
  'find_references',
  'get_repository_map',
  'semantic_search',
]);

export function redactSensitiveSummary(input: string): string {
  if (!input) return '';
  let text = input;
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  text = text.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  text = text.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]');
  text = text.replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_API_KEY]');
  text = text.replace(/sk-[A-Za-z0-9\-_]{16,}/g, '[REDACTED_API_KEY]');
  text = text.replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED_TOKEN]');
  text = text.replace(/xox[baprs]-[A-Za-z0-9\-]{10,}/g, '[REDACTED_TOKEN]');
  text = text.replace(
    /((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,&;]+)/gi,
    '$1[REDACTED]'
  );
  if (text.length > 500) {
    text = text.slice(0, 497) + '...';
  }
  return text;
}

export function resolveCanonicalWorkspace(workspacePath: string): CanonicalWorkspaceResolution {
  if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
    return {
      canonicalWorkspaceId: 'invalid:empty',
      canonicalPath: '',
      pathValid: false,
      warning: 'Workspace path is empty or invalid; failing closed to Untrusted.',
    };
  }

  const trimmed = workspacePath.trim();
  const resolved = path.resolve(trimmed);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return {
        canonicalWorkspaceId: `invalid:${createHash('sha256').update(resolved).digest('hex').slice(0, 16)}`,
        canonicalPath: resolved,
        pathValid: false,
        warning: 'Workspace path is not a directory; failing closed to Untrusted.',
      };
    }
    const realPath =
      typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved);
    const normalized = (process.platform === 'win32' ? realPath.toLowerCase() : realPath).replace(
      /[\\/]+$/,
      ''
    );
    const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 24);
    return {
      canonicalWorkspaceId: `ws_${hash}`,
      canonicalPath: realPath,
      pathValid: true,
    };
  } catch {
    const normalizedFallback = (
      process.platform === 'win32' ? resolved.toLowerCase() : resolved
    ).replace(/[\\/]+$/, '');
    const hash = createHash('sha256').update(normalizedFallback).digest('hex').slice(0, 24);
    return {
      canonicalWorkspaceId: `missing_${hash}`,
      canonicalPath: resolved,
      pathValid: false,
      warning: 'Workspace directory does not exist or has moved; failing closed to Untrusted.',
    };
  }
}

export function classifyToolOperation(
  toolName: string,
  args: unknown
): ClassifiedToolOperation {
  const safeArgs = (args && typeof args === 'object' ? args : {}) as Record<string, any>;

  if (READ_ONLY_TOOLS.has(toolName)) {
    const targetPath = typeof safeArgs.path === 'string' ? safeArgs.path : undefined;
    const summary = targetPath
      ? `${toolName}(${targetPath})`
      : typeof safeArgs.query === 'string'
        ? `${toolName}(query="${safeArgs.query}")`
        : typeof safeArgs.symbolName === 'string'
          ? `${toolName}(symbol="${safeArgs.symbolName}")`
          : toolName;
    return {
      category: 'file_read',
      riskLevel: 'low',
      executionEnvironment: 'workspace_fs',
      destructive: false,
      resourceSummary: redactSensitiveSummary(summary),
      targetPath,
    };
  }

  if (toolName === 'write_file') {
    const targetPath = typeof safeArgs.path === 'string' ? safeArgs.path : undefined;
    return {
      category: 'file_write',
      riskLevel: 'medium',
      executionEnvironment: 'workspace_fs',
      destructive: false,
      resourceSummary: redactSensitiveSummary(`write_file(${targetPath || '<unknown>'})`),
      targetPath,
    };
  }

  if (toolName === 'delete_file' || toolName === 'remove_file') {
    const targetPath = typeof safeArgs.path === 'string' ? safeArgs.path : undefined;
    return {
      category: 'file_delete',
      riskLevel: 'critical',
      executionEnvironment: 'workspace_fs',
      destructive: true,
      resourceSummary: redactSensitiveSummary(`${toolName}(${targetPath || '<unknown>'})`),
      targetPath,
    };
  }

  if (toolName === 'execute_command') {
    const command = typeof safeArgs.command === 'string' ? safeArgs.command.trim() : '';
    const cwd = typeof safeArgs.cwd === 'string' ? safeArgs.cwd.trim() : undefined;
    const isDestructive = DESTRUCTIVE_COMMAND_PATTERNS.some((re) => re.test(command));
    const isNetwork = !isDestructive && NETWORK_COMMAND_PATTERNS.some((re) => re.test(command));
    const summary = cwd ? `${command} (cwd: ${cwd})` : command || '<empty command>';

    if (isDestructive) {
      return {
        category: 'file_delete',
        riskLevel: 'critical',
        executionEnvironment: 'local_host_unsandboxed',
        destructive: true,
        resourceSummary: redactSensitiveSummary(summary),
        targetCwd: cwd,
      };
    }
    if (isNetwork) {
      return {
        category: 'network_access',
        riskLevel: 'high',
        executionEnvironment: 'local_host_unsandboxed',
        destructive: false,
        resourceSummary: redactSensitiveSummary(summary),
        targetCwd: cwd,
      };
    }
    return {
      category: 'terminal_execute',
      riskLevel: 'high',
      executionEnvironment: 'local_host_unsandboxed',
      destructive: false,
      resourceSummary: redactSensitiveSummary(summary),
      targetCwd: cwd,
    };
  }

  if (toolName === 'extend_command_timeout') {
    return {
      category: 'terminal_execute',
      riskLevel: 'medium',
      executionEnvironment: 'local_host_unsandboxed',
      destructive: false,
      resourceSummary: redactSensitiveSummary(
        `extend_command_timeout(${safeArgs.commandId || ''})`
      ),
    };
  }

  if (/browser/i.test(toolName)) {
    return {
      category: 'browser_action',
      riskLevel: 'high',
      executionEnvironment: 'remote_specialist',
      destructive: false,
      resourceSummary: redactSensitiveSummary(
        `${toolName}(${typeof safeArgs.url === 'string' ? safeArgs.url : typeof safeArgs.task === 'string' ? safeArgs.task : 'remote browser task'})`
      ),
    };
  }

  // Known MCP/AgentRouter specialist delegation or unknown tool
  const isKnownSpecialist = new Set([
    'softwareengineeringexpert',
    'sandboxcodingagent',
    'taskplanner',
    'constructivecritic',
    'researchagent',
    'reasoningdelegationhigh',
    'wait_for_task',
    'discover_agents',
  ]).has(toolName);

  if (isKnownSpecialist) {
    return {
      category: 'mcp_delegation',
      riskLevel: 'medium',
      executionEnvironment: 'remote_specialist',
      destructive: false,
      resourceSummary: redactSensitiveSummary(
        `${toolName}(${typeof safeArgs.task === 'string' ? safeArgs.task : typeof safeArgs.prompt === 'string' ? safeArgs.prompt : 'specialist delegation'})`
      ),
    };
  }

  // Unknown tool: fail closed as high-risk terminal_execute
  return {
    category: 'terminal_execute',
    riskLevel: 'high',
    executionEnvironment: 'local_host_unsandboxed',
    destructive: false,
    resourceSummary: redactSensitiveSummary(`unknown_tool:${toolName}`),
  };
}

export class ExecutionPolicyService {
  private readonly policyFilePath: string;
  private readonly auditFilePath: string;
  private readonly baseDir: string;
  private policyDoc: PersistedPolicyDocument = { version: 1, workspaces: {} };
  private storeCorrupt = false;
  private sessionGrants = new Map<
    string,
    Map<AgentProtocol.ToolPermissionCategory, 'allow_session' | 'deny'>
  >();

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    fs.mkdirSync(baseDir, { recursive: true });
    this.policyFilePath = path.join(baseDir, 'execution-trust-policy.json');
    this.auditFilePath = path.join(baseDir, 'execution-audit-log.jsonl');
    this.loadPolicyFromDisk();
  }

  private loadPolicyFromDisk(): void {
    this.storeCorrupt = false;
    if (!fs.existsSync(this.policyFilePath)) {
      this.policyDoc = { version: 1, workspaces: {} };
      return;
    }

    try {
      const raw = fs.readFileSync(this.policyFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.version !== 1 ||
        !parsed.workspaces ||
        typeof parsed.workspaces !== 'object' ||
        Array.isArray(parsed.workspaces)
      ) {
        this.storeCorrupt = true;
        this.policyDoc = { version: 1, workspaces: {} };
        return;
      }

      const validatedWorkspaces: Record<string, StoredWorkspacePolicy> = {};
      for (const [key, entry] of Object.entries(parsed.workspaces)) {
        if (!entry || typeof entry !== 'object') {
          this.storeCorrupt = true;
          continue;
        }
        const rec = entry as Record<string, any>;
        if (
          typeof rec.canonicalWorkspaceId !== 'string' ||
          rec.canonicalWorkspaceId !== key ||
          typeof rec.workspacePath !== 'string' ||
          !VALID_TRUST_STATES.has(rec.trustState)
        ) {
          this.storeCorrupt = true;
          continue;
        }

        const validatedPerms: Partial<
          Record<AgentProtocol.ToolPermissionCategory, AgentProtocol.ToolPermissionRule>
        > = {};
        if (rec.permissions && typeof rec.permissions === 'object' && !Array.isArray(rec.permissions)) {
          for (const [cat, rule] of Object.entries(rec.permissions)) {
            if (!VALID_CATEGORIES.has(cat as AgentProtocol.ToolPermissionCategory)) {
              this.storeCorrupt = true;
              continue;
            }
            if (!VALID_PERSISTED_RULES.has(rule as AgentProtocol.ToolPermissionRule)) {
              this.storeCorrupt = true;
              continue;
            }
            // Destructive category may NEVER hold persisted allow_workspace
            if (cat === 'file_delete' && rule === 'allow_workspace') {
              this.storeCorrupt = true;
              validatedPerms['file_delete'] = 'ask';
              continue;
            }
            validatedPerms[cat as AgentProtocol.ToolPermissionCategory] =
              rule as AgentProtocol.ToolPermissionRule;
          }
        } else if (rec.permissions !== undefined) {
          this.storeCorrupt = true;
        }

        const isolationMode: AgentProtocol.WorkspaceIsolationMode =
          rec.isolationMode === undefined
            ? 'local_host_unsandboxed'
            : VALID_ISOLATION_MODES.has(rec.isolationMode)
              ? rec.isolationMode
              : ((this.storeCorrupt = true), 'local_host_unsandboxed');

        validatedWorkspaces[key] = {
          canonicalWorkspaceId: rec.canonicalWorkspaceId,
          workspacePath: rec.workspacePath,
          trustState: rec.trustState,
          isolationMode,
          updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : Date.now(),
          permissions: validatedPerms,
        };
      }

      this.policyDoc = {
        version: 1,
        workspaces: validatedWorkspaces,
      };
    } catch {
      this.storeCorrupt = true;
      this.policyDoc = { version: 1, workspaces: {} };
    }
  }

  private persistPolicyAtomically(): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    const tmpPath = `${this.policyFilePath}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.policyDoc, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.policyFilePath);
    this.storeCorrupt = false;
  }

  public isPolicyStoreCorrupt(): boolean {
    return this.storeCorrupt;
  }

  public isPathWithinRestrictedWorkspace(targetPath: string): boolean {
    if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
      return false;
    }
    let normalizedTarget: string;
    try {
      const resolved = path.resolve(targetPath.trim());
      const real = fs.existsSync(resolved)
        ? typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(resolved)
          : fs.realpathSync(resolved)
        : resolved;
      normalizedTarget = (process.platform === 'win32' ? real.toLowerCase() : real).replace(
        /[\\/]+$/,
        ''
      );
    } catch {
      return false;
    }

    for (const ws of Object.values(this.policyDoc.workspaces)) {
      if (ws.trustState !== 'restricted' || !ws.workspacePath) continue;
      let normalizedRoot: string;
      try {
        const realRoot = fs.existsSync(ws.workspacePath)
          ? typeof fs.realpathSync.native === 'function'
            ? fs.realpathSync.native(ws.workspacePath)
            : fs.realpathSync(ws.workspacePath)
          : path.resolve(ws.workspacePath);
        normalizedRoot = (process.platform === 'win32' ? realRoot.toLowerCase() : realRoot).replace(
          /[\\/]+$/,
          ''
        );
      } catch {
        continue;
      }
      if (
        normalizedTarget === normalizedRoot ||
        normalizedTarget.startsWith(normalizedRoot + path.sep)
      ) {
        return true;
      }
    }
    return false;
  }

  public getWorkspacePolicy(
    workspacePath: string,
    sessionId?: string
  ): AgentProtocol.WorkspaceTrustPolicyRecord {
    const resolved = resolveCanonicalWorkspace(workspacePath);
    if (!resolved.pathValid) {
      return {
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        workspacePath: resolved.canonicalPath || workspacePath,
        trustState: 'untrusted',
        updatedAt: Date.now(),
        permissions: {},
        pathValid: false,
        warning: resolved.warning,
      };
    }

    if (this.storeCorrupt) {
      return {
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        workspacePath: resolved.canonicalPath,
        trustState: 'untrusted',
        updatedAt: Date.now(),
        permissions: {},
        pathValid: true,
        warning:
          'Stored workspace trust policy was malformed or corrupted; failing closed to Untrusted until updated.',
      };
    }

    const stored = this.policyDoc.workspaces[resolved.canonicalWorkspaceId];
    const sessMap = sessionId ? this.sessionGrants.get(sessionId) : undefined;
    const activeSessionGrants: Partial<
      Record<AgentProtocol.ToolPermissionCategory, 'allow_session'>
    > = {};
    if (sessMap) {
      for (const [cat, grant] of sessMap.entries()) {
        if (grant === 'allow_session' && cat !== 'network_access') {
          activeSessionGrants[cat] = 'allow_session';
        }
      }
    }

    if (!stored) {
      return {
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        workspacePath: resolved.canonicalPath,
        trustState: 'untrusted',
        isolationMode: 'local_host_unsandboxed',
        updatedAt: 0,
        permissions: {},
        sessionGrants: Object.keys(activeSessionGrants).length > 0 ? activeSessionGrants : undefined,
        pathValid: true,
      };
    }

    return {
      canonicalWorkspaceId: stored.canonicalWorkspaceId,
      workspacePath: resolved.canonicalPath,
      trustState: stored.trustState,
      isolationMode: stored.isolationMode || 'local_host_unsandboxed',
      updatedAt: stored.updatedAt,
      permissions: {
        ...stored.permissions,
        ...(stored.permissions.network_access === 'allow_workspace'
          ? { network_access: 'ask' as const }
          : {}),
      },
      sessionGrants: Object.keys(activeSessionGrants).length > 0 ? activeSessionGrants : undefined,
      pathValid: true,
    };
  }

  public setWorkspaceTrust(
    workspacePath: string,
    trustState: AgentProtocol.WorkspaceTrustState
  ): AgentProtocol.WorkspaceTrustPolicyRecord {
    if (!VALID_TRUST_STATES.has(trustState)) {
      throw new Error(`Invalid workspace trust state: ${String(trustState)}`);
    }
    const resolved = resolveCanonicalWorkspace(workspacePath);
    if (!resolved.pathValid) {
      throw new Error(resolved.warning || `Cannot set trust for invalid workspace path: ${workspacePath}`);
    }

    const existing = this.policyDoc.workspaces[resolved.canonicalWorkspaceId];
    const nextPermissions =
      trustState === 'trusted' ? { ...(existing?.permissions || {}) } : {};

    // When downgrading from trusted to untrusted/restricted, preserve explicit deny rules only
    if (trustState !== 'trusted' && existing?.permissions) {
      for (const [cat, rule] of Object.entries(existing.permissions)) {
        if (rule === 'deny') {
          nextPermissions[cat as AgentProtocol.ToolPermissionCategory] = 'deny';
        }
      }
    }

    this.policyDoc.workspaces[resolved.canonicalWorkspaceId] = {
      canonicalWorkspaceId: resolved.canonicalWorkspaceId,
      workspacePath: resolved.canonicalPath,
      trustState,
      isolationMode: existing?.isolationMode || 'local_host_unsandboxed',
      updatedAt: Date.now(),
      permissions: nextPermissions,
    };
    this.persistPolicyAtomically();
    return this.getWorkspacePolicy(workspacePath);
  }

  public setWorkspaceIsolationMode(
    workspacePath: string,
    isolationMode: AgentProtocol.WorkspaceIsolationMode
  ): AgentProtocol.WorkspaceTrustPolicyRecord {
    if (!VALID_ISOLATION_MODES.has(isolationMode)) {
      throw new Error(`Invalid workspace isolation mode: ${String(isolationMode)}`);
    }
    const resolved = resolveCanonicalWorkspace(workspacePath);
    if (!resolved.pathValid) {
      throw new Error(
        resolved.warning || `Cannot set isolation mode for invalid workspace path: ${workspacePath}`
      );
    }

    const existing = this.policyDoc.workspaces[resolved.canonicalWorkspaceId] || {
      canonicalWorkspaceId: resolved.canonicalWorkspaceId,
      workspacePath: resolved.canonicalPath,
      trustState: 'untrusted' as AgentProtocol.WorkspaceTrustState,
      updatedAt: Date.now(),
      permissions: {},
    };
    existing.isolationMode = isolationMode;
    existing.updatedAt = Date.now();
    this.policyDoc.workspaces[resolved.canonicalWorkspaceId] = existing;
    this.persistPolicyAtomically();
    return this.getWorkspacePolicy(workspacePath);
  }

  public setToolPermission(
    workspacePath: string,
    category: AgentProtocol.ToolPermissionCategory,
    rule: AgentProtocol.ToolPermissionRule,
    sessionId?: string
  ): AgentProtocol.WorkspaceTrustPolicyRecord {
    if (!VALID_CATEGORIES.has(category)) {
      throw new Error(`Invalid tool permission category: ${String(category)}`);
    }
    const resolved = resolveCanonicalWorkspace(workspacePath);
    if (!resolved.pathValid) {
      throw new Error(resolved.warning || `Cannot set tool permission for invalid workspace: ${workspacePath}`);
    }

    const current = this.getWorkspacePolicy(workspacePath, sessionId);

    if (rule === 'allow_session') {
      if (!sessionId) {
        throw new Error('sessionId is required for allow_session permission grants');
      }
      if (current.trustState !== 'trusted') {
        throw new Error('Session-wide allow grants are only permitted in Trusted workspaces.');
      }
      if (category === 'file_delete') {
        throw new Error('Destructive operations cannot receive broad session grants.');
      }
      if (category === 'network_access') {
        throw new Error('Network access cannot receive broad session grants without an execution-bound egress policy.');
      }
      if (current.permissions[category] === 'deny') {
        throw new Error(`Category '${category}' is explicitly denied for this workspace.`);
      }
      let map = this.sessionGrants.get(sessionId);
      if (!map) {
        map = new Map();
        this.sessionGrants.set(sessionId, map);
      }
      map.set(category, 'allow_session');
      return this.getWorkspacePolicy(workspacePath, sessionId);
    }

    if (!VALID_PERSISTED_RULES.has(rule)) {
      throw new Error(`Invalid tool permission rule: ${String(rule)}`);
    }

    if (category === 'file_delete' && rule === 'allow_workspace') {
      throw new Error(
        'Destructive / file deletion operations cannot be persistently auto-allowed for a workspace.'
      );
    }

    if (category === 'network_access' && rule === 'allow_workspace') {
      throw new Error('Network access cannot be persistently allowed without an execution-bound egress policy. Use per-operation approval or deny.');
    }

    if (rule === 'allow_workspace' && current.trustState !== 'trusted') {
      throw new Error(
        `Cannot grant persistent workspace allowance while workspace trust is '${current.trustState}'. Trust the workspace first.`
      );
    }

    const existing = this.policyDoc.workspaces[resolved.canonicalWorkspaceId] || {
      canonicalWorkspaceId: resolved.canonicalWorkspaceId,
      workspacePath: resolved.canonicalPath,
      trustState: 'untrusted' as AgentProtocol.WorkspaceTrustState,
      updatedAt: Date.now(),
      permissions: {},
    };

    existing.permissions[category] = rule;
    existing.updatedAt = Date.now();
    this.policyDoc.workspaces[resolved.canonicalWorkspaceId] = existing;

    // If explicitly set to deny or ask, clear any conflicting session grant
    if ((rule === 'deny' || rule === 'ask') && sessionId) {
      this.sessionGrants.get(sessionId)?.delete(category);
    }

    this.persistPolicyAtomically();
    return this.getWorkspacePolicy(workspacePath, sessionId);
  }

  public revokeWorkspacePermissions(
    workspacePath: string,
    options?: { revokeTrust?: boolean; sessionId?: string }
  ): AgentProtocol.WorkspaceTrustPolicyRecord {
    const resolved = resolveCanonicalWorkspace(workspacePath);
    if (!resolved.pathValid) {
      return this.getWorkspacePolicy(workspacePath);
    }

    if (options?.sessionId) {
      this.sessionGrants.delete(options.sessionId);
    } else {
      // Clear all active session grants when workspace permissions are revoked globally
      this.sessionGrants.clear();
    }

    const existing = this.policyDoc.workspaces[resolved.canonicalWorkspaceId];
    if (existing) {
      existing.permissions = {};
      if (options?.revokeTrust) {
        existing.trustState = 'untrusted';
      }
      existing.updatedAt = Date.now();
      this.persistPolicyAtomically();
    }

    return this.getWorkspacePolicy(workspacePath, options?.sessionId);
  }

  public endSession(sessionId: string): void {
    if (!sessionId) return;
    this.sessionGrants.delete(sessionId);
  }

  public applyApprovalDecision(params: {
    workspacePath: string;
    sessionId: string;
    category: AgentProtocol.ToolPermissionCategory;
    destructive: boolean;
    approved: boolean;
    scope?: AgentProtocol.ApprovalDecisionScope;
  }): { effectiveApproved: boolean; appliedScope: AgentProtocol.ApprovalDecisionScope } {
    const { workspacePath, sessionId, category, destructive, approved } = params;
    const requestedScope: AgentProtocol.ApprovalDecisionScope =
      params.scope || (approved ? 'once' : 'deny_once');

    if (!approved || requestedScope === 'deny_once' || requestedScope === 'deny_workspace') {
      if (requestedScope === 'deny_workspace') {
        try {
          this.setToolPermission(workspacePath, category, 'deny', sessionId);
        } catch {
          // If workspace path invalid, still deny
        }
        return { effectiveApproved: false, appliedScope: 'deny_workspace' };
      }
      return { effectiveApproved: false, appliedScope: 'deny_once' };
    }

    if (category === 'network_access' && requestedScope !== 'once') {
      return { effectiveApproved: true, appliedScope: 'once' };
    }

    const policy = this.getWorkspacePolicy(workspacePath, sessionId);
    // Never allow a renderer to forge an approval when workspace policy explicitly denies or restricts
    if (
      !policy.pathValid ||
      this.storeCorrupt ||
      policy.permissions[category] === 'deny' ||
      (policy.trustState === 'restricted' && category !== 'file_read') ||
      (policy.trustState === 'untrusted' && destructive)
    ) {
      return { effectiveApproved: false, appliedScope: 'deny_once' };
    }

    if (requestedScope === 'session') {
      if (policy.trustState === 'trusted' && !destructive && category !== 'file_delete') {
        this.setToolPermission(workspacePath, category, 'allow_session', sessionId);
        return { effectiveApproved: true, appliedScope: 'session' };
      }
      return { effectiveApproved: true, appliedScope: 'once' };
    }

    if (requestedScope === 'workspace') {
      if (policy.trustState === 'trusted' && !destructive && category !== 'file_delete') {
        this.setToolPermission(workspacePath, category, 'allow_workspace', sessionId);
        return { effectiveApproved: true, appliedScope: 'workspace' };
      }
      return { effectiveApproved: true, appliedScope: 'once' };
    }

    return { effectiveApproved: true, appliedScope: 'once' };
  }

  public evaluateToolPermission(params: {
    workspacePath: string;
    sessionId?: string;
    toolName: string;
    arguments: unknown;
    autoApproveRequested?: boolean;
    isLongRunningCommand?: boolean;
  }): AgentProtocol.ToolPermissionEvaluation {
    const classified = classifyToolOperation(params.toolName, params.arguments);
    const resolved = resolveCanonicalWorkspace(params.workspacePath);

    if (!resolved.pathValid) {
      return {
        decision: 'deny',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'untrusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'fail_closed',
        reason: resolved.warning || 'Workspace path is invalid or missing; failing closed.',
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: [],
        resourceSummary: classified.resourceSummary,
        destructive: classified.destructive,
      };
    }

    // Revalidate filesystem containment & symlink boundaries immediately before execution
    if (classified.targetPath) {
      try {
        resolveSafeWorkspacePath(resolved.canonicalPath, classified.targetPath);
      } catch (err: any) {
        return {
          decision: 'deny',
          category: classified.category,
          riskLevel: 'critical',
          workspaceTrust: this.getWorkspacePolicy(params.workspacePath, params.sessionId).trustState,
          canonicalWorkspaceId: resolved.canonicalWorkspaceId,
          approvalSource: 'fail_closed',
          reason: err?.message || `Target path '${classified.targetPath}' escapes workspace boundary.`,
          executionEnvironment: classified.executionEnvironment,
          allowedScopes: [],
          resourceSummary: classified.resourceSummary,
          destructive: classified.destructive,
        };
      }
    }

    if (classified.targetCwd) {
      try {
        const candidate = path.isAbsolute(classified.targetCwd)
          ? path.resolve(classified.targetCwd)
          : resolveSafeWorkspacePath(resolved.canonicalPath, classified.targetCwd);
        const rel = path.relative(resolved.canonicalPath, candidate);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error(`OUTSIDE WORKSPACE: cwd '${classified.targetCwd}' escapes workspace root.`);
        }
        if (fs.existsSync(candidate)) {
          const realCandidate = fs.realpathSync(candidate);
          const relReal = path.relative(resolved.canonicalPath, realCandidate);
          if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
            throw new Error(`Symlink escape: cwd '${classified.targetCwd}' resolves outside workspace.`);
          }
        }
      } catch (err: any) {
        return {
          decision: 'deny',
          category: classified.category,
          riskLevel: 'critical',
          workspaceTrust: this.getWorkspacePolicy(params.workspacePath, params.sessionId).trustState,
          canonicalWorkspaceId: resolved.canonicalWorkspaceId,
          approvalSource: 'fail_closed',
          reason: err?.message || `Working directory '${classified.targetCwd}' escapes workspace.`,
          executionEnvironment: classified.executionEnvironment,
          allowedScopes: [],
          resourceSummary: classified.resourceSummary,
          destructive: classified.destructive,
        };
      }
    }

    // Fail closed if policy store was malformed/corrupted
    if (this.storeCorrupt) {
      return {
        decision: 'deny',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'untrusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'fail_closed',
        reason: 'Persisted execution policy file is malformed; failing closed until reset.',
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: [],
        resourceSummary: classified.resourceSummary,
        destructive: classified.destructive,
      };
    }

    const policy = this.getWorkspacePolicy(params.workspacePath, params.sessionId);
    const effectiveEnv: AgentProtocol.ExecutionEnvironmentKind =
      classified.executionEnvironment === 'local_host_unsandboxed' &&
      policy.isolationMode === 'docker_isolated'
        ? 'docker_isolated'
        : classified.executionEnvironment;
    classified.executionEnvironment = effectiveEnv;
    const workspaceRule = policy.permissions[classified.category];
    const sessionRule = params.sessionId
      ? this.sessionGrants.get(params.sessionId)?.get(classified.category)
      : undefined;

    // 1. Explicit deny ALWAYS wins (cannot be bypassed by policy_auto or trust)
    if (workspaceRule === 'deny' || sessionRule === 'deny') {
      return {
        decision: 'deny',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: policy.trustState,
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'explicit_deny',
        reason: `Tool category '${classified.category}' is explicitly denied by workspace policy.`,
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: [],
        resourceSummary: classified.resourceSummary,
        destructive: classified.destructive,
      };
    }

    // 2. Restricted workspace: read-only inspection only; all writes/commands/network/MCP denied
    if (policy.trustState === 'restricted') {
      if (classified.category === 'file_read' && workspaceRule !== 'ask') {
        return {
          decision: 'allow',
          category: classified.category,
          riskLevel: classified.riskLevel,
          workspaceTrust: 'restricted',
          canonicalWorkspaceId: resolved.canonicalWorkspaceId,
          approvalSource: 'policy_auto',
          reason: 'Read-only workspace inspection permitted in Restricted workspace.',
          executionEnvironment: classified.executionEnvironment,
          allowedScopes: ['once', 'deny_once', 'deny_workspace'],
          resourceSummary: classified.resourceSummary,
          destructive: false,
        };
      }
      return {
        decision: 'deny',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'restricted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'trust_restriction',
        reason: `Workspace is in Restricted mode; '${classified.category}' operations are blocked.`,
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: [],
        resourceSummary: classified.resourceSummary,
        destructive: classified.destructive,
      };
    }

    if (classified.category === 'network_access') {
      return {
        decision: 'ask',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: policy.trustState,
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'manual_required',
        reason: 'Network operations require per-operation approval because shell egress is not covered by the extension EgressGuard.',
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: ['once', 'deny_once', 'deny_workspace'],
        resourceSummary: classified.resourceSummary,
        destructive: false,
      };
    }

    // 3. Untrusted workspace: reads allowed (unless ask), destructive denied, all other ops require manual once-only approval
    if (policy.trustState === 'untrusted') {
      if (classified.category === 'file_read') {
        if (workspaceRule === 'ask') {
          return {
            decision: 'ask',
            category: classified.category,
            riskLevel: classified.riskLevel,
            workspaceTrust: 'untrusted',
            canonicalWorkspaceId: resolved.canonicalWorkspaceId,
            approvalSource: 'manual_required',
            reason: 'File reads require confirmation under current workspace permission rule.',
            executionEnvironment: classified.executionEnvironment,
            allowedScopes: ['once', 'deny_once', 'deny_workspace'],
            resourceSummary: classified.resourceSummary,
            destructive: false,
          };
        }
        return {
          decision: 'allow',
          category: classified.category,
          riskLevel: classified.riskLevel,
          workspaceTrust: 'untrusted',
          canonicalWorkspaceId: resolved.canonicalWorkspaceId,
          approvalSource: 'policy_auto',
          reason: 'Read-only workspace inspection permitted in Untrusted workspace.',
          executionEnvironment: classified.executionEnvironment,
          allowedScopes: ['once', 'deny_once', 'deny_workspace'],
          resourceSummary: classified.resourceSummary,
          destructive: false,
        };
      }

      if (classified.destructive || classified.category === 'file_delete') {
        return {
          decision: 'deny',
          category: classified.category,
          riskLevel: 'critical',
          workspaceTrust: 'untrusted',
          canonicalWorkspaceId: resolved.canonicalWorkspaceId,
          approvalSource: 'trust_restriction',
          reason:
            'Destructive or deletion operations are blocked in an Untrusted workspace. Trust the workspace first to confirm explicitly.',
          executionEnvironment: classified.executionEnvironment,
          allowedScopes: [],
          resourceSummary: classified.resourceSummary,
          destructive: true,
        };
      }

      return {
        decision: 'ask',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'untrusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'manual_required',
        reason:
          classified.executionEnvironment === 'local_host_unsandboxed'
            ? 'Untrusted workspace: local host command execution (unsandboxed) requires explicit one-time confirmation.'
            : `Untrusted workspace: '${classified.category}' requires explicit one-time confirmation.`,
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: ['once', 'deny_once', 'deny_workspace'],
        resourceSummary: classified.resourceSummary,
        destructive: false,
      };
    }

    // 4. Trusted workspace
    // Destructive operations NEVER inherit broad read/write/terminal grants or policy_auto
    if (classified.destructive || classified.category === 'file_delete') {
      return {
        decision: 'ask',
        category: 'file_delete',
        riskLevel: 'critical',
        workspaceTrust: 'trusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'manual_required',
        reason:
          'Destructive operation detected: requires explicit one-time confirmation (never inherits broad grants).',
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: ['once', 'deny_once', 'deny_workspace'],
        resourceSummary: classified.resourceSummary,
        destructive: true,
      };
    }

    if (params.isLongRunningCommand) {
      return {
        decision: 'ask',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'trusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'manual_required',
        reason:
          'Long-running local host command (unsandboxed) requires explicit confirmation.',
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: ['once', 'deny_once'],
        resourceSummary: classified.resourceSummary,
        destructive: false,
      };
    }

    if (classified.category === 'file_read' && workspaceRule !== 'ask') {
      return {
        decision: 'allow',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'trusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'policy_auto',
        reason: 'Workspace file read permitted in Trusted workspace.',
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: ['once', 'session', 'workspace', 'deny_once', 'deny_workspace'],
        resourceSummary: classified.resourceSummary,
        destructive: false,
      };
    }

    if (sessionRule === 'allow_session') {
      return {
        decision: 'allow',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'trusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'session_grant',
        reason: `Allowed by active session permission for '${classified.category}'.`,
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: ['once', 'session', 'workspace', 'deny_once', 'deny_workspace'],
        resourceSummary: classified.resourceSummary,
        destructive: false,
      };
    }

    if (workspaceRule === 'allow_workspace') {
      return {
        decision: 'allow',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'trusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'workspace_grant',
        reason: `Allowed by persistent workspace permission for '${classified.category}'.`,
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: ['once', 'session', 'workspace', 'deny_once', 'deny_workspace'],
        resourceSummary: classified.resourceSummary,
        destructive: false,
      };
    }

    if (params.autoApproveRequested && workspaceRule !== 'ask') {
      return {
        decision: 'allow',
        category: classified.category,
        riskLevel: classified.riskLevel,
        workspaceTrust: 'trusted',
        canonicalWorkspaceId: resolved.canonicalWorkspaceId,
        approvalSource: 'policy_auto',
        reason: `Allowed by policy_auto mode in Trusted workspace for '${classified.category}'.`,
        executionEnvironment: classified.executionEnvironment,
        allowedScopes: ['once', 'session', 'workspace', 'deny_once', 'deny_workspace'],
        resourceSummary: classified.resourceSummary,
        destructive: false,
      };
    }

    return {
      decision: 'ask',
      category: classified.category,
      riskLevel: classified.riskLevel,
      workspaceTrust: 'trusted',
      canonicalWorkspaceId: resolved.canonicalWorkspaceId,
      approvalSource: 'manual_required',
      reason:
        classified.executionEnvironment === 'local_host_unsandboxed'
          ? 'Local host command execution (unsandboxed) requires approval.'
          : `Tool category '${classified.category}' requires user approval.`,
      executionEnvironment: classified.executionEnvironment,
      allowedScopes: ['once', 'session', 'workspace', 'deny_once', 'deny_workspace'],
      resourceSummary: classified.resourceSummary,
      destructive: false,
    };
  }

  public recordAuditEvent(
    input: Omit<AgentProtocol.ExecutionAuditEntry, 'auditId' | 'timestamp' | 'canonicalWorkspaceId'> & {
      canonicalWorkspaceId?: string;
    }
  ): AgentProtocol.ExecutionAuditEntry {
    const resolved = resolveCanonicalWorkspace(input.workspaceId);
    // Derive parent/child correlation when agentId follows "<parentId>::<subtaskId>::<nonce>"
    const agentParts =
      typeof input.agentId === 'string' && input.agentId.includes('::')
        ? input.agentId.split('::')
        : null;
    const derivedParentTaskId =
      input.parentTaskId || (agentParts && agentParts.length >= 2 ? agentParts[0] : undefined);
    const derivedChildTaskId =
      input.childTaskId || (agentParts && agentParts.length >= 2 ? agentParts[1] : undefined);

    const entry: AgentProtocol.ExecutionAuditEntry = {
      auditId: randomUUID(),
      timestamp: Date.now(),
      canonicalWorkspaceId: input.canonicalWorkspaceId || resolved.canonicalWorkspaceId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      sessionId: input.sessionId,
      runId: input.runId,
      parentTaskId: derivedParentTaskId,
      childTaskId: derivedChildTaskId,
      delegationId: input.delegationId,
      toolName: input.toolName,
      category: input.category,
      riskLevel: input.riskLevel,
      resourceSummary: redactSensitiveSummary(input.resourceSummary || ''),
      workspaceTrust: input.workspaceTrust,
      decision: input.decision,
      approvalSource: input.approvalSource,
      approvalScope: input.approvalScope,
      outcome: input.outcome,
      reason: input.reason ? redactSensitiveSummary(input.reason) : undefined,
      error: input.error ? redactSensitiveSummary(input.error) : undefined,
      executionEnvironment: input.executionEnvironment,
      executionBackend:
        input.executionBackend ||
        (input.executionEnvironment === 'docker_isolated'
          ? 'docker'
          : input.executionEnvironment === 'local_host_unsandboxed'
            ? 'local'
            : undefined),
    };

    try {
      this.rotateAuditLogIfNeeded();
      fs.appendFileSync(this.auditFilePath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      // Never crash execution on audit rotation edge case
    }
    return entry;
  }

  private rotateAuditLogIfNeeded(): void {
    if (!fs.existsSync(this.auditFilePath)) return;
    const stat = fs.statSync(this.auditFilePath);
    if (stat.size >= MAX_AUDIT_FILE_BYTES) {
      const archivePath = `${this.auditFilePath}.1`;
      try {
        if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath);
        fs.renameSync(this.auditFilePath, archivePath);
      } catch {
        // Ignore rotation failure
      }
      return;
    }
    // Check line count if file is large (>256 KB)
    if (stat.size > 256 * 1024) {
      const lines = fs.readFileSync(this.auditFilePath, 'utf8').split('\n').filter(Boolean);
      if (lines.length >= MAX_AUDIT_ENTRIES_BEFORE_ROTATE) {
        const archivePath = `${this.auditFilePath}.1`;
        try {
          if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath);
          fs.renameSync(this.auditFilePath, archivePath);
        } catch {
          // Ignore rotation failure
        }
      }
    }
  }

  public listAuditEvents(
    query?: AgentProtocol.ExecutionAuditQuery
  ): AgentProtocol.ExecutionAuditEntry[] {
    if (!fs.existsSync(this.auditFilePath)) return [];
    const limit = Math.min(500, Math.max(1, query?.limit || 100));
    const canonicalFilter =
      query?.workspaceId && query.workspaceId.trim()
        ? resolveCanonicalWorkspace(query.workspaceId).canonicalWorkspaceId
        : undefined;

    const results: AgentProtocol.ExecutionAuditEntry[] = [];
    try {
      const raw = fs.readFileSync(this.auditFilePath, 'utf8');
      const lines = raw.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let parsed: AgentProtocol.ExecutionAuditEntry;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          query?.workspaceId &&
          parsed.workspaceId !== query.workspaceId &&
          parsed.canonicalWorkspaceId !== canonicalFilter
        ) {
          continue;
        }
        if (query?.agentId && parsed.agentId !== query.agentId) continue;
        if (query?.sessionId && parsed.sessionId !== query.sessionId) continue;
        if (query?.toolName && parsed.toolName !== query.toolName) continue;
        if (query?.decision && parsed.decision !== query.decision) continue;
        if (query?.outcome && parsed.outcome !== query.outcome) continue;

        results.push(parsed);
        if (results.length >= limit) break;
      }
    } catch {
      return [];
    }
    return results;
  }
}
