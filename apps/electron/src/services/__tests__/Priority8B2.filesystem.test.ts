import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { resolveSafeWorkspacePath } from '../security/AgentCheckpointService';

const IS_WIN = process.platform === 'win32';

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tryFileSymlink(target: string, link: string): { ok: boolean; error?: string } {
  try {
    fs.symlinkSync(target, link, 'file');
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function tryDirSymlink(target: string, link: string): { ok: boolean; error?: string } {
  try {
    fs.symlinkSync(target, link, 'dir');
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function tryJunction(target: string, link: string): { ok: boolean; error?: string } {
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'ignore' });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

// Capability probes at module load
const capProbeRoot = mkTmp('cap-');
const capTarget = path.join(capProbeRoot, 't.txt');
fs.writeFileSync(capTarget, 'x');
const capLink = path.join(capProbeRoot, 'l.txt');
const fileSymCap = tryFileSymlink(capTarget, capLink);
const dirSymCap = tryDirSymlink(capProbeRoot, path.join(capProbeRoot, 'dlink'));
const junctionCapProbeRoot = mkTmp('capj-');
const junctionCap = tryJunction(junctionCapProbeRoot, path.join(capProbeRoot, 'jlink'));
try { fs.rmSync(capProbeRoot, { recursive: true, force: true }); } catch {}
try { fs.rmSync(junctionCapProbeRoot, { recursive: true, force: true }); } catch {}

const describeWin = IS_WIN ? describe : describe.skip;

describeWin('Windows filesystem containment (real reparse points)', () => {
  it('permits normal file inside workspace', () => {
    const root = mkTmp('ws-');
    try {
      const f = path.join(root, 'a.txt');
      fs.writeFileSync(f, 'ok');
      expect(() => resolveSafeWorkspacePath(root, 'a.txt')).not.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('denies relative traversal', () => {
    const root = mkTmp('ws-');
    try {
      expect(() => resolveSafeWorkspacePath(root, '../x.txt')).toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('file symlink capability', () => {
    console.log('FILE_SYMLINK_CAPABILITY:', fileSymCap.ok ? 'AVAILABLE' : `NOT VERIFIED (${fileSymCap.error})`);
    if (!fileSymCap.ok) {
      console.log('NOT VERIFIED: file symlink creation unavailable');
    }
  });

  it('denies file symlink escape (if supported)', () => {
    if (!fileSymCap.ok) {
      console.log('NOT VERIFIED: file symlink creation unsupported:', fileSymCap.error);
      return;
    }
    const root = mkTmp('ws-');
    const outside = mkTmp('out-');
    try {
      const target = path.join(outside, 'secret.txt');
      fs.writeFileSync(target, 'secret');
      const link = path.join(root, 'link.txt');
      fs.symlinkSync(target, link, 'file');
      expect(() => resolveSafeWorkspacePath(root, 'link.txt')).toThrow(/escape/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('dir symlink capability', () => {
    console.log('DIR_SYMLINK_CAPABILITY:', dirSymCap.ok ? 'AVAILABLE' : `NOT VERIFIED (${dirSymCap.error})`);
    if (!dirSymCap.ok) {
      console.log('NOT VERIFIED: dir symlink creation unsupported');
    }
  });

  it('denies directory symlink escape (if supported)', () => {
    if (!dirSymCap.ok) {
      console.log('NOT VERIFIED: dir symlink creation unsupported:', dirSymCap.error);
      return;
    }
    const root = mkTmp('ws-');
    const outside = mkTmp('out-');
    try {
      const link = path.join(root, 'dirlink');
      fs.symlinkSync(outside, link, 'dir');
      expect(() => resolveSafeWorkspacePath(root, 'dirlink/secret.txt')).toThrow(/escape/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('junction capability', () => {
    console.log('JUNCTION_CAPABILITY:', junctionCap.ok ? 'AVAILABLE' : `NOT VERIFIED (${junctionCap.error})`);
    if (!junctionCap.ok) {
      console.log('NOT VERIFIED: junction creation unsupported');
    }
  });

  it('denies directory junction escape', () => {
    if (!junctionCap.ok) {
      console.log('NOT VERIFIED: junction creation unsupported:', junctionCap.error);
      return;
    }
    const root = mkTmp('ws-');
    const outside = mkTmp('out-');
    try {
      const link = path.join(root, 'junction');
      execFileSync('cmd', ['/c', 'mklink', '/J', link, outside], { stdio: 'ignore' });
      expect(() => resolveSafeWorkspacePath(root, 'junction/secret.txt')).toThrow(/escape/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});