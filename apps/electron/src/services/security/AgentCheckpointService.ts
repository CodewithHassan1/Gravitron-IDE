import * as fs from 'fs';
import * as path from 'path';
import { AgentProtocol } from '@ag/protocol';

const MAX_SNAPSHOT_BYTES = 512 * 1024;
const MAX_DIFF_LINES_FOR_LCS = 900;
const MAX_DIFF_CHARS = 16_000;
const MAX_STORED_CHECKPOINTS_PER_QUERY = 40;

interface InternalFileSnapshot {
  path: string;
  status: AgentProtocol.FileCheckpointStatus;
  beforeExists: boolean;
  beforeContent?: string;
  afterExists: boolean;
  addedLines: number;
  removedLines: number;
  unifiedDiff: string;
  updatedAt: number;
  revertedAt?: number;
  accepted?: boolean;
  oversized?: boolean;
}

interface InternalStoredCheckpoint {
  checkpointId: string;
  workspaceId: string;
  agentId: string;
  runId?: string;
  objective: string;
  createdAt: number;
  updatedAt: number;
  status: AgentProtocol.AgentRunCheckpointStatus;
  summary?: string;
  plan?: AgentProtocol.AgentPlan;
  changes: Record<string, InternalFileSnapshot>;
  commandCount: number;
  commandsSucceeded: number;
  commandsFailed: number;
}

function normalizeRelativePath(rawPath: string): string {
  const cleaned = String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error(`Invalid workspace file path: '${rawPath}'`);
  }
  const normalized = path.posix.normalize(cleaned);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path escapes workspace boundary: '${rawPath}'`);
  }
  return normalized;
}

/**
 * Resolves a workspace-relative path strictly inside workspaceRoot,
 * rejecting directory traversal and symlink escapes.
 */
export function resolveSafeWorkspacePath(workspaceRoot: string, rawPath: string): string {
  const relNormalized = normalizeRelativePath(rawPath);
  const resolvedRoot = path.resolve(workspaceRoot);
  const target = path.resolve(resolvedRoot, relNormalized);

  const rel = path.relative(resolvedRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal violation: '${rawPath}'`);
  }

  const realRoot = fs.realpathSync(resolvedRoot);
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    const realRel = path.relative(realRoot, realProbe);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error(`Symlink escape blocked outside workspace: '${rawPath}'`);
    }
  }
  return target;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Computes a compact unified diff plus added/removed line counts
 * without external dependencies.
 */
export function computeUnifiedDiff(
  filePath: string,
  beforeText: string,
  afterText: string,
  beforeExists: boolean,
  afterExists: boolean
): { unifiedDiff: string; addedLines: number; removedLines: number } {
  const aLines = beforeExists ? splitLines(beforeText) : [];
  const bLines = afterExists ? splitLines(afterText) : [];

  const aLabel = beforeExists ? `a/${filePath}` : '/dev/null';
  const bLabel = afterExists ? `b/${filePath}` : '/dev/null';

  if (aLines.length === bLines.length && aLines.every((line, idx) => line === bLines[idx])) {
    return {
      unifiedDiff: `--- ${aLabel}\n+++ ${bLabel}\n(no textual diff)`,
      addedLines: 0,
      removedLines: 0,
    };
  }

  if (aLines.length > MAX_DIFF_LINES_FOR_LCS || bLines.length > MAX_DIFF_LINES_FOR_LCS) {
    const added = Math.max(0, bLines.length - aLines.length);
    const removed = Math.max(0, aLines.length - bLines.length);
    const summaryDiff = [
      `--- ${aLabel}`,
      `+++ ${bLabel}`,
      `@@ -1,${aLines.length} +1,${bLines.length} @@`,
      `# Large file diff omitted (${aLines.length} -> ${bLines.length} lines)`,
    ].join('\n');
    return { unifiedDiff: summaryDiff, addedLines: added || bLines.length, removedLines: removed };
  }

  const m = aLines.length;
  const n = bLines.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aLines[i] === bLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  type DiffOp = { type: ' ' | '-' | '+'; line: string; oldLine: number; newLine: number };
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  let addedLines = 0;
  let removedLines = 0;

  while (i < m && j < n) {
    if (aLines[i] === bLines[j]) {
      ops.push({ type: ' ', line: aLines[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: '-', line: aLines[i], oldLine: i + 1, newLine: j + 1 });
      removedLines += 1;
      i += 1;
    } else {
      ops.push({ type: '+', line: bLines[j], oldLine: i + 1, newLine: j + 1 });
      addedLines += 1;
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: '-', line: aLines[i], oldLine: i + 1, newLine: j + 1 });
    removedLines += 1;
    i += 1;
  }
  while (j < n) {
    ops.push({ type: '+', line: bLines[j], oldLine: i + 1, newLine: j + 1 });
    addedLines += 1;
    j += 1;
  }

  const contextLines = 3;
  const changedIndices: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type !== ' ') changedIndices.push(idx);
  });

  const hunkLines: string[] = [`--- ${aLabel}`, `+++ ${bLabel}`];
  let idxCursor = 0;
  while (idxCursor < changedIndices.length) {
    const start = Math.max(0, changedIndices[idxCursor] - contextLines);
    let end = Math.min(ops.length - 1, changedIndices[idxCursor] + contextLines);
    while (
      idxCursor + 1 < changedIndices.length &&
      changedIndices[idxCursor + 1] - contextLines <= end + 1
    ) {
      idxCursor += 1;
      end = Math.min(ops.length - 1, changedIndices[idxCursor] + contextLines);
    }

    const slice = ops.slice(start, end + 1);
    const oldStart = slice[0]?.oldLine ?? 1;
    const newStart = slice[0]?.newLine ?? 1;
    const oldCount = slice.filter((o) => o.type !== '+').length;
    const newCount = slice.filter((o) => o.type !== '-').length;
    hunkLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      hunkLines.push(`${op.type}${op.line}`);
    }
    idxCursor += 1;
  }

  let unifiedDiff = hunkLines.join('\n');
  if (unifiedDiff.length > MAX_DIFF_CHARS) {
    unifiedDiff = `${unifiedDiff.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated)`;
  }

  return { unifiedDiff, addedLines, removedLines };
}

