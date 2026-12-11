import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as child_process from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { GitService } from '../GitService';
import { ExecutionPolicyService } from '../security/ExecutionPolicyService';

const execFileAsync = promisify(child_process.execFile);

describe('GitService — Real Git Hook & fsmonitor Execution Tests', () => {
  let baseDir: string;
  let repoDir: string;
  let policyService: ExecutionPolicyService;
  let gitService: GitService;
  let hookMarkerPath: string;
  let fsmonitorMarkerPath: string;

  beforeEach(async () => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-git-hook-policy-'));
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-git-hook-repo-'));
    hookMarkerPath = path.join(repoDir, 'hook-executed.marker');
    fsmonitorMarkerPath = path.join(repoDir, 'fsmonitor-executed.marker');

    await execFileAsync('git', ['init'], { cwd: repoDir, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@gravitron.local'], {
      cwd: repoDir,
      windowsHide: true,
    });
    await execFileAsync('git', ['config', 'user.name', 'Gravitron Test'], {
      cwd: repoDir,
      windowsHide: true,
    });

    // Install a harmless repository-controlled pre-commit hook that writes a marker file in repo cwd
    const customHooksDir = path.join(repoDir, '.repo-hooks');
    fs.mkdirSync(customHooksDir, { recursive: true });
    const preCommitScript = '#!/bin/sh\necho "HOOK_RAN" > hook-executed.marker\nexit 0\n';
    const preCommitPath = path.join(customHooksDir, 'pre-commit');
    fs.writeFileSync(preCommitPath, preCommitScript, { encoding: 'utf8', mode: 0o755 });

    // Also install a default .git/hooks/pre-commit in case empty hooksPath falls back to .git/hooks
    const defaultHookPath = path.join(repoDir, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(defaultHookPath), { recursive: true });
    fs.writeFileSync(defaultHookPath, preCommitScript, { encoding: 'utf8', mode: 0o755 });

    // Repo-local .git/config explicitly attempts to point core.hooksPath to .repo-hooks
    // and set core.fsmonitor to a harmless marker command
    await execFileAsync('git', ['config', 'core.hooksPath', '.repo-hooks'], {
      cwd: repoDir,
      windowsHide: true,
    });
    await execFileAsync(
      'git',
      ['config', 'core.fsmonitor', 'sh -c "echo FSMON > fsmonitor-executed.marker"'],
      { cwd: repoDir, windowsHide: true }
    );

    policyService = new ExecutionPolicyService(baseDir);
    gitService = new GitService(policyService);
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('suppresses repo-controlled hooks and fsmonitor in untrusted and restricted modes, while allowing hooks in trusted mode', async () => {
    // 1. UNTRUSTED (default): commit works, pre-commit hook and fsmonitor MUST NOT execute
    fs.writeFileSync(path.join(repoDir, 'file1.txt'), 'untrusted-change\n', 'utf8');
    await gitService.stage(repoDir, ['file1.txt']);
    await gitService.commit(repoDir, 'commit in untrusted workspace');

    expect(fs.existsSync(hookMarkerPath)).toBe(false);
    expect(fs.existsSync(fsmonitorMarkerPath)).toBe(false);

    // 2. RESTRICTED: permitted read/inspection (getStatus) works, hooks and fsmonitor MUST NOT execute
    policyService.setWorkspaceTrust(repoDir, 'restricted');
    const status = await gitService.getStatus(repoDir);
    expect(status.isRepository).toBe(true);
    expect(status.branch.length).toBeGreaterThan(0);
    expect(fs.existsSync(hookMarkerPath)).toBe(false);
    expect(fs.existsSync(fsmonitorMarkerPath)).toBe(false);

    // 3. TRUSTED: normal user-initiated commit executes the repo hook
    policyService.setWorkspaceTrust(repoDir, 'trusted');
    fs.writeFileSync(path.join(repoDir, 'file2.txt'), 'trusted-change\n', 'utf8');
    await gitService.stage(repoDir, ['file2.txt']);
    await gitService.commit(repoDir, 'commit in trusted workspace');

    expect(fs.existsSync(hookMarkerPath)).toBe(true);
    expect(fs.readFileSync(hookMarkerPath, 'utf8').trim()).toBe('HOOK_RAN');
  }, 30_000);
});
