import * as fs from 'fs';
import * as path from 'path';
import { AgentProtocol } from '@ag/protocol';

/**
 * Persists structured multi-agent orchestration runs and checkpoints to disk
 * using atomic write-and-rename so interrupted long-horizon tasks can be
 * inspected and resumed cleanly across restarts.
 */
export class ExecutionCheckpointStore {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  private filePath(runId: string): string {
    const safeId = runId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.baseDir, `${safeId}.json`);
  }

  public saveRun(run: AgentProtocol.OrchestrationRunState): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    const target = this.filePath(run.runId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2), 'utf8');
    fs.renameSync(tmp, target);
  }

  public loadRun(runId: string): AgentProtocol.OrchestrationRunState | null {
    const target = this.filePath(runId);
    if (!fs.existsSync(target)) return null;
    try {
      const raw = fs.readFileSync(target, 'utf8');
      return JSON.parse(raw) as AgentProtocol.OrchestrationRunState;
    } catch {
      return null;
    }
  }

  public listRuns(workspaceId?: string): AgentProtocol.OrchestrationRunState[] {
    if (!fs.existsSync(this.baseDir)) return [];
    const files = fs.readdirSync(this.baseDir).filter((f) => f.endsWith('.json'));
    const runs: AgentProtocol.OrchestrationRunState[] = [];
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(this.baseDir, file), 'utf8');
        const parsed = JSON.parse(raw) as AgentProtocol.OrchestrationRunState;
        if (!workspaceId || parsed.workspaceId === workspaceId) {
          runs.push(parsed);
        }
      } catch {
        // Ignore corrupt checkpoint files
      }
    }
    return runs.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public deleteRun(runId: string): boolean {
    const target = this.filePath(runId);
    if (!fs.existsSync(target)) return false;
    fs.unlinkSync(target);
    return true;
  }
}
