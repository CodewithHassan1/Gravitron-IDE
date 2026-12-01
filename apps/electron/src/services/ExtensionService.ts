import { app, dialog } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Channels } from '@ag/protocol';
import type { IService, IIpcService, IpcHandlerRegistration } from './IService';
import { ServiceId, ServiceIds } from './ServiceIds';

export interface ExtensionCommandContribution {
  command: string;
  title: string;
  category?: string;
}

export interface InstalledExtensionRecord {
  id: string;
  name: string;
  displayName: string;
  publisher: string;
  version: string;
  description: string;
  categories: string[];
  permissions: string[];
  installPath: string;
  enabled: boolean;
  installedAt: number;
  commands: ExtensionCommandContribution[];
  error?: string;
}

interface ExtensionStateFile {
  disabledIds: string[];
}

export class ExtensionService implements IService, IIpcService {
  public readonly id = ServiceIds.Extensions;
  public readonly dependencies: readonly ServiceId[] = [];

  private extensionsDir: string;
  private stateFilePath: string;

  constructor() {
    this.extensionsDir = path.join(os.homedir(), '.gravitron', 'extensions');
    const userData = app?.getPath ? app.getPath('userData') : os.tmpdir();
    this.stateFilePath = path.join(userData, 'extensions-state.json');
  }

