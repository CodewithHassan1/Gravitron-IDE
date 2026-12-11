import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import {
  abortEgressForExtension,
  checkBlockedIpAddress,
  executeGuardedEgressFetch,
  normalizeAllowedDomain,
} from '../ExtensionEgressGuard';
import { SkillsService } from '../SkillsService';
import { AgentHooksService } from '../security/AgentHooksService';
import { ExecutionPolicyService } from '../security/ExecutionPolicyService';
import { TypeScriptDiagnosticsService } from '../TypeScriptDiagnosticsService';

describe('Priority 7C — Egress Guard, Skills, Policy-Gated Hooks & Cross-File TypeScript', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitron-p7c-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows handle delay
    }
  });

  it('Part A: ExtensionEgressGuard blocks private/loopback/metadata IPs, DNS rebinding, redirects, and allows explicitly allowlisted destinations with audit', async () => {
    // 1. Direct IP blocklist checks (including hex IPv4-mapped IPv6 & IDN/alternate IP normalization)
    expect(checkBlockedIpAddress('127.0.0.1')).toMatch(/Loopback/i);
    expect(checkBlockedIpAddress('::1')).toMatch(/Loopback/i);
    expect(checkBlockedIpAddress('::ffff:127.0.0.1')).toMatch(/Loopback/i);
    expect(checkBlockedIpAddress('::ffff:7f00:1')).toMatch(/Loopback/i);
    expect(checkBlockedIpAddress('::ffff:a9fe:a9fe')).toMatch(/metadata/i);
    expect(normalizeAllowedDomain('2130706433')).toBeNull();
    expect(normalizeAllowedDomain('0x7f000001')).toBeNull();
    expect(normalizeAllowedDomain('bücher.example')).toBe('xn--bcher-kva.example');
    expect(checkBlockedIpAddress('10.0.0.5')).toMatch(/Private/i);
    expect(checkBlockedIpAddress('172.17.0.1')).toMatch(/Private/i);
    expect(checkBlockedIpAddress('192.168.1.10')).toMatch(/Private/i);
    expect(checkBlockedIpAddress('169.254.169.254')).toMatch(/metadata/i);
    expect(checkBlockedIpAddress('fc00::1')).toMatch(/private/i);
    expect(checkBlockedIpAddress('fe80::1')).toMatch(/Link-local/i);
    expect(checkBlockedIpAddress('93.184.216.34')).toBeNull();

    const audits: Array<{ host: string; decision: string; reason: string }> = [];

    // 2. Default-deny when not approved
    const deniedNoApproval = await executeGuardedEgressFetch(
      { url: 'https://api.example.com/data' },
      {
        extensionId: 'ext.test',
        networkApproved: false,
        allowedDomains: ['api.example.com'],
        onAudit: (e) => audits.push(e),
      }
    );
    expect(deniedNoApproval.ok).toBe(false);
    expect(deniedNoApproval.code).toBe('NETWORK_NOT_APPROVED');

    // 3. Default-deny unallowlisted domain & raw IP literal
    const deniedDomain = await executeGuardedEgressFetch(
      { url: 'https://evil.example.com/' },
      {
        extensionId: 'ext.test',
        networkApproved: true,
        allowedDomains: ['api.example.com'],
        onAudit: (e) => audits.push(e),
      }
    );
    expect(deniedDomain.code).toBe('DOMAIN_NOT_ALLOWED');

    const deniedIp = await executeGuardedEgressFetch(
      { url: 'https://169.254.169.254/latest/meta-data/' },
      {
        extensionId: 'ext.test',
        networkApproved: true,
        allowedDomains: ['169.254.169.254'],
        onAudit: (e) => audits.push(e),
      }
    );
    expect(deniedIp.code).toBe('DIRECT_IP_DENIED');

    // 4. DNS rebinding / hostname-to-metadata-IP blocked
    const deniedRebind = await executeGuardedEgressFetch(
      { url: 'https://api.example.com/steal' },
      {
        extensionId: 'ext.test',
        networkApproved: true,
        allowedDomains: ['api.example.com'],
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        onAudit: (e) => audits.push(e),
      }
    );
    expect(deniedRebind.code).toBe('DESTINATION_IP_BLOCKED');

    // 5. Real disposable HTTP server: allowed destination succeeds, 302 redirect is blocked, in-flight abort works
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/hang') {
        // Intentionally hold connection open to verify immediate revocation abort
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, host: req.headers.host }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;

    try {
      const okRes = await executeGuardedEgressFetch(
        { url: `http://allowed.test:${port}/hello` },
        {
          extensionId: 'ext.test',
          networkApproved: true,
          allowedDomains: ['allowed.test'],
          allowHttp: true,
          allowLoopbackForTest: true,
          lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
          onAudit: (e) => audits.push(e),
        }
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.status).toBe(200);
      expect(okRes.body).toContain('"ok":true');

      const redirRes = await executeGuardedEgressFetch(
        { url: `http://allowed.test:${port}/redirect` },
        {
          extensionId: 'ext.test',
          networkApproved: true,
          allowedDomains: ['allowed.test'],
          allowHttp: true,
          allowLoopbackForTest: true,
          lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
          onAudit: (e) => audits.push(e),
        }
      );
      expect(redirRes.ok).toBe(false);
      expect(redirRes.code).toBe('REDIRECT_BLOCKED');

      // In-flight cancellation on revocation
      const hangPromise = executeGuardedEgressFetch(
        { url: `http://allowed.test:${port}/hang` },
        {
          extensionId: 'ext.abort-test',
          networkApproved: true,
          allowedDomains: ['allowed.test'],
          allowHttp: true,
          allowLoopbackForTest: true,
          timeoutMs: 8000,
          lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
          onAudit: (e) => audits.push(e),
        }
      );
      await new Promise((r) => setTimeout(r, 80));
      const abortedCount = abortEgressForExtension('ext.abort-test');
      expect(abortedCount).toBe(1);
      const hangRes = await hangPromise;
      expect(hangRes.ok).toBe(false);
      expect(hangRes.code).toBe('EGRESS_REVOKED');
    } finally {
      server.close();
    }

    expect(audits.some((a) => a.decision === 'allowed')).toBe(true);
    expect(audits.some((a) => a.decision === 'denied')).toBe(true);
  });

  it('Part B: SkillsService discovers user/workspace skills, rejects malformed frontmatter, respects trust, handles duplicates, and updates active agent context', async () => {
    const userSkillsDir = path.join(tmpRoot, 'user-skills');
    const wsDir = path.join(tmpRoot, 'workspace');
    const wsSkillsDir = path.join(wsDir, '.agents', 'skills');
    fs.mkdirSync(path.join(userSkillsDir, 'clean-code'), { recursive: true });
    fs.mkdirSync(path.join(userSkillsDir, 'broken-skill'), { recursive: true });
    fs.mkdirSync(path.join(wsSkillsDir, 'clean-code'), { recursive: true });

    fs.writeFileSync(
      path.join(userSkillsDir, 'clean-code', 'SKILL.md'),
      '---\nname: clean-code\ndescription: User clean code guidelines\n---\nAlways write readable code.',
      'utf8'
    );
    fs.writeFileSync(
      path.join(userSkillsDir, 'broken-skill', 'SKILL.md'),
      'no frontmatter here',
      'utf8'
    );
    fs.writeFileSync(
      path.join(wsSkillsDir, 'clean-code', 'SKILL.md'),
      '---\nname: clean-code\ndescription: Workspace clean code override\n---\nWorkspace rules.',
      'utf8'
    );

    const policyService = new ExecutionPolicyService(path.join(tmpRoot, 'policy'));
    const skillsService = new SkillsService({
      userSkillsDir,
      stateFilePath: path.join(tmpRoot, 'skills-state.json'),
      executionPolicyService: policyService,
    });

    // Untrusted workspace: workspace skill is blocked; user skill is active; broken skill flagged invalid
    const untrustedList = await skillsService.listSkills(wsDir);
    const wsSkillUntrusted = untrustedList.skills.find((s) => s.provenance === 'workspace');
    const userSkill = untrustedList.skills.find((s) => s.id === 'user:clean-code');
    const brokenSkill = untrustedList.skills.find((s) => s.id === 'user:broken-skill');
    expect(wsSkillUntrusted?.trusted).toBe(false);
    expect(wsSkillUntrusted?.enabled).toBe(false);
    expect(userSkill?.enabled).toBe(true);
    expect(brokenSkill?.valid).toBe(false);

    const ctx1 = await skillsService.getActiveSkillsContext(wsDir);
    expect(ctx1.activeSkillNames).toEqual(['clean-code']);
    expect(ctx1.contextBlock).toContain('User clean code guidelines');

    // Disable user skill -> immediately removed from active agent context
    await skillsService.setSkillEnabled('user:clean-code', false, wsDir);
    const ctx2 = await skillsService.getActiveSkillsContext(wsDir);
    expect(ctx2.activeCount).toBe(0);
    expect(ctx2.contextBlock).toBe('');

    // Re-enable and trust workspace -> workspace skill takes precedence and flags user skill as duplicate
    await skillsService.setSkillEnabled('user:clean-code', true, wsDir);
    policyService.setWorkspaceTrust(wsDir, 'trusted');
    const trustedList = await skillsService.listSkills(wsDir);
    expect(trustedList.skills.find((s) => s.id === 'workspace:clean-code')?.enabled).toBe(true);
    expect(trustedList.skills.find((s) => s.id === 'user:clean-code')?.duplicateOf).toBe('workspace:clean-code');
  });

  it('Part C: AgentHooksService validates manifests, enforces restricted workspace & approval policy, and audits outcomes', async () => {
    const wsDir = path.join(tmpRoot, 'hooks-ws');
    fs.mkdirSync(path.join(wsDir, '.gravitron'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, '.gravitron', 'hooks.json'),
      JSON.stringify({
        hooks: [
          { id: 'audit-1', name: 'Log Completion', event: 'on_task_complete', action: 'audit_note' },
          { id: 'mod-1', name: 'Format Files', event: 'on_task_complete', action: 'command', command: 'echo hi', modifiesFiles: true },
          { id: 'bad-ev', name: 'Invalid Event', event: 'nonexistent_event', action: 'audit_note' },
        ],
      }),
      'utf8'
    );

    const policyService = new ExecutionPolicyService(path.join(tmpRoot, 'hooks-policy'));
    const hooksService = new AgentHooksService({
      userHooksPath: path.join(tmpRoot, 'no-user-hooks.json'),
      stateFilePath: path.join(tmpRoot, 'hooks-state.json'),
      auditFilePath: path.join(tmpRoot, 'hooks-audit.jsonl'),
      executionPolicyService: policyService,
    });

    const listed = await hooksService.listHooks(wsDir);
    expect(listed.find((h) => h.id === 'workspace:bad-ev')?.valid).toBe(false);
    expect(listed.find((h) => h.id === 'workspace:audit-1')?.supportStatus).toBe('supported_executable');
    expect(listed.find((h) => h.id === 'workspace:mod-1')?.supportStatus).toBe('unsupported_command_hook');
    expect(listed.find((h) => h.id === 'workspace:mod-1')?.enabled).toBe(false);

    // Restricted workspace blocks all workspace hooks
    policyService.setWorkspaceTrust(wsDir, 'restricted');
    const resRestricted = await hooksService.dispatchEvent({ event: 'on_task_complete', workspacePath: wsDir });
    expect(resRestricted.executed).toBe(0);
    expect(resRestricted.denied).toBeGreaterThanOrEqual(1);

    // Trusted workspace allows non-modifying audit_note hook
    policyService.setWorkspaceTrust(wsDir, 'trusted');
    const resTrusted = await hooksService.dispatchEvent({
      event: 'on_task_complete',
      workspacePath: wsDir,
      detail: 'Task finished',
    });
    expect(resTrusted.executed).toBe(1);

    const audit = await hooksService.getAuditLog(20);
    expect(audit.some((a) => a.hookId === 'workspace:audit-1' && a.decision === 'allowed')).toBe(true);
  });

  it('Part E: TypeScriptDiagnosticsService performs cross-file Go to Definition, Find References, Rename Preview (no disk mutation), concurrent-edit guard, and safe Apply', () => {
    const wsDir = path.join(tmpRoot, 'ts-ws');
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'node', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'utf8'
    );
    const mathPath = path.join(wsDir, 'src', 'math.ts');
    const consumerPath = path.join(wsDir, 'src', 'consumer.ts');
    const originalMath = 'export function computeSum(a: number, b: number): number {\n  return a + b;\n}\n';
    const originalConsumer = 'import { computeSum } from "./math";\nexport const total = computeSum(2, 3);\n';
    fs.writeFileSync(mathPath, originalMath, 'utf8');
    fs.writeFileSync(consumerPath, originalConsumer, 'utf8');

    const tsService = new TypeScriptDiagnosticsService();

    // 1. Cross-file Go to Definition from consumer.ts line 2 col 23 (computeSum) -> math.ts line 1
    const defs = tsService.findDefinition(wsDir, 'src/consumer.ts', 2, 23);
    expect(defs.length).toBeGreaterThanOrEqual(1);
    expect(defs[0].uri).toBe('src/math.ts');
    expect(defs[0].line).toBe(1);

    // 2. Cross-file Find References across both files
    const refs = tsService.findReferences(wsDir, 'src/math.ts', 1, 18);
    const refUris = new Set(refs.map((r) => r.uri));
    expect(refUris.has('src/math.ts')).toBe(true);
    expect(refUris.has('src/consumer.ts')).toBe(true);

    // 3. Rename Symbol Preview must NOT modify files on disk
    const preview = tsService.previewRenameSymbol(wsDir, 'src/math.ts', 1, 18, 'calculateTotal');
    expect(preview.canRename).toBe(true);
    expect(preview.edits.length).toBeGreaterThanOrEqual(3);
    expect(fs.readFileSync(mathPath, 'utf8')).toBe(originalMath);
    expect(fs.readFileSync(consumerPath, 'utf8')).toBe(originalConsumer);

    // 4. Concurrent modification guard rejects apply if disk changed
    fs.writeFileSync(consumerPath, originalConsumer.replace('computeSum', 'changedMeanwhile'), 'utf8');
    const conflict = tsService.applyRenameSymbol(wsDir, preview.edits);
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('CONCURRENT_MODIFICATION');

    // 5. Restore original and apply rename cleanly across both files
    fs.writeFileSync(consumerPath, originalConsumer, 'utf8');
    const applied = tsService.applyRenameSymbol(wsDir, preview.edits);
    expect(applied.ok).toBe(true);
    expect(applied.filesModified.length).toBe(2);
    expect(fs.readFileSync(mathPath, 'utf8')).toContain('export function calculateTotal');
    expect(fs.readFileSync(consumerPath, 'utf8')).toContain('calculateTotal(2, 3)');
  });
});
