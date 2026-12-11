import * as fs from 'fs';
import * as path from 'path';
import type ts from 'typescript';

export type WorkspaceDiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

export interface WorkspaceTypeScriptDiagnostic {
  id: string;
  uri: string;
  severity: WorkspaceDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  source: 'workspace-ts';
  code?: string;
}

export interface WorkspaceTypeScriptDiagnosticsResult {
  workspacePath: string;
  tsconfigPath: string | null;
  compilerVersion: string;
  compilerSource: 'workspace-typescript' | 'bundled-typescript';
  fileCount: number;
  diagnostics: WorkspaceTypeScriptDiagnostic[];
  configError?: string;
  compilerError?: string;
  superseded?: boolean;
  durationMs: number;
}

const MAX_DIAGNOSTICS = 500;

/**
 * Compiler-based workspace-wide TypeScript diagnostics service.
 * Uses TypeScript's Compiler API directly (noEmit: true) so user files are never modified,
 * tsconfig.json is respected, unopened files are analyzed, and stale runs are superseded.
 */
export class TypeScriptDiagnosticsService {
  private readonly runSeqByWorkspace = new Map<string, number>();

  private loadBundledCompiler(): typeof ts | null {
    // 1. Packaged Electron extraResources/typescript/lib/typescript.js
    const resourcesPath = (process as any).resourcesPath;
    if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
      const packagedTs = path.join(resourcesPath, 'typescript', 'lib', 'typescript.js');
      if (fs.existsSync(packagedTs)) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const mod = require(packagedTs) as typeof ts;
          if (mod && typeof mod.createProgram === 'function') return mod;
        } catch {
          // Fall through
        }
      }
    }
    // 2. Development / workspace node_modules resolution
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require('typescript') as typeof ts;
      if (mod && typeof mod.createProgram === 'function') return mod;
    } catch {
      // Not available
    }
    return null;
  }

  private resolveCompiler(workspacePath: string): {
    tsApi: typeof ts | null;
    source: 'workspace-typescript' | 'bundled-typescript';
  } {
    const localTsPath = path.join(workspacePath, 'node_modules', 'typescript');
    if (fs.existsSync(localTsPath)) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const localTs = require(localTsPath) as typeof ts;
        if (localTs && typeof localTs.createProgram === 'function') {
          return { tsApi: localTs, source: 'workspace-typescript' };
        }
      } catch {
        // Fall back safely to bundled TypeScript
      }
    }
    return { tsApi: this.loadBundledCompiler(), source: 'bundled-typescript' };
  }

  private mapCategory(
    tsApi: typeof ts,
    category: ts.DiagnosticCategory
  ): WorkspaceDiagnosticSeverity {
    switch (category) {
      case tsApi.DiagnosticCategory.Error:
        return 'error';
      case tsApi.DiagnosticCategory.Warning:
        return 'warning';
      case tsApi.DiagnosticCategory.Suggestion:
        return 'hint';
      default:
        return 'info';
    }
  }

  private toWorkspaceRelativeUri(workspaceRoot: string, filePath: string): string {
    const rel = path.relative(workspaceRoot, filePath);
    return rel.replace(/\\/g, '/').replace(/^\.\//, '');
  }

  public analyzeWorkspace(workspacePath: string): WorkspaceTypeScriptDiagnosticsResult {
    const startedAt = Date.now();
    const resolvedRoot = path.resolve(workspacePath);
    const nextSeq = (this.runSeqByWorkspace.get(resolvedRoot) || 0) + 1;
    this.runSeqByWorkspace.set(resolvedRoot, nextSeq);

    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      return {
        workspacePath: resolvedRoot,
        tsconfigPath: null,
        compilerVersion: 'unavailable',
        compilerSource: 'bundled-typescript',
        fileCount: 0,
        diagnostics: [],
        compilerError: `Workspace directory does not exist: ${resolvedRoot}`,
        durationMs: Date.now() - startedAt,
      };
    }

    const { tsApi, source: compilerSource } = this.resolveCompiler(resolvedRoot);
    if (!tsApi) {
      return {
        workspacePath: resolvedRoot,
        tsconfigPath: null,
        compilerVersion: 'unavailable',
        compilerSource,
        fileCount: 0,
        diagnostics: [],
        compilerError: 'TypeScript compiler runtime is not available in this environment.',
        durationMs: Date.now() - startedAt,
      };
    }
    const tsconfigPath = tsApi.findConfigFile(resolvedRoot, tsApi.sys.fileExists, 'tsconfig.json');
    if (!tsconfigPath || !path.resolve(tsconfigPath).toLowerCase().startsWith(resolvedRoot.toLowerCase())) {
      return {
        workspacePath: resolvedRoot,
        tsconfigPath: null,
        compilerVersion: tsApi.version,
        compilerSource,
        fileCount: 0,
        diagnostics: [],
        configError: 'No tsconfig.json found in workspace root.',
        durationMs: Date.now() - startedAt,
      };
    }

    try {
      const configFile = tsApi.readConfigFile(tsconfigPath, tsApi.sys.readFile);
      if (configFile.error) {
        const msg = tsApi.flattenDiagnosticMessageText(configFile.error.messageText, '\n');
        return {
          workspacePath: resolvedRoot,
          tsconfigPath,
          compilerVersion: tsApi.version,
          compilerSource,
          fileCount: 0,
          diagnostics: [],
          configError: `Failed to read tsconfig.json: ${msg}`,
          durationMs: Date.now() - startedAt,
        };
      }

      const parsed = tsApi.parseJsonConfigFileContent(
        configFile.config,
        tsApi.sys,
        path.dirname(tsconfigPath)
      );

      if (parsed.errors.length > 0 && parsed.fileNames.length === 0) {
        const msg = parsed.errors
          .map((e) => tsApi.flattenDiagnosticMessageText(e.messageText, '\n'))
          .join('; ');
        return {
          workspacePath: resolvedRoot,
          tsconfigPath,
          compilerVersion: tsApi.version,
          compilerSource,
          fileCount: 0,
          diagnostics: [],
          configError: msg,
          durationMs: Date.now() - startedAt,
        };
      }

      // Check if a newer run superseded this one before heavy program creation
      if (this.runSeqByWorkspace.get(resolvedRoot) !== nextSeq) {
        return {
          workspacePath: resolvedRoot,
          tsconfigPath,
          compilerVersion: tsApi.version,
          compilerSource,
          fileCount: parsed.fileNames.length,
          diagnostics: [],
          superseded: true,
          durationMs: Date.now() - startedAt,
        };
      }

      const compilerOptions: ts.CompilerOptions = {
        ...parsed.options,
        noEmit: true,
        skipLibCheck: parsed.options.skipLibCheck ?? true,
      };

      const program = tsApi.createProgram({
        rootNames: parsed.fileNames,
        options: compilerOptions,
      });

      const rawDiagnostics = tsApi.getPreEmitDiagnostics(program);
      const diagnostics: WorkspaceTypeScriptDiagnostic[] = [];

      for (const diag of rawDiagnostics) {
        if (diagnostics.length >= MAX_DIAGNOSTICS) break;
        const message = tsApi.flattenDiagnosticMessageText(diag.messageText, '\n');
        const severity = this.mapCategory(tsApi, diag.category);
        const code = `TS${diag.code}`;

        if (diag.file && typeof diag.start === 'number') {
          const filePath = path.resolve(diag.file.fileName);
          // Only publish diagnostics for files inside the workspace
          if (!filePath.toLowerCase().startsWith(resolvedRoot.toLowerCase())) {
            continue;
          }
          const startPos = diag.file.getLineAndCharacterOfPosition(diag.start);
          const endPos =
            typeof diag.length === 'number' && diag.length > 0
              ? diag.file.getLineAndCharacterOfPosition(diag.start + diag.length)
              : startPos;
          const uri = this.toWorkspaceRelativeUri(resolvedRoot, filePath);
          const line = startPos.line + 1;
          const column = startPos.character + 1;
          diagnostics.push({
            id: `workspace-ts:${uri}:${line}:${column}:${code}:${diagnostics.length}`,
            uri,
            severity,
            message,
            line,
            column,
            endLine: endPos.line + 1,
            endColumn: endPos.character + 1,
            source: 'workspace-ts',
            code,
          });
        } else {
          // Project-level compiler/config diagnostic
          diagnostics.push({
            id: `workspace-ts:tsconfig.json:1:1:${code}:${diagnostics.length}`,
            uri: this.toWorkspaceRelativeUri(resolvedRoot, tsconfigPath),
            severity,
            message,
            line: 1,
            column: 1,
            source: 'workspace-ts',
            code,
          });
        }
      }

      const superseded = this.runSeqByWorkspace.get(resolvedRoot) !== nextSeq;
      return {
        workspacePath: resolvedRoot,
        tsconfigPath,
        compilerVersion: tsApi.version,
        compilerSource,
        fileCount: parsed.fileNames.length,
        diagnostics: superseded ? [] : diagnostics,
        superseded,
        durationMs: Date.now() - startedAt,
      };
    } catch (err: any) {
      return {
        workspacePath: resolvedRoot,
        tsconfigPath,
        compilerVersion: tsApi.version,
        compilerSource,
        fileCount: 0,
        diagnostics: [],
        compilerError: err?.message || String(err),
        durationMs: Date.now() - startedAt,
      };
    }
  }

  private resolveSafeWorkspaceFile(workspacePath: string, filePath: string): string {
    const resolvedRoot = fs.realpathSync(path.resolve(workspacePath));
    const normalizedRel = filePath.replace(/^\/+/, '');
    const candidate = path.isAbsolute(filePath) && filePath.toLowerCase().startsWith(resolvedRoot.toLowerCase())
      ? path.resolve(filePath)
      : path.resolve(resolvedRoot, normalizedRel);
    if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Path "${filePath}" is outside workspace boundary.`);
    }
    if (fs.existsSync(candidate)) {
      const real = fs.realpathSync(candidate);
      if (real !== resolvedRoot && !real.startsWith(resolvedRoot + path.sep)) {
        throw new Error(`Symlink "${filePath}" escapes workspace boundary.`);
      }
      return real;
    }
    return candidate;
  }

  private createWorkspaceLanguageService(
    workspacePath: string,
    bufferOverrides: Record<string, string> = {}
  ): {
    tsApi: typeof ts;
    service: ts.LanguageService;
    resolvedRoot: string;
    fileNames: string[];
  } | null {
    const resolvedRoot = fs.realpathSync(path.resolve(workspacePath));
    const { tsApi } = this.resolveCompiler(resolvedRoot);
    if (!tsApi || typeof tsApi.createLanguageService !== 'function') return null;

    const tsconfigPath = tsApi.findConfigFile(resolvedRoot, tsApi.sys.fileExists, 'tsconfig.json');
    let compilerOptions: ts.CompilerOptions = {
      target: tsApi.ScriptTarget.ES2022,
      module: tsApi.ModuleKind.ESNext,
      moduleResolution: tsApi.ModuleResolutionKind.NodeJs,
      allowJs: true,
      noEmit: true,
    };
    let fileNames: string[] = [];

    if (tsconfigPath && fs.existsSync(tsconfigPath)) {
      const configFile = tsApi.readConfigFile(tsconfigPath, tsApi.sys.readFile);
      if (!configFile.error) {
        const parsed = tsApi.parseJsonConfigFileContent(
          configFile.config,
          tsApi.sys,
          path.dirname(tsconfigPath)
        );
        compilerOptions = { ...parsed.options, noEmit: true };
        fileNames = parsed.fileNames.map((f) => path.resolve(f));
      }
    }

    // Normalize unsaved buffer overrides to absolute paths inside workspace
    const overrideMap = new Map<string, string>();
    for (const [k, v] of Object.entries(bufferOverrides || {})) {
      try {
        const abs = this.resolveSafeWorkspaceFile(resolvedRoot, k);
        overrideMap.set(abs.toLowerCase(), v);
        if (!fileNames.some((f) => f.toLowerCase() === abs.toLowerCase())) {
          fileNames.push(abs);
        }
      } catch {
        // Ignore out-of-workspace overrides
      }
    }

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => fileNames,
      getScriptVersion: (f) => (overrideMap.has(path.resolve(f).toLowerCase()) ? 'override-1' : 'disk-1'),
      getScriptSnapshot: (f) => {
        const abs = path.resolve(f);
        const override = overrideMap.get(abs.toLowerCase());
        if (override !== undefined) {
          return tsApi.ScriptSnapshot.fromString(override);
        }
        if (!fs.existsSync(abs)) return undefined;
        return tsApi.ScriptSnapshot.fromString(fs.readFileSync(abs, 'utf8'));
      },
      getCurrentDirectory: () => resolvedRoot,
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: (opts) => tsApi.getDefaultLibFilePath(opts),
      fileExists: (f) => overrideMap.has(path.resolve(f).toLowerCase()) || tsApi.sys.fileExists(f),
      readFile: (f) => {
        const override = overrideMap.get(path.resolve(f).toLowerCase());
        return override !== undefined ? override : tsApi.sys.readFile(f);
      },
      readDirectory: tsApi.sys.readDirectory,
      directoryExists: tsApi.sys.directoryExists,
      getDirectories: tsApi.sys.getDirectories,
    };

    const service = tsApi.createLanguageService(host, tsApi.createDocumentRegistry());
    return { tsApi, service, resolvedRoot, fileNames };
  }

  private getPositionOffset(sourceFile: ts.SourceFile, line: number, column: number): number {
    const safeLine = Math.max(0, line - 1);
    const safeCol = Math.max(0, column - 1);
    return sourceFile.getPositionOfLineAndCharacter(safeLine, safeCol);
  }

  public findDefinition(
    workspacePath: string,
    filePath: string,
    line: number,
    column: number,
    bufferOverrides?: Record<string, string>
  ): Array<{ uri: string; filePath: string; line: number; column: number; name: string }> {
    const ctx = this.createWorkspaceLanguageService(workspacePath, bufferOverrides);
    if (!ctx) return [];
    const targetFile = this.resolveSafeWorkspaceFile(ctx.resolvedRoot, filePath);
    const program = ctx.service.getProgram();
    const sf = program?.getSourceFile(targetFile);
    if (!sf) return [];

    const pos = this.getPositionOffset(sf, line, column);
    const defs = ctx.service.getDefinitionAtPosition(targetFile, pos) || [];
    const results: Array<{ uri: string; filePath: string; line: number; column: number; name: string }> = [];

    for (const def of defs) {
      const defFile = path.resolve(def.fileName);
      if (defFile !== ctx.resolvedRoot && !defFile.startsWith(ctx.resolvedRoot + path.sep)) continue;
      const defSf = program?.getSourceFile(defFile);
      if (!defSf) continue;
      const lc = defSf.getLineAndCharacterOfPosition(def.textSpan.start);
      results.push({
        uri: this.toWorkspaceRelativeUri(ctx.resolvedRoot, defFile),
        filePath: defFile,
        line: lc.line + 1,
        column: lc.character + 1,
        name: def.name,
      });
    }
    ctx.service.dispose();
    return results;
  }

  public findReferences(
    workspacePath: string,
    filePath: string,
    line: number,
    column: number,
    bufferOverrides?: Record<string, string>
  ): Array<{ uri: string; filePath: string; line: number; column: number; isWriteAccess: boolean; preview: string }> {
    const ctx = this.createWorkspaceLanguageService(workspacePath, bufferOverrides);
    if (!ctx) return [];
    const targetFile = this.resolveSafeWorkspaceFile(ctx.resolvedRoot, filePath);
    const program = ctx.service.getProgram();
    const sf = program?.getSourceFile(targetFile);
    if (!sf) return [];

    const pos = this.getPositionOffset(sf, line, column);
    const refs = ctx.service.getReferencesAtPosition(targetFile, pos) || [];
    const results: Array<{
      uri: string;
      filePath: string;
      line: number;
      column: number;
      isWriteAccess: boolean;
      preview: string;
    }> = [];

    for (const ref of refs) {
      const refFile = path.resolve(ref.fileName);
      if (refFile !== ctx.resolvedRoot && !refFile.startsWith(ctx.resolvedRoot + path.sep)) continue;
      const refSf = program?.getSourceFile(refFile);
      if (!refSf) continue;
      const lc = refSf.getLineAndCharacterOfPosition(ref.textSpan.start);
      const lineText = refSf.text.split(/\r?\n/)[lc.line] || '';
      results.push({
        uri: this.toWorkspaceRelativeUri(ctx.resolvedRoot, refFile),
        filePath: refFile,
        line: lc.line + 1,
        column: lc.character + 1,
        isWriteAccess: Boolean(ref.isWriteAccess),
        preview: lineText.trim().slice(0, 160),
      });
    }
    ctx.service.dispose();
    return results;
  }

  public previewRenameSymbol(
    workspacePath: string,
    filePath: string,
    line: number,
    column: number,
    newName: string,
    bufferOverrides?: Record<string, string>
  ): {
    canRename: boolean;
    reason?: string;
    displayName?: string;
    edits: Array<{
      uri: string;
      filePath: string;
      line: number;
      column: number;
      start: number;
      length: number;
      oldText: string;
      newText: string;
    }>;
  } {
    const trimmedNew = String(newName || '').trim();
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmedNew)) {
      return { canRename: false, reason: `Invalid TypeScript identifier: "${trimmedNew}"`, edits: [] };
    }
    const ctx = this.createWorkspaceLanguageService(workspacePath, bufferOverrides);
    if (!ctx) return { canRename: false, reason: 'TypeScript language service unavailable.', edits: [] };

    try {
      const targetFile = this.resolveSafeWorkspaceFile(ctx.resolvedRoot, filePath);
      const program = ctx.service.getProgram();
      const sf = program?.getSourceFile(targetFile);
      if (!sf) return { canRename: false, reason: 'Source file not found in project.', edits: [] };

      const pos = this.getPositionOffset(sf, line, column);
      const info = ctx.service.getRenameInfo(targetFile, pos, { allowRenameOfImportPath: false });
      if (!info.canRename) {
        return { canRename: false, reason: info.localizedErrorMessage, edits: [] };
      }

      const locs = ctx.service.findRenameLocations(targetFile, pos, false, false) || [];
      const edits: Array<{
        uri: string;
        filePath: string;
        line: number;
        column: number;
        start: number;
        length: number;
        oldText: string;
        newText: string;
      }> = [];

      for (const loc of locs) {
        const locFile = path.resolve(loc.fileName);
        if (locFile !== ctx.resolvedRoot && !locFile.startsWith(ctx.resolvedRoot + path.sep)) {
          return {
            canRename: false,
            reason: `Rename touches file outside workspace boundary: ${locFile}`,
            edits: [],
          };
        }
        const locSf = program?.getSourceFile(locFile);
        if (!locSf) continue;
        const lc = locSf.getLineAndCharacterOfPosition(loc.textSpan.start);
        const oldText = locSf.text.slice(loc.textSpan.start, loc.textSpan.start + loc.textSpan.length);
        edits.push({
          uri: this.toWorkspaceRelativeUri(ctx.resolvedRoot, locFile),
          filePath: locFile,
          line: lc.line + 1,
          column: lc.character + 1,
          start: loc.textSpan.start,
          length: loc.textSpan.length,
          oldText,
          newText: trimmedNew,
        });
      }

      return { canRename: true, displayName: info.displayName, edits };
    } finally {
      ctx.service.dispose();
    }
  }

  public applyRenameSymbol(
    workspacePath: string,
    edits: Array<{ filePath: string; start: number; length: number; oldText: string; newText: string }>
  ): { ok: boolean; filesModified: string[]; error?: string; code?: string } {
    const resolvedRoot = fs.realpathSync(path.resolve(workspacePath));
    const grouped = new Map<string, Array<{ start: number; length: number; oldText: string; newText: string }>>();

    // 1. Revalidate every affected path strictly inside workspace BEFORE writing anything
    for (const edit of edits) {
      const safePath = this.resolveSafeWorkspaceFile(resolvedRoot, edit.filePath);
      if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
        return {
          ok: false,
          filesModified: [],
          code: 'FILE_NOT_FOUND',
          error: `Target file does not exist: ${safePath}`,
        };
      }
      const list = grouped.get(safePath) || [];
      list.push({ start: edit.start, length: edit.length, oldText: edit.oldText, newText: edit.newText });
      grouped.set(safePath, list);
    }

    // 2. Verify no concurrent user modification occurred on any affected file
    const nextContents = new Map<string, string>();
    for (const [filePath, fileEdits] of grouped.entries()) {
      const content = fs.readFileSync(filePath, 'utf8');
      const sortedDesc = [...fileEdits].sort((a, b) => b.start - a.start);
      let updated = content;
      for (const e of sortedDesc) {
        const actual = updated.slice(e.start, e.start + e.length);
        if (actual !== e.oldText) {
          return {
            ok: false,
            filesModified: [],
            code: 'CONCURRENT_MODIFICATION',
            error: `File "${path.basename(filePath)}" changed since rename preview (expected "${e.oldText}", found "${actual}").`,
          };
        }
        updated = updated.slice(0, e.start) + e.newText + updated.slice(e.start + e.length);
      }
      nextContents.set(filePath, updated);
    }

    // 3. Apply validated edits
    const filesModified: string[] = [];
    for (const [filePath, updated] of nextContents.entries()) {
      fs.writeFileSync(filePath, updated, 'utf8');
      filesModified.push(filePath);
    }
    return { ok: true, filesModified };
  }
}
