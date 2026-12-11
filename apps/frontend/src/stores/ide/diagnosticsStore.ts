import { create } from 'zustand';

export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

export interface Diagnostic {
  id: string;
  uri: string;
  severity: DiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  source?: string;
  code?: string | number;
}

export interface WorkspaceTsDiagnosticsMeta {
  loading: boolean;
  tsconfigPath?: string | null;
  compilerVersion?: string;
  compilerSource?: 'workspace-typescript' | 'bundled-typescript';
  fileCount?: number;
  configError?: string;
  compilerError?: string;
  lastRunAt?: number;
}

function normalizeUri(uri: string): string {
  return uri.replace(/\\/g, '/').replace(/^\/+/, '');
}

function deduplicateDiagnostics(items: Diagnostic[]): Diagnostic[] {
  const seen = new Map<string, Diagnostic>();
  for (const item of items) {
    const uri = normalizeUri(item.uri);
    const key = `${uri}|${item.line}|${item.column}|${item.message.trim()}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, { ...item, uri });
    } else if (existing.source !== 'monaco-ts' && item.source === 'monaco-ts') {
      // Prefer live in-editor Monaco diagnostic when both Monaco and workspace tsc report the same issue
      seen.set(key, { ...item, uri });
    }
  }
  return Array.from(seen.values());
}

interface DiagnosticsState {
  /** Raw diagnostics retained per source so replacing one source never clobbers another */
  bySource: Record<string, Diagnostic[]>;
  /** Unified, deduplicated diagnostics for ProblemsPanel and StatusBar */
  diagnostics: Diagnostic[];
  workspaceTsMeta: WorkspaceTsDiagnosticsMeta;
  publishDiagnostics: (uri: string, diagnostics: Diagnostic[], source?: string) => void;
  replaceSourceDiagnostics: (
    source: string,
    diagnostics: Diagnostic[],
    meta?: Partial<WorkspaceTsDiagnosticsMeta>
  ) => void;
  setWorkspaceTsMeta: (meta: Partial<WorkspaceTsDiagnosticsMeta>) => void;
  clearDiagnostics: (uri?: string) => void;
}

function rebuildUnified(bySource: Record<string, Diagnostic[]>): Diagnostic[] {
  const all: Diagnostic[] = [];
  for (const list of Object.values(bySource)) {
    all.push(...list);
  }
  return deduplicateDiagnostics(all);
}

export const useDiagnosticsStore = create<DiagnosticsState>((set) => ({
  bySource: {},
  diagnostics: [],
  workspaceTsMeta: { loading: false },
  publishDiagnostics: (uri, newDiagnostics, source) =>
    set((state) => {
      const normUri = normalizeUri(uri);
      const srcKey = source || newDiagnostics[0]?.source || 'default';
      const prevForSource = state.bySource[srcKey] || [];
      const kept = prevForSource.filter((d) => normalizeUri(d.uri) !== normUri);
      const normalizedNew = newDiagnostics.map((d) => ({
        ...d,
        uri: normUri,
        source: d.source || srcKey,
      }));
      const nextBySource = {
        ...state.bySource,
        [srcKey]: [...kept, ...normalizedNew],
      };
      return {
        bySource: nextBySource,
        diagnostics: rebuildUnified(nextBySource),
      };
    }),
  replaceSourceDiagnostics: (source, newDiagnostics, meta) =>
    set((state) => {
      const normalizedNew = newDiagnostics.map((d) => ({
        ...d,
        uri: normalizeUri(d.uri),
        source: d.source || source,
      }));
      const nextBySource = {
        ...state.bySource,
        [source]: normalizedNew,
      };
      return {
        bySource: nextBySource,
        diagnostics: rebuildUnified(nextBySource),
        ...(meta ? { workspaceTsMeta: { ...state.workspaceTsMeta, ...meta } } : {}),
      };
    }),
  setWorkspaceTsMeta: (meta) =>
    set((state) => ({
      workspaceTsMeta: { ...state.workspaceTsMeta, ...meta },
    })),
  clearDiagnostics: (uri) =>
    set((state) => {
      if (uri) {
        const normUri = normalizeUri(uri);
        const nextBySource: Record<string, Diagnostic[]> = {};
        for (const [k, list] of Object.entries(state.bySource)) {
          nextBySource[k] = list.filter((d) => normalizeUri(d.uri) !== normUri);
        }
        return {
          bySource: nextBySource,
          diagnostics: rebuildUnified(nextBySource),
        };
      }
      return {
        bySource: {},
        diagnostics: [],
        workspaceTsMeta: { loading: false },
      };
    }),
}));
