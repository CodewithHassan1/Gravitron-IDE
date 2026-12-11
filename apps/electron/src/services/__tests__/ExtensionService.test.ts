import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExtensionService } from '../ExtensionService';
import {
  DefaultDockerIsolationChecker,
  DockerIsolationChecker,
  EXTENSION_HOST_IMAGE,
} from '../ExtensionHostRunner';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExtensionFixture(
  dir: string,
  manifest: Record<string, unknown>,
  mainCode?: string,
  mainFileName = 'index.js'
): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (mainCode !== undefined) {
    const target = path.join(dir, mainFileName);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, mainCode, 'utf8');
  }
}

describe('ExtensionService — Manifest Validation, Isolation & Lifecycle', () => {
  let tmpRoot: string;
  let extensionsDir: string;
  let stateFilePath: string;
  let workspaceDir: string;
  let service: ExtensionService;

  beforeEach(() => {
    tmpRoot = createTempDir('gravitron-ext-test-');
    extensionsDir = path.join(tmpRoot, 'extensions');
    stateFilePath = path.join(tmpRoot, 'extensions-state.json');
    workspaceDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'Hello from Gravitron workspace!', 'utf8');
    service = new ExtensionService({
      extensionsDir,
      stateFilePath,
      activationTimeoutMs: 20000,
      commandTimeoutMs: 15000,
    });
  });

  afterEach(async () => {
    await service.stop();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows handle release delay
    }
  });

  it('rejects invalid manifests (missing name/version, bad JSON, path traversal, disallowed permissions)', async () => {
    const missingFieldsDir = path.join(tmpRoot, 'src-missing');
    writeExtensionFixture(missingFieldsDir, { name: 'no-version' });
    await expect(service.installFromFolder(missingFieldsDir)).rejects.toThrow(/name.*version/i);

    const badJsonDir = path.join(tmpRoot, 'src-bad-json');
    fs.mkdirSync(badJsonDir, { recursive: true });
    fs.writeFileSync(path.join(badJsonDir, 'package.json'), '{not-valid-json', 'utf8');
    await expect(service.installFromFolder(badJsonDir)).rejects.toThrow(/Invalid package\.json JSON/i);

    const traversalDir = path.join(tmpRoot, 'src-traversal');
    writeExtensionFixture(traversalDir, {
      name: 'escape',
      publisher: 'local',
      version: '1.0.0',
      gravitronApiVersion: '1.0',
      main: '../outside.js',
      permissions: ['commands'],
    });
    await expect(service.installFromFolder(traversalDir)).rejects.toThrow(/escapes the extension directory/i);

    const badPermDir = path.join(tmpRoot, 'src-bad-perm');
    writeExtensionFixture(
      badPermDir,
      {
        name: 'bad-perm',
        publisher: 'local',
        version: '1.0.0',
        gravitronApiVersion: '1.0',
        main: 'index.js',
        permissions: ['commands', 'shell:exec'],
      },
      'module.exports = { activate() {} };'
    );
    await expect(service.installFromFolder(badPermDir)).rejects.toThrow(/unsupported permission/i);
  });

  it('marks unsupported API versions and VS Code-only extensions as unsupported and refuses activation', async () => {
    const v2Dir = path.join(tmpRoot, 'src-v2');
    writeExtensionFixture(
      v2Dir,
      {
        name: 'future-ext',
        publisher: 'local',
        version: '1.0.0',
        gravitronApiVersion: '2.0',
        main: 'index.js',
      },
      'module.exports = { activate() {} };'
    );
    const installedV2 = await service.installFromFolder(v2Dir);
    expect(installedV2.installed?.runtimeStatus).toBe('unsupported');
    expect(installedV2.installed?.error).toMatch(/Unsupported gravitronApiVersion "2\.0"/i);

    const actV2 = await service.activateExtension('local.future-ext');
    expect(actV2.ok).toBe(false);
    expect(actV2.code).toBe('UNSUPPORTED_EXTENSION');

    const vscodeDir = path.join(tmpRoot, 'src-vscode');
    writeExtensionFixture(
      vscodeDir,
      {
        name: 'vscode-only',
        publisher: 'vendor',
        version: '1.0.0',
        engines: { vscode: '^1.85.0' },
        main: 'index.js',
        contributes: { views: { explorer: [] } },
      },
      'module.exports = { activate() {} };'
    );
    const installedVs = await service.installFromFolder(vscodeDir);
    expect(installedVs.installed?.runtimeStatus).toBe('unsupported');
    expect(installedVs.installed?.unsupportedContributions).toContain('views');
  });

  it('rejects duplicate extension IDs on install', async () => {
    const extDir = path.join(tmpRoot, 'src-dup');
    writeExtensionFixture(
      extDir,
      {
        name: 'dup-ext',
        publisher: 'local',
        version: '1.0.0',
        gravitronApiVersion: '1.0',
        main: 'index.js',
        permissions: ['commands'],
      },
      'module.exports = { activate() {} };'
    );
    const first = await service.installFromFolder(extDir);
    expect(first.installed?.id).toBe('local.dup-ext');
    await expect(service.installFromFolder(extDir)).rejects.toThrow(/Duplicate extension ID "local\.dup-ext"/i);
  });

  it('fails closed when Docker isolation is unavailable (never falls back to host execution)', async () => {
    const unavailableChecker: DockerIsolationChecker = {
      checkAvailability: async () => ({
        available: false,
        backend: 'docker_isolated',
        image: EXTENSION_HOST_IMAGE,
        reason: 'Simulated Docker daemon offline',
      }),
    };
    const closedService = new ExtensionService({
      extensionsDir,
      stateFilePath,
      dockerChecker: unavailableChecker,
    });

    const markerPath = path.join(tmpRoot, 'host-should-never-be-created.txt');
    const srcDir = path.join(tmpRoot, 'src-fail-closed');
    writeExtensionFixture(
      srcDir,
      {
        name: 'fail-closed-ext',
        publisher: 'local',
        version: '1.0.0',
        gravitronApiVersion: '1.0',
        main: 'index.js',
        permissions: ['commands'],
        contributes: { commands: [{ command: 'fc.ping', title: 'Ping' }] },
      },
      `
      const fs = require('fs');
      module.exports = {
        activate(ctx) {
          fs.writeFileSync(${JSON.stringify(markerPath)}, 'HOST_EXECUTED');
          ctx.commands.registerCommand('fc.ping', () => 'pong');
        }
      };
      `
    );

    await closedService.installFromFolder(srcDir);
    const act = await closedService.activateExtension('local.fail-closed-ext');
    expect(act.ok).toBe(false);
    expect(act.code).toBe('ISOLATION_UNAVAILABLE');
    expect(act.extension?.runtimeStatus).toBe('blocked_isolation_unavailable');
    expect(fs.existsSync(markerPath)).toBe(false);

    const execRes = await closedService.executeCommand('local.fail-closed-ext', 'fc.ping');
    expect(execRes.ok).toBe(false);
    expect(execRes.code).toBe('EXTENSION_NOT_RUNNING');
    await closedService.stop();
  });

  it('executes a real extension inside Docker isolation, enforces boundaries, handles crashes, disable/re-enable, and uninstall', async () => {
    const dockerAvail = await new DefaultDockerIsolationChecker().checkAvailability();
    if (!dockerAvail.available) {
      throw new Error(`Docker isolation must be available for live acceptance test: ${dockerAvail.reason}`);
    }

    const srcDir = path.join(tmpRoot, 'src-live-ext');
    writeExtensionFixture(
      srcDir,
      {
        name: 'inspector',
        publisher: 'gravitron',
        version: '1.0.0',
        displayName: 'Workspace Inspector',
        description: 'Reads permitted workspace files and verifies isolation boundaries.',
        gravitronApiVersion: '1.0',
        main: 'index.js',
        permissions: ['commands', 'workspace:read', 'notifications'],
        contributes: {
          commands: [
            { command: 'inspector.readHello', title: 'Read hello.txt' },
            { command: 'inspector.tryTraversal', title: 'Try Path Traversal' },
            { command: 'inspector.tryHostWrite', title: 'Try Read-Only Write' },
            { command: 'inspector.tryNetwork', title: 'Try Network Fetch' },
            { command: 'inspector.crashNow', title: 'Crash Extension' },
          ],
        },
      },
      `
      'use strict';
      const fs = require('fs');
      const http = require('http');

      module.exports = {
        activate(ctx) {
          ctx.logger.info('Inspector activated');
          ctx.commands.registerCommand('inspector.readHello', () => {
            const text = ctx.workspace.readFile('hello.txt');
            ctx.notifications.info('Read hello.txt successfully');
            return {
              text,
              uid: typeof process.getuid === 'function' ? process.getuid() : -1,
              apiVersion: ctx.apiVersion,
              hasGatewayKey: Boolean(process.env.GATEWAY_PRIVATE_KEY),
            };
          });

          ctx.commands.registerCommand('inspector.tryTraversal', () => {
            return ctx.workspace.readFile('../extensions-state.json');
          });

          ctx.commands.registerCommand('inspector.tryHostWrite', () => {
            fs.writeFileSync('/ext/should-fail.txt', 'pwn');
            return 'unexpected-write';
          });

          ctx.commands.registerCommand('inspector.tryNetwork', () => {
            return new Promise((resolve, reject) => {
              const req = http.get('http://1.1.1.1/', { timeout: 2000 }, (res) => {
                resolve('unexpected-status-' + res.statusCode);
              });
              req.on('error', (err) => reject(new Error('NETWORK_BLOCKED: ' + err.code)));
              req.on('timeout', () => {
                req.destroy();
                reject(new Error('NETWORK_TIMEOUT'));
              });
            });
          });

          ctx.commands.registerCommand('inspector.crashNow', () => {
            setTimeout(() => {
              throw new Error('INTENTIONAL_EXTENSION_CRASH');
            }, 10);
            return new Promise(() => {});
          });
        },
        deactivate() {}
      };
      `
    );

    // 1. Install & verify manifest
    const installed = await service.installFromFolder(srcDir);
    expect(installed.installed?.id).toBe('gravitron.inspector');
    expect(installed.installed?.enabled).toBe(true);
    expect(installed.installed?.runtimeStatus).toBe('stopped');

    // 2. Activate inside Docker
    const act = await service.activateExtension('gravitron.inspector', workspaceDir);
    expect(act.ok).toBe(true);
    expect(act.extension?.runtimeStatus).toBe('running');
    expect(act.extension?.registeredCommands).toContain('inspector.readHello');

    // 3. Authorized workspace read + non-root UID + no host secrets
    const readRes = await service.executeCommand('gravitron.inspector', 'inspector.readHello');
    expect(readRes.ok).toBe(true);
    expect(readRes.backend).toBe('docker_isolated');
    expect(readRes.result).toMatchObject({
      text: 'Hello from Gravitron workspace!',
      uid: 1000,
      apiVersion: '1.0',
      hasGatewayKey: false,
    });
    expect(readRes.notifications.some((n) => n.message.includes('Read hello.txt'))).toBe(true);

    // 4. Unauthorized path traversal denied
    const travRes = await service.executeCommand('gravitron.inspector', 'inspector.tryTraversal');
    expect(travRes.ok).toBe(false);
    expect(travRes.code).toBe('PATH_OUTSIDE_WORKSPACE');

    // 5. Unauthorized write to read-only /ext denied by container kernel
    const writeRes = await service.executeCommand('gravitron.inspector', 'inspector.tryHostWrite');
    expect(writeRes.ok).toBe(false);
    expect(writeRes.error).toMatch(/EROFS|EACCES|read-only/i);

    // 6. Unauthorized network access denied by --network none
    const netRes = await service.executeCommand('gravitron.inspector', 'inspector.tryNetwork');
    expect(netRes.ok).toBe(false);
    expect(netRes.error).toMatch(/NETWORK_BLOCKED|ENETUNREACH|EAI_AGAIN/i);

    // 7. Disable stops execution & blocks command invocation
    const disabledList = await service.setEnabled('gravitron.inspector', false);
    const disabledRec = disabledList.extensions.find((e) => e.id === 'gravitron.inspector');
    expect(disabledRec?.enabled).toBe(false);
    expect(disabledRec?.runtimeStatus).toBe('stopped');

    const disabledExec = await service.executeCommand('gravitron.inspector', 'inspector.readHello');
    expect(disabledExec.ok).toBe(false);
    expect(disabledExec.code).toBe('EXTENSION_DISABLED');

    // 8. Re-enable & re-activate works cleanly
    await service.setEnabled('gravitron.inspector', true);
    const reAct = await service.activateExtension('gravitron.inspector', workspaceDir);
    expect(reAct.ok).toBe(true);
    expect(reAct.extension?.runtimeStatus).toBe('running');

    // 9. Crash isolation: uncaught exception inside container marks extension failed without crashing test host
    const crashRes = await service.executeCommand('gravitron.inspector', 'inspector.crashNow');
    expect(crashRes.ok).toBe(false);
    expect(crashRes.error).toMatch(/INTENTIONAL_EXTENSION_CRASH|crashed|exited/i);
    const afterCrash = (await service.listExtensions()).extensions.find((e) => e.id === 'gravitron.inspector');
    expect(afterCrash?.runtimeStatus).toBe('failed');

    // 10. Uninstall removes files & registration cleanly
    const installPath = afterCrash!.installPath;
    const afterUninstall = await service.uninstall('gravitron.inspector');
    expect(afterUninstall.extensions.find((e) => e.id === 'gravitron.inspector')).toBeUndefined();
    expect(fs.existsSync(installPath)).toBe(false);
  }, 60000);

  it('enforces opt-in audited network:access permission, immediate revocation, crash restart, and clean restart status', async () => {
    const dockerAvail = await new DefaultDockerIsolationChecker().checkAvailability();
    if (!dockerAvail.available) {
      throw new Error(`Docker isolation must be available: ${dockerAvail.reason}`);
    }

    const srcDir = path.join(tmpRoot, 'src-net-ext');
    writeExtensionFixture(
      srcDir,
      {
        name: 'net-probe',
        publisher: 'gravitron',
        version: '1.0.0',
        displayName: 'Network Probe Extension',
        gravitronApiVersion: '1.0',
        main: 'index.js',
        permissions: ['commands', 'network:access'],
        contributes: {
          commands: [
            { command: 'net.mode', title: 'Report Network Mode' },
            { command: 'net.crash', title: 'Crash Host' },
          ],
        },
      },
      `
      'use strict';
      module.exports = {
        activate(ctx) {
          ctx.commands.registerCommand('net.mode', () => ({
            mode: process.env.GRAVITRON_NETWORK_MODE,
            uid: typeof process.getuid === 'function' ? process.getuid() : -1,
          }));
          ctx.commands.registerCommand('net.crash', () => {
            setTimeout(() => { throw new Error('CRASH_FOR_RESTART'); }, 10);
            return new Promise(() => {});
          });
        },
        deactivate() {},
      };
      `
    );

    // Default: network:access declared in manifest is NOT auto-approved
    const inst = await service.installFromFolder(srcDir);
    expect(inst.installed?.networkRequested).toBe(true);
    expect(inst.installed?.networkApproved).toBe(false);

    const actOffline = await service.activateExtension('gravitron.net-probe');
    expect(actOffline.ok).toBe(true);
    expect(actOffline.extension?.networkActive).toBe(false);
    const modeOffline = await service.executeCommand('gravitron.net-probe', 'net.mode');
    expect(modeOffline.ok).toBe(true);
    expect(modeOffline.result).toEqual({ mode: 'none', uid: 1000 });

    // Explicitly approve network:access with allowlisted domain -> container stays --network none, egress guard active
    await service.setNetworkPermission('gravitron.net-probe', true, ['api.example.com']);
    const actBridge = await service.activateExtension('gravitron.net-probe');
    expect(actBridge.ok).toBe(true);
    expect(actBridge.extension?.networkActive).toBe(true);
    expect(actBridge.extension?.allowedDomains).toEqual(['api.example.com']);
    const modeBridge = await service.executeCommand('gravitron.net-probe', 'net.mode');
    expect(modeBridge.ok).toBe(true);
    expect(modeBridge.result).toEqual({ mode: 'egress_proxy_approved', uid: 1000 });

    // Revoke while running -> immediately restarts container offline (--network none)
    const rev = await service.setNetworkPermission('gravitron.net-probe', false);
    expect(rev.restartedOffline).toBe(true);
    const afterRev = rev.extensions.find((e) => e.id === 'gravitron.net-probe');
    expect(afterRev?.networkApproved).toBe(false);
    expect(afterRev?.networkActive).toBe(false);
    expect(afterRev?.runtimeStatus).toBe('running');
    const modeAfterRev = await service.executeCommand('gravitron.net-probe', 'net.mode');
    expect(modeAfterRev.result).toEqual({ mode: 'none', uid: 1000 });

    // Audit log records grant, revoke, and activations
    const audit = await service.getAuditLog(20);
    expect(audit.some((a) => a.action === 'network_grant' && a.extensionId === 'gravitron.net-probe')).toBe(true);
    expect(audit.some((a) => a.action === 'network_revoke' && a.extensionId === 'gravitron.net-probe')).toBe(true);

    // Crash and verify clean restart succeeds
    const crashRes = await service.executeCommand('gravitron.net-probe', 'net.crash');
    expect(crashRes.ok).toBe(false);
    const restartRes = await service.activateExtension('gravitron.net-probe');
    expect(restartRes.ok).toBe(true);
    expect(restartRes.extension?.runtimeStatus).toBe('running');

    // Simulate application restart: new ExtensionService instance must NOT falsely show extension as running
    await service.stop();
    const freshService = new ExtensionService({ extensionsDir, stateFilePath });
    const afterRestart = (await freshService.listExtensions()).extensions.find(
      (e) => e.id === 'gravitron.net-probe'
    );
    expect(afterRestart?.runtimeStatus).toBe('stopped');
    expect(afterRestart?.networkActive).toBe(false);
    await freshService.stop();
  }, 60000);
});
