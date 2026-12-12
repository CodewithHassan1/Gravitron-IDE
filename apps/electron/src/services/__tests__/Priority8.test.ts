import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classifyUpdateError, resolveCustomUpdateFeed } from '../UpdateService';
import { SkillsService, BUILTIN_SKILLS } from '../SkillsService';
import { AgentHooksService, BUILTIN_HOOK_TEMPLATES } from '../security/AgentHooksService';
import { ExecutionPolicyService } from '../security/ExecutionPolicyService';

describe('Priority 8 — Update Status, Zero-Config Skills & Hooks', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitron-p8-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('uses custom update feeds only in development, never in packaged clients', () => {
    expect(resolveCustomUpdateFeed(true, 'https://old-private-feed.example/releases')).toBe('');
    expect(resolveCustomUpdateFeed(false, ' https://localhost/releases/ ')).toBe('https://localhost/releases/');
    expect(resolveCustomUpdateFeed(false, undefined)).toBe('');
  });

  it('Phase 11 / 8A: classifyUpdateError strictly distinguishes no-published-release from up-to-date and real errors', () => {
    const noRel = classifyUpdateError(new Error('No published versions on GitHub'));
    expect(noRel.kind).toBe('no_published_releases');
    expect(noRel.message).toBe('No published release available.');
    expect(noRel.message).not.toMatch(/up to date/i);

    const netErr = classifyUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED'));
    expect(netErr.kind).toBe('network_error');

    const authErr = classifyUpdateError(new Error('HttpError: 401 Unauthorized'));
    expect(authErr.kind).toBe('auth_error');

    const yamlErr = classifyUpdateError(new Error('Unable to parse latest.yml YAML'));
    expect(yamlErr.kind).toBe('malformed_metadata');

    const feedErr = classifyUpdateError(new Error('HttpError: 404 Not Found'));
    expect(feedErr.kind).toBe('invalid_feed');
  });

  it('Phase 9: SkillsService ships 8 built-in skills on first launch and supports custom CRUD + safe import', async () => {
    const userSkillsDir = path.join(tmpRoot, 'user-skills');
    const policyService = new ExecutionPolicyService(path.join(tmpRoot, 'policy'));
    const skillsService = new SkillsService({
      userSkillsDir,
      stateFilePath: path.join(tmpRoot, 'skills-state.json'),
      executionPolicyService: policyService,
    });

    const initial = await skillsService.listSkills();
    const builtins = initial.skills.filter((s) => s.provenance === 'builtin');
    expect(builtins.length).toBe(BUILTIN_SKILLS.length);
    expect(builtins.length).toBeGreaterThanOrEqual(8);

    // Enable a built-in skill -> appears in active agent context
    await skillsService.setSkillEnabled('builtin:code-review', true);
    const ctx = await skillsService.getActiveSkillsContext();
    expect(ctx.activeSkillNames).toContain('Code Review');

    // Save custom skill -> persists to ~/.agents/skills/<slug>/SKILL.md
    const created = await skillsService.saveCustomSkill({
      name: 'API Contract Reviewer',
      description: 'Checks OpenAPI schemas against handlers',
      instructions: 'Compare request/response types strictly.',
    });
    expect(created.skillId).toBe('user:api-contract-reviewer');
    expect(fs.existsSync(path.join(userSkillsDir, 'api-contract-reviewer', 'SKILL.md'))).toBe(true);

    // Import valid SKILL.md
    const imported = await skillsService.importSkillMarkdown({
      markdown: '---\nname: SQL Safety\ndescription: Prevents unsafe raw SQL\n---\nAlways use parameterized queries.',
    });
    expect(imported.skillId).toBe('user:sql-safety');

    // Reject malformed SKILL.md import
    await expect(
      skillsService.importSkillMarkdown({ markdown: 'missing frontmatter' })
    ).rejects.toThrow();

    // Delete custom skill removes directory
    await skillsService.deleteCustomSkill({ id: 'user:api-contract-reviewer' });
    expect(fs.existsSync(path.join(userSkillsDir, 'api-contract-reviewer'))).toBe(false);
  });

  it('Phase 8: AgentHooksService ships 5 built-in templates and supports atomic CRUD + safe testHook', async () => {
    const userHooksPath = path.join(tmpRoot, 'hooks.json');
    const policyService = new ExecutionPolicyService(path.join(tmpRoot, 'hooks-policy'));
    const hooksService = new AgentHooksService({
      userHooksPath,
      stateFilePath: path.join(tmpRoot, 'hooks-state.json'),
      auditFilePath: path.join(tmpRoot, 'hooks-audit.jsonl'),
      executionPolicyService: policyService,
    });

    const initial = await hooksService.listHooks();
    const builtins = initial.filter((h) => h.provenance === 'builtin');
    expect(builtins.length).toBe(BUILTIN_HOOK_TEMPLATES.length);
    expect(builtins.length).toBeGreaterThanOrEqual(5);

    // Create user audit_note hook -> persisted atomically
    const saved = await hooksService.saveUserHook({
      name: 'Track Verification',
      event: 'on_task_complete',
      action: 'audit_note',
    });
    expect(saved.hookId).toBe('user:track-verification');
    expect(fs.existsSync(userHooksPath)).toBe(true);

    // Test audit_note hook -> allowed & audited
    const testOk = await hooksService.testHook({ id: 'user:track-verification' });
    expect(testOk.ok).toBe(true);
    expect(testOk.decision).toBe('allowed');

    // Command hook saved -> still marked unsupported_command_hook & testHook fails closed
    const savedCmd = await hooksService.saveUserHook({
      name: 'Unsafe Shell',
      event: 'pre_tool_use',
      action: 'command',
      command: 'echo hi',
    });
    const cmdEntry = savedCmd.hooks.find((h) => h.id === savedCmd.hookId);
    expect(cmdEntry?.supportStatus).toBe('unsupported_command_hook');
    expect(cmdEntry?.enabled).toBe(false);

    const testCmd = await hooksService.testHook({ id: savedCmd.hookId });
    expect(testCmd.ok).toBe(false);
    expect(testCmd.decision).toBe('denied');

    // Delete custom hook
    const afterDelete = await hooksService.deleteUserHook({ id: 'user:track-verification' });
    expect(afterDelete.some((h) => h.id === 'user:track-verification')).toBe(false);
  });
});