  public async initialize(): Promise<void> {}
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}
  public dispose(): void {}

  private loadState(): ExtensionStateFile {
    try {
      if (fs.existsSync(this.stateFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
        return { disabledIds: Array.isArray(parsed?.disabledIds) ? parsed.disabledIds : [] };
      }
    } catch {
      // ignore corrupt state
    }
    return { disabledIds: [] };
  }

  private saveState(state: ExtensionStateFile): void {
    const dir = path.dirname(this.stateFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.stateFilePath, JSON.stringify(state, null, 2), 'utf8');
  }

  private parseManifest(extDir: string, disabledIds: Set<string>): InstalledExtensionRecord | null {
    const pkgPath = path.join(extDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const name = String(pkg.name || '').trim();
      const version = String(pkg.version || '').trim();
      if (!name || !version) {
        return {
          id: path.basename(extDir),
          name: path.basename(extDir),
          displayName: path.basename(extDir),
          publisher: 'unknown',
          version: '0.0.0',
          description: 'Invalid extension manifest (missing name or version).',
          categories: [],
          permissions: [],
          installPath: extDir,
          enabled: false,
          installedAt: 0,
          commands: [],
          error: 'Invalid package.json: missing name or version',
        };
      }

      const publisher = String(pkg.publisher || 'local').trim();
      const id = `${publisher}.${name}`;
      const commands: ExtensionCommandContribution[] = Array.isArray(pkg.contributes?.commands)
        ? pkg.contributes.commands
            .filter((c: any) => c && typeof c.command === 'string' && typeof c.title === 'string')
            .map((c: any) => ({
              command: c.command,
              title: c.title,
              category: typeof c.category === 'string' ? c.category : displayNameFallback(pkg.displayName, name),
            }))
        : [];

      const permissions: string[] = [];
      if (pkg.main) permissions.push('extension-host-activation');
      if (commands.length > 0) permissions.push('command-palette');
      if (Array.isArray(pkg.contributes?.themes) && pkg.contributes.themes.length > 0) permissions.push('themes');
      if (Array.isArray(pkg.contributes?.languages) && pkg.contributes.languages.length > 0) permissions.push('languages');
      if (Array.isArray(pkg.permissions)) {
        for (const p of pkg.permissions) {
          if (typeof p === 'string' && !permissions.includes(p)) permissions.push(p);
        }
      }

      const stat = fs.statSync(pkgPath);
      return {
        id,
        name,
        displayName: String(pkg.displayName || name),
        publisher,
        version,
        description: String(pkg.description || 'Local Gravitron extension package.'),
        categories: Array.isArray(pkg.categories) ? pkg.categories.map(String) : ['Other'],
        permissions,
        installPath: extDir,
        enabled: !disabledIds.has(id),
        installedAt: stat.mtimeMs,
        commands,
      };
    } catch (err: any) {
      return {
        id: path.basename(extDir),
        name: path.basename(extDir),
        displayName: path.basename(extDir),
        publisher: 'unknown',
        version: '0.0.0',
        description: 'Failed to parse extension manifest.',
        categories: [],
        permissions: [],
        installPath: extDir,
        enabled: false,
        installedAt: 0,
        commands: [],
        error: err?.message || 'Manifest parse error',
      };
    }
  }

  public async listExtensions(): Promise<{ extensions: InstalledExtensionRecord[]; extensionsDir: string }> {
    const state = this.loadState();
    const disabled = new Set(state.disabledIds);
    const extensions: InstalledExtensionRecord[] = [];

    if (fs.existsSync(this.extensionsDir)) {
      for (const entry of fs.readdirSync(this.extensionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const parsed = this.parseManifest(path.join(this.extensionsDir, entry.name), disabled);
        if (parsed) extensions.push(parsed);
      }
    }

    extensions.sort((a, b) => a.displayName.localeCompare(b.displayName));
    return { extensions, extensionsDir: this.extensionsDir };
  }

  public async installFromFolder(folderPath?: string): Promise<{ installed?: InstalledExtensionRecord; cancelled?: boolean }> {
    let targetDir = folderPath;
    if (!targetDir) {
      const picked = await dialog.showOpenDialog({
        title: 'Select Extension Folder (containing package.json)',
        properties: ['openDirectory'],
      });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { cancelled: true };
      }
      targetDir = picked.filePaths[0];
    }

    const resolvedSrc = path.resolve(targetDir);
    const pkgPath = path.join(resolvedSrc, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      throw new Error('Selected folder does not contain a package.json extension manifest.');
    }

    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const name = String(pkg.name || '').trim();
    const version = String(pkg.version || '').trim();
    const publisher = String(pkg.publisher || 'local').trim();
    if (!name || !version) {
      throw new Error('Extension package.json must specify both "name" and "version".');
    }

    const safeSlug = `${publisher}.${name}-${version}`.replace(/[^a-zA-Z0-9._-]/g, '_');
    const resolvedRoot = path.resolve(this.extensionsDir);
    const destDir = path.resolve(resolvedRoot, safeSlug);
    if (!destDir.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Unsafe extension destination path rejected.');
    }

    if (!fs.existsSync(resolvedRoot)) fs.mkdirSync(resolvedRoot, { recursive: true });
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.cpSync(resolvedSrc, destDir, { recursive: true });

    const state = this.loadState();
    const id = `${publisher}.${name}`;
    state.disabledIds = state.disabledIds.filter((x) => x !== id);
    this.saveState(state);

    const installed = this.parseManifest(destDir, new Set(state.disabledIds));
    if (!installed) throw new Error('Failed to verify installed extension manifest.');
    return { installed };
  }

  public async setEnabled(id: string, enabled: boolean): Promise<{ extensions: InstalledExtensionRecord[] }> {
    const state = this.loadState();
    const set = new Set(state.disabledIds);
    if (enabled) set.delete(id);
    else set.add(id);
    state.disabledIds = Array.from(set);
    this.saveState(state);
    return { extensions: (await this.listExtensions()).extensions };
  }

  public async uninstall(id: string): Promise<{ extensions: InstalledExtensionRecord[] }> {
    const list = await this.listExtensions();
    const target = list.extensions.find((e) => e.id === id);
    if (!target) {
      throw new Error(`Extension '${id}' is not installed.`);
    }
    const resolvedRoot = path.resolve(this.extensionsDir);
    const resolvedTarget = path.resolve(target.installPath);
    if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Refusing to remove extension outside managed extensions directory.');
    }
    fs.rmSync(resolvedTarget, { recursive: true, force: true });

    const state = this.loadState();
    state.disabledIds = state.disabledIds.filter((x) => x !== id);
    this.saveState(state);
    return { extensions: (await this.listExtensions()).extensions };
  }

  public registerHandlers(): IpcHandlerRegistration[] {
    return [
      {
        channel: Channels.Extensions.ListRequest,
        handler: async () => await this.listExtensions(),
      },
      {
        channel: Channels.Extensions.InstallFolderRequest,
        handler: async (p?: { folderPath?: string }) => await this.installFromFolder(p?.folderPath),
      },
      {
        channel: Channels.Extensions.SetEnabledRequest,
        handler: async (p: { id: string; enabled: boolean }) => await this.setEnabled(p.id, p.enabled),
      },
      {
        channel: Channels.Extensions.UninstallRequest,
        handler: async (p: { id: string }) => await this.uninstall(p.id),
      },
    ];
  }
}

function displayNameFallback(displayName: unknown, name: string): string {
  return typeof displayName === 'string' && displayName.trim() ? displayName.trim() : name;
}
