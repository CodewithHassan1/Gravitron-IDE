import { app } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Channels } from '@ag/protocol';
import type { IService, IIpcService, IpcHandlerRegistration } from './IService';
import { ServiceId, ServiceIds } from './ServiceIds';
import type { ExecutionPolicyService } from './security/ExecutionPolicyService';

export type SkillProvenance = 'builtin' | 'user' | 'workspace';

export interface DiscoveredSkillRecord {
  id: string;
  name: string;
  description: string;
  provenance: SkillProvenance;
  filePath: string;
  directory: string;
  enabled: boolean;
  valid: boolean;
  trusted: boolean;
  duplicateOf?: string;
  error?: string;
  bodyPreview?: string;
}

interface SkillsStateFile {
  disabledIds: string[];
}

export interface SkillsServiceOptions {
  userSkillsDir?: string;
  stateFilePath?: string;
  executionPolicyService?: ExecutionPolicyService;
}

const MAX_SKILL_FILE_BYTES = 128 * 1024;

/**
 * Parses YAML-like frontmatter (`---\nkey: value\n---`) safely without executing any code.
 */
export function parseSkillFrontmatter(content: string): {
  name?: string;
  description?: string;
  body: string;
  error?: string;
} {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { body: normalized, error: 'Missing YAML frontmatter delimiter (---).' };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { body: normalized, error: 'Unterminated YAML frontmatter (missing closing ---).' };
  }
  const frontmatter = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).trim();

  const fields: Record<string, string> = {};
  for (const rawLine of frontmatter.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      return { body, error: `Malformed YAML frontmatter line: "${line.slice(0, 60)}"` };
    }
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    let val = line.slice(colonIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }

  if (!fields.name) {
    return { body, error: 'Skill frontmatter is missing required "name" field.' };
  }
  if (!fields.description) {
    return { name: fields.name, body, error: 'Skill frontmatter is missing required "description" field.' };
  }
  return { name: fields.name, description: fields.description, body };
}

export class SkillsService implements IService, IIpcService {
  public readonly id = ServiceIds.Skills;
  public readonly dependencies: readonly ServiceId[] = [];

  private userSkillsDir: string;
  private stateFilePath: string;
  private executionPolicyService?: ExecutionPolicyService;

  constructor(options: SkillsServiceOptions = {}) {
    this.userSkillsDir = options.userSkillsDir ?? path.join(os.homedir(), '.agents', 'skills');
    if (options.stateFilePath) {
      this.stateFilePath = options.stateFilePath;
    } else {
      let userData = os.tmpdir();
      try {
        if (app?.getPath) userData = app.getPath('userData');
      } catch {
        userData = os.tmpdir();
      }
      this.stateFilePath = path.join(userData, 'skills-state.json');
    }
    this.executionPolicyService = options.executionPolicyService;
  }

