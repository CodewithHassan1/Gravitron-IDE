import { AgentProtocol } from '@ag/protocol';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { resolveCanonicalWorkspace } from './ExecutionPolicyService';

const ACTIVE_STATES = new Set<AgentProtocol.AgentState>([
  AgentProtocol.AgentState.Planning,
  AgentProtocol.AgentState.CallingProvider,
  AgentProtocol.AgentState.Streaming,
  AgentProtocol.AgentState.ToolCallPending,
  AgentProtocol.AgentState.AwaitingApproval,
  AgentProtocol.AgentState.ExecutingTool,
]);

export class AgentTaskRecoveryStore {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    fs.mkdirSync(this.baseDir, { recursive: true });
    this.markInterruptedOnStartup();
  }

  private filePath(taskId: string): string {
    const safe = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.baseDir, `${safe}.json`);
  }

  private writeAtomically(targetPath: string, data: unknown): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    const tmp = `${targetPath}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, targetPath);
  }

  private markInterruptedOnStartup(): void {
    if (!fs.existsSync(this.baseDir)) return;
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.baseDir).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }

    for (const file of files) {
      const full = path.join(this.baseDir, file);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as AgentProtocol.AgentTaskRecoveryRecord;
        if (!parsed || typeof parsed.taskId !== 'string') continue;
        if (ACTIVE_STATES.has(parsed.state)) {
          const updated: AgentProtocol.AgentTaskRecoveryRecord = {
            ...parsed,
            state: AgentProtocol.AgentState.Cancelled,
            stopReason: 'cancelled',
            resumable: parsed.continuationCount < (parsed.maxContinuations || 3),
            recoveryReason:
              'Task was interrupted by an application restart or crash before completion. Fresh approval will be required for any pending operations.',
            updatedAt: Date.now(),
          };
          this.writeAtomically(full, updated);
        }
      } catch {
        // Ignore unreadable/corrupt task recovery file
      }
    }
  }

  public saveTask(record: AgentProtocol.AgentTaskRecoveryRecord): AgentProtocol.AgentTaskRecoveryRecord {
    const bounded: AgentProtocol.AgentTaskRecoveryRecord = {
      ...record,
      completedToolCalls: (record.completedToolCalls || []).slice(-100),
      conversationHistory: (record.conversationHistory || [])
        .slice(-20)
        .map((m) => ({
          role: m.role,
          content: typeof m.content === 'string' ? m.content.slice(0, 6000) : '',
        })),
      updatedAt: Date.now(),
    };
    this.writeAtomically(this.filePath(bounded.taskId), bounded);
    return bounded;
  }

  public getTask(taskId: string): AgentProtocol.AgentTaskRecoveryRecord | null {
    if (!taskId || typeof taskId !== 'string') return null;
    const target = this.filePath(taskId);
    if (!fs.existsSync(target)) return null;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(target, 'utf8')
      ) as AgentProtocol.AgentTaskRecoveryRecord;
      if (!parsed || typeof parsed.taskId !== 'string' || typeof parsed.workspaceId !== 'string') {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  public listTasks(workspaceId?: string): AgentProtocol.AgentTaskRecoveryRecord[] {
    if (!fs.existsSync(this.baseDir)) return [];
    const canonicalFilter =
      workspaceId && workspaceId.trim()
        ? resolveCanonicalWorkspace(workspaceId).canonicalWorkspaceId
        : undefined;

    const results: AgentProtocol.AgentTaskRecoveryRecord[] = [];
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.baseDir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }

    for (const file of files) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(this.baseDir, file), 'utf8')
        ) as AgentProtocol.AgentTaskRecoveryRecord;
        if (!parsed || typeof parsed.taskId !== 'string') continue;
        if (workspaceId && workspaceId.trim()) {
          const itemCanonical = resolveCanonicalWorkspace(parsed.workspaceId).canonicalWorkspaceId;
          if (parsed.workspaceId !== workspaceId && itemCanonical !== canonicalFilter) {
            continue;
          }
        }
        results.push(parsed);
      } catch {
        // Ignore corrupt JSON file
      }
    }

    return results.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50);
  }

  public dismissTask(taskId: string): boolean {
    if (!taskId || typeof taskId !== 'string') return false;
    const target = this.filePath(taskId);
    if (!fs.existsSync(target)) return false;
    try {
      fs.unlinkSync(target);
      return true;
    } catch {
      return false;
    }
  }
}
