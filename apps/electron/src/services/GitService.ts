import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { Channels } from '@ag/protocol';
import type { IService, IIpcService, IpcHandlerRegistration } from './IService';
import { ServiceId, ServiceIds } from './ServiceIds';
import type { ExecutionPolicyService } from './security/ExecutionPolicyService';

const execFileAsync = promisify(execFile);

export interface GitFileStatus {
  path: string;
  originalPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
  staged: boolean;
  unstaged: boolean;
}

export interface GitStatusSummary {
  isRepository: boolean;
  repoRoot?: string;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  files: GitFileStatus[];
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  message: string;
}

export interface GitBranchEntry {
  name: string;
  current: boolean;
  upstream?: string;
}

export interface GitRemoteEntry {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface GitStashEntry {
  index: number;
  ref: string;
  message: string;
}

export interface GitWorktreeEntry {
  path: string;
  head: string;
  branch?: string;
  isMain: boolean;
}

export class GitService implements IService, IIpcService {
  public readonly id = ServiceIds.Git;
  public readonly dependencies: readonly ServiceId[] = [];

  constructor(private readonly executionPolicyService?: ExecutionPolicyService) {}

  public async initialize(): Promise<void> {}
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}
  public dispose(): void {}

  public buildEffectiveGitArgs(cwd: string, args: string[]): string[] {
    if (!this.executionPolicyService) {
      return args;
    }
    const policy = this.executionPolicyService.getWorkspacePolicy(cwd);
    if (
      this.executionPolicyService.isPolicyStoreCorrupt() ||
      policy.trustState !== 'trusted' ||
      this.executionPolicyService.isPathWithinRestrictedWorkspace(cwd)
    ) {
      // Disable repository-controlled hooks and fsmonitor host process execution
      // in untrusted or restricted workspaces while preserving safe Git inspection.
      return ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args];
    }
    return args;
  }

  private async runGit(
    cwd: string,
    args: string[],
    timeoutMs = 20000
  ): Promise<{ stdout: string; stderr: string }> {
    if (!cwd || !fs.existsSync(cwd)) {
      throw new Error('Workspace path does not exist.');
    }
    const effectiveArgs = this.buildEffectiveGitArgs(cwd, args);
    try {
      const res = await execFileAsync('git', effectiveArgs, {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
        },
      });
      return { stdout: res.stdout || '', stderr: res.stderr || '' };
    } catch (err: any) {
      const stderr = String(err?.stderr || '').trim();
      const message = stderr || err?.message || 'Git command failed';
      throw new Error(message);
    }
  }

  private assertSafeRelPaths(repoRoot: string, relPaths: string[]): string[] {
    const resolvedRoot = path.resolve(repoRoot);
    return relPaths.map((p) => {
      const clean = p.replace(/^\/+/, '');
      const full = path.resolve(resolvedRoot, clean);
      if (full !== resolvedRoot && !full.startsWith(resolvedRoot + path.sep)) {
        throw new Error(`Invalid path outside repository: ${p}`);
      }
      return clean;
    });
  }

  public async getStatus(workspacePath: string): Promise<GitStatusSummary> {
    if (!workspacePath || !fs.existsSync(workspacePath)) {
      return {
        isRepository: false,
        branch: '',
        ahead: 0,
        behind: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
        files: [],
      };
    }

    let repoRoot = '';
    try {
      const top = await this.runGit(workspacePath, ['rev-parse', '--show-toplevel']);
      repoRoot = path.resolve(top.stdout.trim());
    } catch {
      return {
        isRepository: false,
        branch: '',
        ahead: 0,
        behind: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
        files: [],
      };
    }

    const { stdout } = await this.runGit(repoRoot, [
      'status',
      '--porcelain=v2',
      '--branch',
      '-z',
    ]);

    const tokens = stdout.split('\0').filter(Boolean);
    let branch = 'HEAD';
    let upstream: string | undefined;
    let ahead = 0;
    let behind = 0;
    const files: GitFileStatus[] = [];

    const mapCode = (code: string): GitFileStatus['status'] => {
      switch (code) {
        case 'A':
          return 'added';
        case 'D':
          return 'deleted';
        case 'R':
        case 'C':
          return 'renamed';
        case 'U':
          return 'conflicted';
        default:
          return 'modified';
      }
    };

    for (let i = 0; i < tokens.length; i++) {
      const line = tokens[i];
      if (line.startsWith('# branch.head ')) {
        const val = line.slice('# branch.head '.length).trim();
        branch = val === '(detached)' ? 'HEAD (detached)' : val;
      } else if (line.startsWith('# branch.upstream ')) {
        upstream = line.slice('# branch.upstream '.length).trim();
      } else if (line.startsWith('# branch.ab ')) {
        const m = line.match(/\+(\d+)\s+-(\d+)/);
        if (m) {
          ahead = Number(m[1]) || 0;
          behind = Number(m[2]) || 0;
        }
      } else if (line.startsWith('? ')) {
        files.push({
          path: line.slice(2),
          status: 'untracked',
          staged: false,
          unstaged: true,
        });
      } else if (line.startsWith('1 ')) {
        const parts = line.split(' ');
        const xy = parts[1] || '..';
        const filePath = parts.slice(8).join(' ');
        const x = xy[0];
        const y = xy[1];
        const staged = x !== '.';
        const unstaged = y !== '.';
        files.push({
          path: filePath,
          status: mapCode(staged ? x : y),
          staged,
          unstaged,
        });
      } else if (line.startsWith('2 ')) {
        const parts = line.split(' ');
        const xy = parts[1] || '..';
        const newPath = parts.slice(9).join(' ');
        const origPath = tokens[++i];
        const x = xy[0];
        const y = xy[1];
        files.push({
          path: newPath,
          originalPath: origPath,
          status: 'renamed',
          staged: x !== '.',
          unstaged: y !== '.',
        });
      } else if (line.startsWith('u ')) {
        const parts = line.split(' ');
        const filePath = parts.slice(10).join(' ');
        files.push({
          path: filePath,
          status: 'conflicted',
          staged: false,
          unstaged: true,
        });
      }
    }

    return {
      isRepository: true,
      repoRoot,
      branch,
      upstream,
      ahead,
      behind,
      stagedCount: files.filter((f) => f.staged).length,
      unstagedCount: files.filter((f) => f.unstaged && f.status !== 'untracked').length,
      untrackedCount: files.filter((f) => f.status === 'untracked').length,
      conflictedCount: files.filter((f) => f.status === 'conflicted').length,
      files,
    };
  }

  public async getDiff(workspacePath: string, filePath: string, staged: boolean): Promise<string> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) {
      throw new Error('Not a Git repository.');
    }
    const [safeRel] = this.assertSafeRelPaths(status.repoRoot, [filePath]);
    const entry = status.files.find((f) => f.path === safeRel);
    if (entry?.status === 'untracked') {
      const abs = path.join(status.repoRoot, safeRel);
      const content = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
      const lines = content.split(/\r?\n/).slice(0, 400);
      return `--- /dev/null\n+++ b/${safeRel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`;
    }
    const args = ['diff', '--no-color'];
    if (staged) args.push('--cached');
    args.push('--', safeRel);
    const { stdout } = await this.runGit(status.repoRoot, args);
    return stdout || '(No diff output)';
  }

  public async stage(workspacePath: string, paths: string[]): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    if (paths.length === 0) {
      await this.runGit(status.repoRoot, ['add', '-A']);
    } else {
      const safe = this.assertSafeRelPaths(status.repoRoot, paths);
      await this.runGit(status.repoRoot, ['add', '--', ...safe]);
    }
    return this.getStatus(status.repoRoot);
  }

  public async unstage(workspacePath: string, paths: string[]): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    if (paths.length === 0) {
      await this.runGit(status.repoRoot, ['reset', 'HEAD']);
    } else {
      const safe = this.assertSafeRelPaths(status.repoRoot, paths);
      await this.runGit(status.repoRoot, ['reset', 'HEAD', '--', ...safe]);
    }
    return this.getStatus(status.repoRoot);
  }

  public async discard(workspacePath: string, paths: string[]): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    const safe = this.assertSafeRelPaths(status.repoRoot, paths);
    for (const rel of safe) {
      const entry = status.files.find((f) => f.path === rel);
      if (entry?.status === 'untracked') {
        const abs = path.join(status.repoRoot, rel);
        if (fs.existsSync(abs)) {
          fs.rmSync(abs, { recursive: true, force: true });
        }
      } else {
        await this.runGit(status.repoRoot, ['checkout', '--', rel]);
      }
    }
    return this.getStatus(status.repoRoot);
  }

  public async commit(
    workspacePath: string,
    message: string,
    amend = false
  ): Promise<{ hash: string; status: GitStatusSummary }> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    const trimmed = message.trim();
    if (!trimmed) throw new Error('Commit message cannot be empty.');
    const args = ['commit', '-m', trimmed];
    if (amend) args.push('--amend');
    await this.runGit(status.repoRoot, args);
    const rev = await this.runGit(status.repoRoot, ['rev-parse', '--short', 'HEAD']);
    return {
      hash: rev.stdout.trim(),
      status: await this.getStatus(status.repoRoot),
    };
  }

  public async getLog(workspacePath: string, limit = 30): Promise<GitCommitEntry[]> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) return [];
    try {
      const { stdout } = await this.runGit(status.repoRoot, [
        'log',
        `-${Math.min(Math.max(1, limit), 100)}`,
        '--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s',
      ]);
      return stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [hash, shortHash, author, date, message] = line.split('\x1f');
          return { hash, shortHash, author, date, message };
        });
    } catch {
      return [];
    }
  }

  public async getBranches(workspacePath: string): Promise<GitBranchEntry[]> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) return [];
    const { stdout } = await this.runGit(status.repoRoot, [
      'branch',
      '--format=%(HEAD)|%(refname:short)|%(upstream:short)',
    ]);
    return stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [head, name, upstream] = line.split('|');
        return {
          name,
          current: head.trim() === '*',
          upstream: upstream || undefined,
        };
      });
  }

  public async createBranch(workspacePath: string, name: string, checkout = true): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    const cleanName = name.trim();
    if (!cleanName || /\s/.test(cleanName)) throw new Error('Invalid branch name.');
    await this.runGit(status.repoRoot, checkout ? ['checkout', '-b', cleanName] : ['branch', cleanName]);
    return this.getStatus(status.repoRoot);
  }

  public async switchBranch(workspacePath: string, name: string): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    await this.runGit(status.repoRoot, ['checkout', name.trim()]);
    return this.getStatus(status.repoRoot);
  }

  public async deleteBranch(workspacePath: string, name: string, force = false): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    if (name.trim() === status.branch) throw new Error('Cannot delete the currently checked-out branch.');
    await this.runGit(status.repoRoot, ['branch', force ? '-D' : '-d', name.trim()]);
    return this.getStatus(status.repoRoot);
  }

  public async fetch(workspacePath: string): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    await this.runGit(status.repoRoot, ['fetch', '--prune'], 60000);
    return this.getStatus(status.repoRoot);
  }

  public async pull(workspacePath: string): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    await this.runGit(status.repoRoot, ['pull'], 60000);
    return this.getStatus(status.repoRoot);
  }

  public async push(workspacePath: string): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    await this.runGit(status.repoRoot, ['push'], 60000);
    return this.getStatus(status.repoRoot);
  }

  public async getRemotes(workspacePath: string): Promise<GitRemoteEntry[]> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) return [];
    const { stdout } = await this.runGit(status.repoRoot, ['remote', '-v']);
    const map = new Map<string, GitRemoteEntry>();
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
      if (!m) continue;
      const [, name, url, kind] = m;
      const cur = map.get(name) || { name, fetchUrl: '', pushUrl: '' };
      if (kind === 'fetch') cur.fetchUrl = url;
      else cur.pushUrl = url;
      map.set(name, cur);
    }
    return Array.from(map.values());
  }

  public async getStashes(workspacePath: string): Promise<GitStashEntry[]> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) return [];
    try {
      const { stdout } = await this.runGit(status.repoRoot, ['stash', 'list', '--pretty=format:%gd%x1f%gs']);
      return stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line, index) => {
          const [ref, message] = line.split('\x1f');
          return { index, ref, message };
        });
    } catch {
      return [];
    }
  }

  public async stashPush(workspacePath: string, message?: string): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    const args = ['stash', 'push', '-u'];
    if (message?.trim()) args.push('-m', message.trim());
    await this.runGit(status.repoRoot, args);
    return this.getStatus(status.repoRoot);
  }

  public async stashPop(workspacePath: string, index = 0): Promise<GitStatusSummary> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) throw new Error('Not a Git repository.');
    await this.runGit(status.repoRoot, ['stash', 'pop', `stash@{${index}}`]);
    return this.getStatus(status.repoRoot);
  }

  public async listWorktrees(workspacePath: string): Promise<GitWorktreeEntry[]> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) {
      return [];
    }
    const { stdout } = await this.runGit(status.repoRoot, ['worktree', 'list', '--porcelain']);
    const entries: GitWorktreeEntry[] = [];
    const blocks = stdout.split(/\r?\n\r?\n/).map((b) => b.trim()).filter(Boolean);
    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split(/\r?\n/);
      let wtPath = '';
      let head = '';
      let branch: string | undefined;
      for (const line of lines) {
        if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim();
        else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim();
        else if (line.startsWith('branch ')) {
          branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
        }
      }
      if (wtPath) {
        entries.push({ path: wtPath, head, branch, isMain: i === 0 });
      }
    }
    return entries;
  }

  public async addWorktree(
    workspacePath: string,
    options?: { branchName?: string; targetDir?: string }
  ): Promise<{ path: string; branch: string; repoRoot: string }> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) {
      throw new Error('Workspace is not a valid Git repository.');
    }

    const repoRoot = path.resolve(status.repoRoot);
    const slug = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const branch = (options?.branchName?.trim() || `fork/${slug}`).replace(/\s+/g, '-');
    if (
      !/^[a-zA-Z0-9._/-]+$/.test(branch) ||
      branch.startsWith('-') ||
      branch.includes('..') ||
      branch.endsWith('/') ||
      branch.endsWith('.lock')
    ) {
      throw new Error(`Invalid Git branch name for worktree: "${branch}".`);
    }

    const defaultParent = path.dirname(repoRoot);
    const defaultName = `${path.basename(repoRoot)}-fork-${slug}`;
    const targetDir = path.resolve(options?.targetDir?.trim() || path.join(defaultParent, defaultName));

    if (fs.existsSync(targetDir)) {
      throw new Error(`Target worktree directory already exists: ${targetDir}. Refusing to overwrite.`);
    }

    await this.runGit(repoRoot, ['worktree', 'add', '-b', branch, targetDir]);
    return { path: targetDir, branch, repoRoot };
  }

  public async removeWorktree(
    workspacePath: string,
    worktreePath: string,
    force = false
  ): Promise<{ removed: boolean }> {
    const status = await this.getStatus(workspacePath);
    if (!status.isRepository || !status.repoRoot) {
      throw new Error('Workspace is not a valid Git repository.');
    }
    const args = ['worktree', 'remove'];
    if (force) args.push('--force');
    args.push(path.resolve(worktreePath));
    await this.runGit(status.repoRoot, args);
    return { removed: true };
  }

  public registerHandlers(): IpcHandlerRegistration[] {
    return [
      {
        channel: Channels.Git.StatusRequest,
        handler: async (p: { workspacePath: string }) => await this.getStatus(p.workspacePath),
      },
      {
        channel: Channels.Git.DiffRequest,
        handler: async (p: { workspacePath: string; filePath: string; staged?: boolean }) =>
          await this.getDiff(p.workspacePath, p.filePath, Boolean(p.staged)),
      },
      {
        channel: Channels.Git.StageRequest,
        handler: async (p: { workspacePath: string; paths: string[] }) =>
          await this.stage(p.workspacePath, p.paths || []),
      },
      {
        channel: Channels.Git.UnstageRequest,
        handler: async (p: { workspacePath: string; paths: string[] }) =>
          await this.unstage(p.workspacePath, p.paths || []),
      },
      {
        channel: Channels.Git.DiscardRequest,
        handler: async (p: { workspacePath: string; paths: string[] }) =>
          await this.discard(p.workspacePath, p.paths || []),
      },
      {
        channel: Channels.Git.CommitRequest,
        handler: async (p: { workspacePath: string; message: string; amend?: boolean }) =>
          await this.commit(p.workspacePath, p.message, Boolean(p.amend)),
      },
      {
        channel: Channels.Git.LogRequest,
        handler: async (p: { workspacePath: string; limit?: number }) =>
          await this.getLog(p.workspacePath, p.limit),
      },
      {
        channel: Channels.Git.BranchesRequest,
        handler: async (p: { workspacePath: string }) => await this.getBranches(p.workspacePath),
      },
      {
        channel: Channels.Git.CreateBranchRequest,
        handler: async (p: { workspacePath: string; name: string; checkout?: boolean }) =>
          await this.createBranch(p.workspacePath, p.name, p.checkout ?? true),
      },
      {
        channel: Channels.Git.SwitchBranchRequest,
        handler: async (p: { workspacePath: string; name: string }) =>
          await this.switchBranch(p.workspacePath, p.name),
      },
      {
        channel: Channels.Git.DeleteBranchRequest,
        handler: async (p: { workspacePath: string; name: string; force?: boolean }) =>
          await this.deleteBranch(p.workspacePath, p.name, Boolean(p.force)),
      },
      {
        channel: Channels.Git.FetchRequest,
        handler: async (p: { workspacePath: string }) => await this.fetch(p.workspacePath),
      },
      {
        channel: Channels.Git.PullRequest,
        handler: async (p: { workspacePath: string }) => await this.pull(p.workspacePath),
      },
      {
        channel: Channels.Git.PushRequest,
        handler: async (p: { workspacePath: string }) => await this.push(p.workspacePath),
      },
      {
        channel: Channels.Git.RemotesRequest,
        handler: async (p: { workspacePath: string }) => await this.getRemotes(p.workspacePath),
      },
      {
        channel: Channels.Git.StashListRequest,
        handler: async (p: { workspacePath: string }) => await this.getStashes(p.workspacePath),
      },
      {
        channel: Channels.Git.StashPushRequest,
        handler: async (p: { workspacePath: string; message?: string }) =>
          await this.stashPush(p.workspacePath, p.message),
      },
      {
        channel: Channels.Git.StashPopRequest,
        handler: async (p: { workspacePath: string; index?: number }) =>
          await this.stashPop(p.workspacePath, p.index ?? 0),
      },
      {
        channel: Channels.Git.WorktreeListRequest,
        handler: async (p: { workspacePath: string }) => await this.listWorktrees(p.workspacePath),
      },
      {
        channel: Channels.Git.WorktreeAddRequest,
        handler: async (p: { workspacePath: string; branchName?: string; targetDir?: string }) =>
          await this.addWorktree(p.workspacePath, { branchName: p.branchName, targetDir: p.targetDir }),
      },
      {
        channel: Channels.Git.WorktreeRemoveRequest,
        handler: async (p: { workspacePath: string; worktreePath: string; force?: boolean }) =>
          await this.removeWorktree(p.workspacePath, p.worktreePath, Boolean(p.force)),
      },
    ];
  }
}