  public async initialize(): Promise<void> {}
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}
  public dispose(): void {}

  private loadState(): SkillsStateFile {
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

  private saveState(state: SkillsStateFile): void {
    const dir = path.dirname(this.stateFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.stateFilePath, JSON.stringify(state, null, 2), 'utf8');
  }

  private isWorkspaceTrusted(workspacePath?: string): boolean {
    if (!workspacePath) return false;
    if (!this.executionPolicyService) return false;
    if (this.executionPolicyService.isPolicyStoreCorrupt()) return false;
    const pol = this.executionPolicyService.getWorkspacePolicy(workspacePath);
    return pol.trustState === 'trusted';
  }

  private scanDirectory(
    rootDir: string,
    provenance: SkillProvenance,
    trusted: boolean,
    disabledIds: Set<string>
  ): DiscoveredSkillRecord[] {
    const results: DiscoveredSkillRecord[] = [];
    if (!rootDir || !fs.existsSync(rootDir)) return results;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return results;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillDir = path.join(rootDir, entry.name);
      const skillFile = path.join(skillDir, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;

      const id = `${provenance}:${entry.name}`;
      try {
        const stat = fs.statSync(skillFile);
        if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) {
          results.push({
            id,
            name: entry.name,
            description: '',
            provenance,
            filePath: skillFile,
            directory: skillDir,
            enabled: false,
            valid: false,
            trusted,
            error: 'SKILL.md is not a regular file or exceeds 128 KB limit.',
          });
          continue;
        }
        const raw = fs.readFileSync(skillFile, 'utf8');
        const parsed = parseSkillFrontmatter(raw);
        if (parsed.error || !parsed.name || !parsed.description) {
          results.push({
            id,
            name: parsed.name || entry.name,
            description: parsed.description || '',
            provenance,
            filePath: skillFile,
            directory: skillDir,
            enabled: false,
            valid: false,
            trusted,
            error: parsed.error || 'Invalid skill metadata.',
          });
          continue;
        }

        results.push({
          id,
          name: parsed.name,
          description: parsed.description,
          provenance,
          filePath: skillFile,
          directory: skillDir,
          enabled: trusted && !disabledIds.has(id),
          valid: true,
          trusted,
          bodyPreview: parsed.body.slice(0, 400),
          error: trusted ? undefined : 'Workspace is untrusted or restricted; workspace skill cannot be activated.',
        });
      } catch (err: any) {
        results.push({
          id,
          name: entry.name,
          description: '',
          provenance,
          filePath: skillFile,
          directory: skillDir,
          enabled: false,
          valid: false,
          trusted,
          error: err?.message || 'Failed to read SKILL.md.',
        });
      }
    }

    return results;
  }

  public async listSkills(workspacePath?: string): Promise<{
    skills: DiscoveredSkillRecord[];
    userSkillsDir: string;
    workspaceSkillsDir: string | null;
  }> {
    const state = this.loadState();
    const disabled = new Set(state.disabledIds);

    const userSkills = this.scanDirectory(this.userSkillsDir, 'user', true, disabled);
    let workspaceSkillsDir: string | null = null;
    let workspaceSkills: DiscoveredSkillRecord[] = [];
    if (workspacePath && workspacePath.trim()) {
      workspaceSkillsDir = path.join(path.resolve(workspacePath), '.agents', 'skills');
      const wsTrusted = this.isWorkspaceTrusted(workspacePath);
      workspaceSkills = this.scanDirectory(workspaceSkillsDir, 'workspace', wsTrusted, disabled);
    }

    // Precedence: trusted workspace skills take precedence over user skills; flag duplicates clearly
    const all = [...workspaceSkills, ...userSkills];
    const seenByName = new Map<string, string>();
    for (const skill of all) {
      if (!skill.valid) continue;
      const key = skill.name.toLowerCase();
      const firstId = seenByName.get(key);
      if (firstId) {
        skill.duplicateOf = firstId;
        skill.enabled = false;
      } else if (skill.trusted) {
        seenByName.set(key, skill.id);
      }
    }

    return {
      skills: all,
      userSkillsDir: this.userSkillsDir,
      workspaceSkillsDir,
    };
  }

  public async setSkillEnabled(
    id: string,
    enabled: boolean,
    workspacePath?: string
  ): Promise<{ skills: DiscoveredSkillRecord[] }> {
    const state = this.loadState();
    const set = new Set(state.disabledIds);
    if (enabled) set.delete(id);
    else set.add(id);
    state.disabledIds = Array.from(set);
    this.saveState(state);
    return { skills: (await this.listSkills(workspacePath)).skills };
  }

  /**
   * Builds explicit, bounded agent context listing ONLY valid, trusted, enabled skills.
   */
  public async getActiveSkillsContext(workspacePath?: string): Promise<{
    activeCount: number;
    activeSkillNames: string[];
    contextBlock: string;
  }> {
    const { skills } = await this.listSkills(workspacePath);
    const active = skills.filter((s) => s.valid && s.trusted && s.enabled && !s.duplicateOf);
    if (active.length === 0) {
      return { activeCount: 0, activeSkillNames: [], contextBlock: '' };
    }
    const lines = [
      'Available Local Skills (read-only metadata; follow only when relevant):',
      ...active.map((s) => `- ${s.name} [${s.provenance}]: ${s.description}`),
    ];
    return {
      activeCount: active.length,
      activeSkillNames: active.map((s) => s.name),
      contextBlock: lines.join('\n'),
    };
  }

  public registerHandlers(): IpcHandlerRegistration[] {
    return [
      {
        channel: Channels.Skills.ListRequest,
        handler: async (p?: { workspacePath?: string }) => await this.listSkills(p?.workspacePath),
      },
      {
        channel: Channels.Skills.SetEnabledRequest,
        handler: async (p: { id: string; enabled: boolean; workspacePath?: string }) =>
          await this.setSkillEnabled(p.id, Boolean(p.enabled), p.workspacePath),
      },
      {
        channel: Channels.Skills.GetActiveContextRequest,
        handler: async (p?: { workspacePath?: string }) =>
          await this.getActiveSkillsContext(p?.workspacePath),
      },
    ];
  }
}
