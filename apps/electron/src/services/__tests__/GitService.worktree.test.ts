import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GitService } from '../GitService';

describe('GitService — Safe Git Worktrees for Conversation Forking', () => {
  let tmpRoot: string;
  let repoDir: string;
  let gitService: GitService;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitron-wt-test-'));
    repoDir = path.join(tmpRoot, 'main-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@gravitron.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Gravitron Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'MAIN_ORIGINAL\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
    gitService = new GitService();
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows handle release delay
    }
  });

  it('creates an isolated worktree, refuses to overwrite existing dirs, keeps edits isolated, and removes cleanly', async () => {
    const existingDir = path.join(tmpRoot, 'already-exists');
    fs.mkdirSync(existingDir, { recursive: true });
    await expect(
      gitService.addWorktree(repoDir, { branchName: 'fork/collide', targetDir: existingDir })
    ).rejects.toThrow(/already exists/i);

    const wtDir = path.join(tmpRoot, 'fork-wt-1');
    const created = await gitService.addWorktree(repoDir, {
      branchName: 'fork/experiment-1',
      targetDir: wtDir,
    });
    expect(created.branch).toBe('fork/experiment-1');
    expect(fs.existsSync(path.join(created.path, 'app.txt'))).toBe(true);

    // Edits in the forked worktree must NOT alter the original repository's working files
    fs.writeFileSync(path.join(created.path, 'app.txt'), 'FORK_MODIFIED\n', 'utf8');
    expect(fs.readFileSync(path.join(repoDir, 'app.txt'), 'utf8')).toBe('MAIN_ORIGINAL\n');

    const listed = await gitService.listWorktrees(repoDir);
    expect(listed.length).toBe(2);
    expect(listed.some((w) => w.branch === 'fork/experiment-1')).toBe(true);

    const removed = await gitService.removeWorktree(repoDir, created.path, true);
    expect(removed.removed).toBe(true);
    const afterRemove = await gitService.listWorktrees(repoDir);
    expect(afterRemove.length).toBe(1);
  });
});