/**
 * Manages persisted per-run file checkpoints, structured diffs, walkthrough
 * metadata, and workspace-confined safe rollback across restarts.
 */
export class AgentCheckpointService {
  private readonly baseDir: string;
  private agentAliases = new Map<string, string>();
  private cache = new Map<string, InternalStoredCheckpoint>();
  private runQueues = new Map<string, Promise<unknown>>();
  private tmpCounter = 0;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  private withRunLock<T>(agentOrCheckpointId: string, fn: () => Promise<T>): Promise<T> {
    const key = this.resolveCheckpointId(agentOrCheckpointId);
    const prev = this.runQueues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined
    );
    this.runQueues.set(key, settled);
    settled.finally(() => {
      if (this.runQueues.get(key) === settled) {
        this.runQueues.delete(key);
      }
    });
    return next;
  }

  private filePathForId(checkpointId: string): string {
    const safeId = checkpointId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.baseDir, `${safeId}.json`);
  }

  public registerAgentAlias(childAgentId: string, checkpointId: string): void {
    if (childAgentId && checkpointId) {
      this.agentAliases.set(childAgentId, checkpointId);
    }
  }

  public resolveCheckpointId(agentOrCheckpointId: string): string {
    return this.agentAliases.get(agentOrCheckpointId) || agentOrCheckpointId;
  }

  private loadInternal(checkpointId: string): InternalStoredCheckpoint | null {
    const resolvedId = this.resolveCheckpointId(checkpointId);
    const cached = this.cache.get(resolvedId);
    if (cached) return cached;

    const target = this.filePathForId(resolvedId);
    if (!fs.existsSync(target)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as InternalStoredCheckpoint;
      if (!parsed || typeof parsed.checkpointId !== 'string') return null;
      this.cache.set(resolvedId, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  private saveInternal(record: InternalStoredCheckpoint): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    this.cache.set(record.checkpointId, record);
    const target = this.filePathForId(record.checkpointId);
    this.tmpCounter += 1;
    const tmp = `${target}.${process.pid}.${Date.now()}.${this.tmpCounter}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
  }

  private toPublicCheckpoint(record: InternalStoredCheckpoint): AgentProtocol.AgentRunCheckpoint {
    const changes: AgentProtocol.FileCheckpointChange[] = Object.values(record.changes)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((chg) => ({
        path: chg.path,
        status: chg.status,
        beforeExists: chg.beforeExists,
        afterExists: chg.afterExists,
        addedLines: chg.addedLines,
        removedLines: chg.removedLines,
        unifiedDiff: chg.unifiedDiff,
        updatedAt: chg.updatedAt,
        revertedAt: chg.revertedAt,
        accepted: chg.accepted,
        oversized: chg.oversized,
      }));

    return {
      checkpointId: record.checkpointId,
      workspaceId: record.workspaceId,
      agentId: record.agentId,
      runId: record.runId,
      objective: record.objective,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      status: record.status,
      summary: record.summary,
      plan: record.plan,
      changes,
      commandCount: record.commandCount,
      commandsSucceeded: record.commandsSucceeded,
      commandsFailed: record.commandsFailed,
    };
  }

  public beginRun(params: {
    checkpointId: string;
    workspaceId: string;
    agentId: string;
    runId?: string;
    objective: string;
  }): AgentProtocol.AgentRunCheckpoint {
    if (params.agentId && params.checkpointId && params.agentId !== params.checkpointId) {
      this.registerAgentAlias(params.agentId, params.checkpointId);
    }
    const existing = this.loadInternal(params.checkpointId);
    const now = Date.now();
    if (existing) {
      existing.status = 'active';
      if (params.objective && !existing.objective) {
        existing.objective = params.objective;
      }
      existing.updatedAt = now;
      this.saveInternal(existing);
      return this.toPublicCheckpoint(existing);
    }

    const record: InternalStoredCheckpoint = {
      checkpointId: params.checkpointId,
      workspaceId: params.workspaceId,
      agentId: params.agentId,
      runId: params.runId,
      objective: params.objective,
      createdAt: now,
      updatedAt: now,
      status: 'active',
      changes: {},
      commandCount: 0,
      commandsSucceeded: 0,
      commandsFailed: 0,
    };
    this.saveInternal(record);
    return this.toPublicCheckpoint(record);
  }

  private ensureRecord(agentOrId: string, workspaceId: string): InternalStoredCheckpoint {
    const resolvedId = this.resolveCheckpointId(agentOrId);
    const existing = this.loadInternal(resolvedId);
    if (existing) return existing;

    const now = Date.now();
    const record: InternalStoredCheckpoint = {
      checkpointId: resolvedId,
      workspaceId,
      agentId: resolvedId,
      objective: 'Workspace agent task',
      createdAt: now,
      updatedAt: now,
      status: 'active',
      changes: {},
      commandCount: 0,
      commandsSucceeded: 0,
      commandsFailed: 0,
    };
    this.saveInternal(record);
    return record;
  }

  public async captureBeforeWrite(params: {
    agentId: string;
    workspaceId: string;
    filePath: string;
    readExisting: () => Promise<{ exists: boolean; content?: string }>;
  }): Promise<void> {
    const relPath = normalizeRelativePath(params.filePath);
    const record = this.ensureRecord(params.agentId, params.workspaceId);

    // Preserve true pre-run baseline when a file is modified multiple times or re-edited after revert
    const existingEntry = record.changes[relPath];
    if (existingEntry && existingEntry.status !== 'reverted') {
      return;
    }

    const baseline = await params.readExisting();
    const contentText = baseline.exists && typeof baseline.content === 'string' ? baseline.content : '';
    const oversized = Buffer.byteLength(contentText, 'utf8') > MAX_SNAPSHOT_BYTES;

    record.changes[relPath] = {
      path: relPath,
      status: baseline.exists ? 'modified' : 'created',
      beforeExists: baseline.exists,
      beforeContent: oversized ? undefined : contentText,
      afterExists: baseline.exists,
      addedLines: 0,
      removedLines: 0,
      unifiedDiff: '',
      updatedAt: Date.now(),
      oversized,
      accepted: false,
    };
    record.updatedAt = Date.now();
    this.saveInternal(record);
  }

  public recordAfterWrite(params: {
    agentId: string;
    workspaceId: string;
    filePath: string;
    afterContent: string;
  }): AgentProtocol.AgentRunCheckpoint {
    const relPath = normalizeRelativePath(params.filePath);
    const record = this.ensureRecord(params.agentId, params.workspaceId);
    const entry = record.changes[relPath] || {
      path: relPath,
      status: 'created' as const,
      beforeExists: false,
      beforeContent: '',
      afterExists: true,
      addedLines: 0,
      removedLines: 0,
      unifiedDiff: '',
      updatedAt: Date.now(),
    };

    const afterOversized = Buffer.byteLength(params.afterContent, 'utf8') > MAX_SNAPSHOT_BYTES;
    const beforeText = entry.beforeContent ?? '';
    const diff =
      entry.oversized || afterOversized
        ? {
            unifiedDiff: `--- ${entry.beforeExists ? `a/${relPath}` : '/dev/null'}\n+++ b/${relPath}\n# Snapshot > 512KB; line diff omitted`,
            addedLines: splitLines(params.afterContent).length,
            removedLines: 0,
          }
        : computeUnifiedDiff(relPath, beforeText, params.afterContent, entry.beforeExists, true);

    entry.status = entry.beforeExists ? 'modified' : 'created';
    entry.afterExists = true;
    entry.addedLines = diff.addedLines;
    entry.removedLines = diff.removedLines;
    entry.unifiedDiff = diff.unifiedDiff;
    entry.updatedAt = Date.now();
    entry.revertedAt = undefined;
    entry.accepted = false;
    // Mark oversized for rollback ineligibility when pre-run baseline exceeded 512KB snapshot cap
    entry.oversized = Boolean(entry.oversized || (afterOversized && entry.beforeExists));

    record.changes[relPath] = entry;
    record.updatedAt = Date.now();
    this.saveInternal(record);
    return this.toPublicCheckpoint(record);
  }

  /**
   * Serializes pre-write baseline capture, the actual workspace write, and
   * post-write diff recording per checkpoint so concurrent subtasks never race.
   */
  public async runFileWrite(params: {
    agentId: string;
    workspaceId: string;
    filePath: string;
    readExisting: () => Promise<{ exists: boolean; content?: string }>;
    performWrite: () => Promise<void>;
    afterContent: string;
  }): Promise<AgentProtocol.AgentRunCheckpoint> {
    return await this.withRunLock(params.agentId, async () => {
      await this.captureBeforeWrite({
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        filePath: params.filePath,
        readExisting: params.readExisting,
      });
      await params.performWrite();
      return this.recordAfterWrite({
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        filePath: params.filePath,
        afterContent: params.afterContent,
      });
    });
  }

  public recordCommandOutcome(
    agentId: string,
    workspaceId: string,
    succeeded: boolean
  ): AgentProtocol.AgentRunCheckpoint {
    const record = this.ensureRecord(agentId, workspaceId);
    record.commandCount += 1;
    if (succeeded) {
      record.commandsSucceeded += 1;
    } else {
      record.commandsFailed += 1;
    }
    record.updatedAt = Date.now();
    this.saveInternal(record);
    return this.toPublicCheckpoint(record);
  }

  public updatePlan(
    agentId: string,
    workspaceId: string,
    plan: AgentProtocol.AgentPlan
  ): AgentProtocol.AgentRunCheckpoint {
    const record = this.ensureRecord(agentId, workspaceId);
    record.plan = plan;
    record.updatedAt = Date.now();
    this.saveInternal(record);
    return this.toPublicCheckpoint(record);
  }

  public finalizeRun(
    agentId: string,
    workspaceId: string,
    status: 'completed' | 'failed' | 'cancelled',
    summary?: string
  ): AgentProtocol.AgentRunCheckpoint | null {
    const resolvedId = this.resolveCheckpointId(agentId);
    const existing = this.loadInternal(resolvedId);
    if (!existing || existing.workspaceId !== workspaceId) {
      return null;
    }
    if (existing.status !== 'reverted' && existing.status !== 'partial_reverted' && existing.status !== 'accepted') {
      existing.status = status;
    }
    if (summary && summary.trim()) {
      existing.summary = summary.trim().slice(0, 2000);
    }
    existing.updatedAt = Date.now();
    this.saveInternal(existing);
    return this.toPublicCheckpoint(existing);
  }

  public getCheckpoint(checkpointId: string): AgentProtocol.AgentRunCheckpoint | null {
    const record = this.loadInternal(checkpointId);
    return record ? this.toPublicCheckpoint(record) : null;
  }

  public listCheckpoints(workspaceId?: string): AgentProtocol.AgentRunCheckpoint[] {
    if (!fs.existsSync(this.baseDir)) return [];
    const files = fs.readdirSync(this.baseDir).filter((f) => f.endsWith('.json'));
    const list: AgentProtocol.AgentRunCheckpoint[] = [];

    for (const file of files) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(this.baseDir, file), 'utf8')
        ) as InternalStoredCheckpoint;
        if (!parsed || typeof parsed.checkpointId !== 'string') continue;
        if (workspaceId && parsed.workspaceId !== workspaceId) continue;
        // Skip empty runs that never modified files or executed commands
        if (
          parsed.status === 'active' &&
          Object.keys(parsed.changes || {}).length === 0 &&
          parsed.commandCount === 0
        ) {
          continue;
        }
        this.cache.set(parsed.checkpointId, parsed);
        list.push(this.toPublicCheckpoint(parsed));
      } catch {
        // Ignore corrupt checkpoint files
      }
    }

    return list
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_STORED_CHECKPOINTS_PER_QUERY);
  }

  public async revertCheckpoint(params: {
    checkpointId: string;
    workspaceId: string;
    workspaceRoot?: string;
    filePath?: string;
    restoreExistingFile?: (relativePath: string, content: string) => Promise<void>;
    removeCreatedFile?: (relativePath: string) => Promise<void>;
  }): Promise<AgentProtocol.AgentRunCheckpoint> {
    return await this.withRunLock(params.checkpointId, async () => {
      const record = this.loadInternal(params.checkpointId);
      if (!record) {
        throw new Error(`Checkpoint '${params.checkpointId}' not found.`);
      }
      if (record.workspaceId !== params.workspaceId) {
        throw new Error('Checkpoint does not belong to the active workspace.');
      }

      const targets = params.filePath
        ? [record.changes[normalizeRelativePath(params.filePath)]].filter(Boolean)
        : Object.values(record.changes);

      if (targets.length === 0) {
        throw new Error('No checkpointed file changes found to revert.');
      }

      if (params.filePath) {
        const single = targets[0];
        if (single.accepted) {
          throw new Error(`Cannot rollback '${single.path}': change has already been accepted.`);
        }
        if (single.oversized && single.beforeExists) {
          throw new Error(
            `Cannot revert '${single.path}': pre-run baseline exceeded 512KB snapshot limit.`
          );
        }
      }

      const eligibleTargets = targets.filter(
        (entry) => entry.status !== 'reverted' && !entry.accepted && !(entry.oversized && entry.beforeExists)
      );

      if (eligibleTargets.length === 0) {
        if (targets.some((e) => e.accepted)) {
          throw new Error('Cannot rollback checkpoint: changes have already been accepted.');
        }
        if (targets.some((e) => e.oversized && e.beforeExists)) {
          throw new Error(
            'Cannot revert checkpoint: modified file(s) exceeded 512KB snapshot limit.'
          );
        }
        throw new Error('No eligible file changes remain to revert.');
      }

      for (const entry of eligibleTargets) {
        if (params.workspaceRoot) {
          const safeTarget = resolveSafeWorkspacePath(params.workspaceRoot, entry.path);
          if (entry.beforeExists) {
            fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
            fs.writeFileSync(safeTarget, entry.beforeContent ?? '', 'utf8');
          } else if (fs.existsSync(safeTarget)) {
            const stat = fs.lstatSync(safeTarget);
            if (stat.isSymbolicLink() || !stat.isFile()) {
              throw new Error(`Refusing to delete non-regular file '${entry.path}' during revert.`);
            }
            fs.unlinkSync(safeTarget);
          }
        } else if (entry.beforeExists) {
          if (!params.restoreExistingFile) {
            throw new Error(`Missing restore handler for '${entry.path}'.`);
          }
          await params.restoreExistingFile(entry.path, entry.beforeContent ?? '');
        } else if (params.removeCreatedFile) {
          await params.removeCreatedFile(entry.path);
        } else {
          throw new Error(`Cannot remove created file '${entry.path}' without workspace root.`);
        }

        entry.status = 'reverted';
        entry.afterExists = entry.beforeExists;
        entry.accepted = false;
        entry.revertedAt = Date.now();
      }

      const allEntries = Object.values(record.changes);
      const allReverted = allEntries.length > 0 && allEntries.every((c) => c.status === 'reverted');
      const anyReverted = allEntries.some((c) => c.status === 'reverted');
      if (allReverted) {
        record.status = 'reverted';
      } else if (anyReverted) {
        record.status = 'partial_reverted';
      }
      record.updatedAt = Date.now();
      this.saveInternal(record);
      return this.toPublicCheckpoint(record);
    });
  }

  public acceptCheckpoint(params: {
    checkpointId: string;
    workspaceId: string;
    filePath?: string;
  }): AgentProtocol.AgentRunCheckpoint {
    const record = this.loadInternal(params.checkpointId);
    if (!record) {
      throw new Error(`Checkpoint '${params.checkpointId}' not found.`);
    }
    if (record.workspaceId !== params.workspaceId) {
      throw new Error('Checkpoint does not belong to the active workspace.');
    }

    const targets = params.filePath
      ? [record.changes[normalizeRelativePath(params.filePath)]].filter(Boolean)
      : Object.values(record.changes);

    if (targets.length === 0) {
      throw new Error('No file changes found in checkpoint.');
    }

    for (const entry of targets) {
      if (entry.status !== 'reverted') {
        entry.accepted = true;
      }
    }

    const allEntries = Object.values(record.changes);
    const activeEntries = allEntries.filter((c) => c.status !== 'reverted');
    const anyReverted = allEntries.some((c) => c.status === 'reverted');
    if (!anyReverted && activeEntries.length > 0 && activeEntries.every((c) => c.accepted)) {
      record.status = 'accepted';
    }

    record.updatedAt = Date.now();
    this.saveInternal(record);
    return this.toPublicCheckpoint(record);
  }
}
