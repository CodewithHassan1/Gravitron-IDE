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
  category?: string;
  version?: string;
  provenance: SkillProvenance;
  filePath: string;
  directory: string;
  enabled: boolean;
  valid: boolean;
  trusted: boolean;
  duplicateOf?: string;
  error?: string;
  bodyPreview?: string;
  instructions?: string;
}

interface SkillsStateFile {
  disabledIds: string[];
  enabledBuiltinIds?: string[];
}

interface BuiltinSkillDefinition {
  slug: string;
  name: string;
  category: string;
  version: string;
  description: string;
  instructions: string;
}

export const BUILTIN_SKILLS: BuiltinSkillDefinition[] = [
  {
    slug: 'code-review',
    name: 'Code Review',
    category: 'Quality',
    version: '1.0.0',
    description: 'Systematic review for correctness, edge cases, maintainability, and regressions.',
    instructions:
      'Review diffs for logic bugs, race conditions, error handling gaps, and unintended side effects. Cite exact file paths and line numbers.',
  },
  {
    slug: 'debugging-assistant',
    name: 'Debugging Assistant',
    category: 'Debugging',
    version: '1.0.0',
    description: 'Reproduce root causes methodically before proposing minimal, verified fixes.',
    instructions:
      'Isolate the failing symptom, inspect logs and stack traces, verify hypotheses with targeted checks, and confirm the fix resolves the issue without regressions.',
  },
  {
    slug: 'test-generation',
    name: 'Test Generation',
    category: 'Testing',
    version: '1.0.0',
    description: 'Write focused unit and integration tests covering happy paths and edge cases.',
    instructions:
      'Match the repository test runner and conventions. Test boundary conditions, failure modes, and regressions without mocking away the logic under test.',
  },
  {
    slug: 'documentation-writer',
    name: 'Documentation Writer',
    category: 'Documentation',
    version: '1.0.0',
    description: 'Produce concise, accurate READMEs, API guides, and inline documentation.',
    instructions:
      'Document actual verified behavior, parameters, examples, and constraints. Keep prose clear and free of speculative claims.',
  },
  {
    slug: 'refactoring-assistant',
    name: 'Refactoring Assistant',
    category: 'Refactoring',
    version: '1.0.0',
    description: 'Simplify complex code while preserving external behavior and public contracts.',
    instructions:
      'Make small, behavior-preserving improvements. Verify with existing typechecks and tests after each structural change.',
  },
  {
    slug: 'security-review',
    name: 'Security Review',
    category: 'Security',
    version: '1.0.0',
    description: 'Audit input validation, auth boundaries, path traversal, and secret hygiene.',
    instructions:
      'Check for injection vectors, path traversal, broken access control, unsafe deserialization, and accidental secret exposure.',
  },
  {
    slug: 'performance-analysis',
    name: 'Performance Analysis',
    category: 'Performance',
    version: '1.0.0',
    description: 'Identify hot paths, unnecessary allocations, N+1 queries, and render bottlenecks.',
    instructions:
      'Measure or trace concrete bottlenecks first. Prioritize algorithmic and I/O improvements over micro-optimizations.',
  },
  {
    slug: 'project-onboarding',
    name: 'Project Onboarding',
    category: 'Architecture',
    version: '1.0.0',
    description: 'Map repository architecture, entry points, build scripts, and data flows.',
    instructions:
      'Inspect package manifests, entry points, and service boundaries to summarize how the codebase builds, runs, and is tested.',
  },
];

function sanitizeSkillSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || `skill-${Date.now()}`;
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
        return {
          disabledIds: Array.isArray(parsed?.disabledIds) ? parsed.disabledIds : [],
          enabledBuiltinIds: Array.isArray(parsed?.enabledBuiltinIds)
            ? parsed.enabledBuiltinIds
            : [],
        };
      }
    } catch {
      // ignore corrupt state
    }
    return { disabledIds: [], enabledBuiltinIds: [] };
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

  private getBuiltinSkills(enabledBuiltinIds: Set<string>): DiscoveredSkillRecord[] {
    return BUILTIN_SKILLS.map((b) => {
      const id = `builtin:${b.slug}`;
      return {
        id,
        name: b.name,
        description: b.description,
        category: b.category,
        version: b.version,
        provenance: 'builtin',
        filePath: `builtin://${b.slug}/SKILL.md`,
        directory: `builtin://${b.slug}`,
        enabled: enabledBuiltinIds.has(id),
        valid: true,
        trusted: true,
        bodyPreview: b.instructions,
        instructions: b.instructions,
      };
    });
  }

  public async listSkills(workspacePath?: string): Promise<{
    skills: DiscoveredSkillRecord[];
    userSkillsDir: string;
    workspaceSkillsDir: string | null;
  }> {
    const state = this.loadState();
    const disabled = new Set(state.disabledIds);
    const enabledBuiltins = new Set(state.enabledBuiltinIds || []);

    const builtinSkills = this.getBuiltinSkills(enabledBuiltins);
    const userSkills = this.scanDirectory(this.userSkillsDir, 'user', true, disabled);
    let workspaceSkillsDir: string | null = null;
    let workspaceSkills: DiscoveredSkillRecord[] = [];
    if (workspacePath && workspacePath.trim()) {
      workspaceSkillsDir = path.join(path.resolve(workspacePath), '.agents', 'skills');
      const wsTrusted = this.isWorkspaceTrusted(workspacePath);
      workspaceSkills = this.scanDirectory(workspaceSkillsDir, 'workspace', wsTrusted, disabled);
    }

    // Precedence: trusted workspace skills > user skills > built-in skills; flag duplicates clearly
    const all = [...workspaceSkills, ...userSkills, ...builtinSkills];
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
    if (id.startsWith('builtin:')) {
      const enabledSet = new Set(state.enabledBuiltinIds || []);
      if (enabled) enabledSet.add(id);
      else enabledSet.delete(id);
      state.enabledBuiltinIds = Array.from(enabledSet);
    } else {
      const set = new Set(state.disabledIds);
      if (enabled) set.delete(id);
      else set.add(id);
      state.disabledIds = Array.from(set);
    }
    this.saveState(state);
    return { skills: (await this.listSkills(workspacePath)).skills };
  }

  public async saveCustomSkill(params: {
    name: string;
    description: string;
    instructions: string;
    slug?: string;
    workspacePath?: string;
  }): Promise<{ skillId: string; skills: DiscoveredSkillRecord[] }> {
    const name = String(params.name || '').trim();
    const description = String(params.description || '').trim();
    const instructions = String(params.instructions || '').trim();
    if (!name || !description) {
      throw new Error('Skill name and description are required.');
    }
    const slug = sanitizeSkillSlug(params.slug || name);
    const rootResolved = path.resolve(this.userSkillsDir);
    const targetDir = path.resolve(rootResolved, slug);
    if (!targetDir.startsWith(rootResolved + path.sep)) {
      throw new Error('Invalid skill directory path.');
    }
    fs.mkdirSync(targetDir, { recursive: true });
    const markdown = `---\nname: ${name.replace(/\r?\n/g, ' ')}\ndescription: ${description.replace(/\r?\n/g, ' ')}\n---\n\n${instructions || 'Follow this skill carefully.'}\n`;
    const tmpFile = path.join(targetDir, `SKILL.md.tmp.${Date.now()}`);
    const finalFile = path.join(targetDir, 'SKILL.md');
    fs.writeFileSync(tmpFile, markdown, 'utf8');
    fs.renameSync(tmpFile, finalFile);
    const list = await this.listSkills(params.workspacePath);
    return { skillId: `user:${slug}`, skills: list.skills };
  }

  public async deleteCustomSkill(params: {
    id: string;
    workspacePath?: string;
  }): Promise<{ skills: DiscoveredSkillRecord[] }> {
    if (!params.id || !params.id.startsWith('user:')) {
      throw new Error('Only custom user skills can be deleted.');
    }
    const slug = params.id.slice('user:'.length);
    if (!slug || slug.includes('..') || slug.includes('/') || slug.includes('\\')) {
      throw new Error('Invalid custom skill identifier.');
    }
    const rootResolved = path.resolve(this.userSkillsDir);
    const targetDir = path.resolve(rootResolved, slug);
    if (!targetDir.startsWith(rootResolved + path.sep)) {
      throw new Error('Path traversal blocked.');
    }
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    return { skills: (await this.listSkills(params.workspacePath)).skills };
  }

  public async importSkillMarkdown(params: {
    markdown: string;
    workspacePath?: string;
  }): Promise<{ skillId: string; skills: DiscoveredSkillRecord[] }> {
    const content = String(params.markdown || '');
    if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_FILE_BYTES) {
      throw new Error('Imported SKILL.md exceeds 128 KB limit.');
    }
    const parsed = parseSkillFrontmatter(content);
    if (parsed.error || !parsed.name || !parsed.description) {
      throw new Error(parsed.error || 'Invalid SKILL.md frontmatter.');
    }
    return await this.saveCustomSkill({
      name: parsed.name,
      description: parsed.description,
      instructions: parsed.body,
      workspacePath: params.workspacePath,
    });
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
      {
        channel: Channels.Skills.SaveCustomRequest,
        handler: async (p: {
          name: string;
          description: string;
          instructions: string;
          slug?: string;
          workspacePath?: string;
        }) => await this.saveCustomSkill(p),
      },
      {
        channel: Channels.Skills.DeleteCustomRequest,
        handler: async (p: { id: string; workspacePath?: string }) =>
          await this.deleteCustomSkill(p),
      },
      {
        channel: Channels.Skills.ImportSkillRequest,
        handler: async (p: { markdown: string; workspacePath?: string }) =>
          await this.importSkillMarkdown(p),
      },
    ];
  }
}
