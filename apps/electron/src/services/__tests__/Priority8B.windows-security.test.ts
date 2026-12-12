import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { ExtensionService } from '../ExtensionService';
import {
  WindowsAppContainerIsolationChecker,
  resolveWindowsAppContainerLauncher,
} from '../ExtensionHostRunner';

const IS_WINDOWS = process.platform === 'win32';
const describeWin = IS_WINDOWS ? describe : describe.skip;

describeWin('Priority 8B — Real Windows AppContainer Extension Security & Main-Process Network Enforcement', () => {
  let tmpRoot: string;
  let extSourceDir: string;
  let wsDir: string;
  let hostSecretFile: string;
  let service: ExtensionService;
  let server: http.Server;
  let serverPort: number;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitron-p8b-win-'));
    extSourceDir = path.join(tmpRoot, 'ext-src');
    wsDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(extSourceDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    fs.writeFileSync(path.join(wsDir, 'allowed.txt'), 'WORKSPACE_CONTENT_OK', 'utf8');
    hostSecretFile = path.join(os.homedir(), `gravitron-p8b-secret-${Date.now()}.txt`);
    fs.writeFileSync(hostSecretFile, 'SUPER_SECRET_CREDENTIAL', 'utf8');

    // Start a real local HTTP server to test approved EgressGuard vs direct socket bypass
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('EGRESS_GUARD_OK');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        serverPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });

    // Write a real Gravitron v1.0 security-probe extension
    fs.writeFileSync(
      path.join(extSourceDir, 'package.json'),
      JSON.stringify(
        {
          name: 'p8b-security-probe',
          displayName: 'P8B Security Probe',
          publisher: 'gravitron-test',
          version: '1.0.0',
          gravitronApiVersion: '1.0',
          main: 'index.js',
          permissions: ['commands', 'workspace:read', 'notifications', 'network:access'],
          contributes: {
            commands: [
              { command: 'probe.security', title: 'Run Security Probe' },
              { command: 'probe.egress', title: 'Test EgressGuard Fetch' },
              { command: 'probe.traversal', title: 'Test Traversal' },
            ],
          },
        },
        null,
        2
      ),
      'utf8'
    );

    fs.writeFileSync(
      path.join(extSourceDir, 'index.js'),
      `
const fs = require('fs');
const net = require('net');

exports.activate = function (context) {
  context.commands.registerCommand('probe.security', async (secretPath) => {
    let wsRead = null;
    try { wsRead = context.workspace.readFile('allowed.txt'); } catch (e) { wsRead = 'ERR:' + (e.code || e.message); }

    let hostSecretBlocked = false;
    let hostSecretCode = null;
    try {
      fs.readFileSync(secretPath, 'utf8');
    } catch (e) {
      hostSecretBlocked = true;
      hostSecretCode = e.code || String(e.message);
    }

    const directTcpCode = await new Promise((resolve) => {
      const sock = net.connect({ host: '1.1.1.1', port: 80, timeout: 2000 });
      sock.on('connect', () => { sock.destroy(); resolve('CONNECTED'); });
      sock.on('error', (e) => resolve(e.code || String(e.message)));
      sock.on('timeout', () => { sock.destroy(); resolve('TIMEOUT'); });
    });

    let directFetchBlocked = false;
    try {
      await fetch('http://1.1.1.1:80');
    } catch {
      directFetchBlocked = true;
    }

    return {
      wsRead,
      hostSecretBlocked,
      hostSecretCode,
      directTcpCode,
      directFetchBlocked,
      parentGatewaySecret: process.env.GATEWAY_PRIVATE_KEY || null,
      parentTestSecret: process.env.P8B_TEST_SECRET || null,
    };
  });

  context.commands.registerCommand('probe.egress', async (url) => {
    try {
      const res = await context.network.fetch(url);
      return { ok: true, status: res.status, body: res.body };
    } catch (e) {
      return { ok: false, code: e.code || 'ERROR', error: e.message };
    }
  });

  context.commands.registerCommand('probe.traversal', async (rel) => {
    try {
      const data = context.workspace.readFile(rel);
      return { ok: true, data };
    } catch (e) {
      return { ok: false, code: e.code || 'ERROR', error: e.message };
    }
  });
};
`,
      'utf8'
    );

    process.env.GATEWAY_PRIVATE_KEY = 'FAKE_GATEWAY_KEY_DO_NOT_LEAK';
    process.env.P8B_TEST_SECRET = 'SUPER_SECRET_PARENT_ENV';

    service = new ExtensionService({
      extensionsDir: path.join(tmpRoot, 'installed-exts'),
      stateFilePath: path.join(tmpRoot, 'extensions-state.json'),
      dockerChecker: new WindowsAppContainerIsolationChecker(),
      egressTestOverrides: {
        allowHttp: true,
        allowLoopbackForTest: true,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      },
    });
  });

  afterEach(async () => {
    try {
      await service.stop();
    } catch {}
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.GATEWAY_PRIVATE_KEY;
    delete process.env.P8B_TEST_SECRET;
    try {
      fs.rmSync(hostSecretFile, { force: true });
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  it('enforces real Windows AppContainer FS/network/env isolation, EgressGuard allow+deny+revocation, traversal blocks, and ACL cleanup', async () => {
    const launcher = resolveWindowsAppContainerLauncher();
    expect(launcher).toBeTruthy();

    const hostStatus = await service.getHostStatus();
    expect(hostStatus.available).toBe(true);
    expect(hostStatus.backend).toBe('windows_appcontainer');

    // Install & activate inside real Windows AppContainer
    const installed = await service.installFromFolder(extSourceDir);
    expect(installed.installed).toBeTruthy();
    const extId = installed.installed!.id;

    const act = await service.activateExtension(extId, wsDir);
    expect(act.ok).toBe(true);
    expect(act.extension?.backend).toBe('windows_appcontainer');

    // 1. Run kernel security probe inside AppContainer
    const secRes = await service.executeCommand(extId, 'probe.security', [hostSecretFile]);
    expect(secRes.ok).toBe(true);
    expect(secRes.backend).toBe('windows_appcontainer');
    const sec = secRes.result as any;
    expect(sec.wsRead).toBe('WORKSPACE_CONTENT_OK');
    expect(sec.hostSecretBlocked).toBe(true);
    expect(['EPERM', 'EACCES']).toContain(sec.hostSecretCode);
    expect(sec.directTcpCode).not.toBe('CONNECTED');
    expect(sec.directFetchBlocked).toBe(true);
    expect(sec.parentGatewaySecret).toBeNull();
    expect(sec.parentTestSecret).toBeNull();

    // 2. Path traversal denied
    const trav = await service.executeCommand(extId, 'probe.traversal', ['../ext-src/package.json']);
    expect(trav.ok).toBe(true);
    expect((trav.result as any).ok).toBe(false);
    expect((trav.result as any).code).toBe('PATH_OUTSIDE_WORKSPACE');

    // 3. EgressGuard denied by default (network not approved)
    const egressDefault = await service.executeCommand(extId, 'probe.egress', [
      `http://egress-test.local:${serverPort}/ping`,
    ]);
    expect((egressDefault.result as any).ok).toBe(false);
    expect((egressDefault.result as any).code).toBe('NETWORK_NOT_APPROVED');

    // 4. Approve extension network + allowlist domain -> succeeds via main-process EgressGuard
    await service.setNetworkPermission(extId, true, ['egress-test.local']);
    const egressAllowed = await service.executeCommand(extId, 'probe.egress', [
      `http://egress-test.local:${serverPort}/ping`,
    ]);
    expect((egressAllowed.result as any).ok).toBe(true);
    expect((egressAllowed.result as any).body).toBe('EGRESS_GUARD_OK');

    // 5. Global network deny rule overrides allowlist immediately (Requirement 5)
    const polRes = await service.setGlobalNetworkPolicy({
      allowRules: ['egress-test.local'],
      denyRules: ['egress-test.local', '127.0.0.1'], // raw IP must be rejected by validator
    });
    expect(polRes.denyRules).toContain('egress-test.local');
    expect(polRes.rejected).toContain('127.0.0.1');

    const egressDeniedByGlobal = await service.executeCommand(extId, 'probe.egress', [
      `http://egress-test.local:${serverPort}/ping`,
    ]);
    expect((egressDeniedByGlobal.result as any).ok).toBe(false);
    expect((egressDeniedByGlobal.result as any).code).toBe('DOMAIN_DENIED');

    // Clear global deny, then test per-extension revocation
    await service.setGlobalNetworkPolicy({ allowRules: [], denyRules: [] });
    await service.setNetworkPermission(extId, false, []);
    const egressRevoked = await service.executeCommand(extId, 'probe.egress', [
      `http://egress-test.local:${serverPort}/ping`,
    ]);
    expect((egressRevoked.result as any).ok).toBe(false);
    expect((egressRevoked.result as any).code).toBe('NETWORK_NOT_APPROVED');

    // 6. Deactivate + uninstall -> verify AppContainer ACLs are revoked from workspace dir
    await service.uninstall(extId);
    const icaclsOut = execFileSync('icacls', [wsDir], { encoding: 'utf8' });
    expect(icaclsOut).not.toMatch(/S-1-15-2-/);
  }, 30000);

  it('junction escape is denied via real extension API', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'p8b-outside-'));
    const secretPath = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretPath, 'OUTSIDE_SECRET', 'utf8');
    const junction = path.join(wsDir, 'junction');
    let junctionCreated = false;
    try {
      execFileSync('cmd', ['/c', 'mklink', '/J', junction, outside], { stdio: 'ignore' });
      junctionCreated = true;
    } catch (e: any) {
      console.log('NOT VERIFIED: junction creation failed:', e?.message || String(e));
    }
    if (!junctionCreated) {
      fs.rmSync(outside, { recursive: true, force: true });
      return;
    }
    const installed = await service.installFromFolder(extSourceDir);
    expect(installed.installed).toBeTruthy();
    const extId = installed.installed!.id;
    const act = await service.activateExtension(extId, wsDir);
    expect(act.ok).toBe(true);
    const res = await service.executeCommand(extId, 'probe.traversal', ['junction/secret.txt']);
    expect(res.ok).toBe(true);
    expect((res.result as any).ok).toBe(false);
    await service.uninstall(extId);
    try { fs.rmSync(junction, { recursive: true, force: true }); } catch {}
    fs.rmSync(outside, { recursive: true, force: true });
  }, 30000);

  it('fails closed when Windows AppContainer launcher is missing (never falls back to unsandboxed Node)', async () => {
    const brokenService = new ExtensionService({
      extensionsDir: path.join(tmpRoot, 'broken-exts'),
      stateFilePath: path.join(tmpRoot, 'broken-state.json'),
      dockerChecker: new WindowsAppContainerIsolationChecker(path.join(tmpRoot, 'does-not-exist.exe')),
    });
    const status = await brokenService.getHostStatus();
    expect(status.available).toBe(false);
    expect(status.backend).toBe('windows_appcontainer');

    const inst = await brokenService.installFromFolder(extSourceDir);
    expect(inst.installed).toBeTruthy();
    const act = await brokenService.activateExtension(inst.installed!.id, wsDir);
    expect(act.ok).toBe(false);
    expect(act.code).toBe('ISOLATION_UNAVAILABLE');
  });
});
