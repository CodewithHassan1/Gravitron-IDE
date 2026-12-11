import { loader } from '@monaco-editor/react';
import { useDiagnosticsStore, type Diagnostic, type DiagnosticSeverity } from '../../stores/ide/diagnosticsStore';
import { WorkspaceEvents } from '../workspace/WorkspaceEvents';
import { WorkspaceEventType } from '../workspace/types';
import { WorkerManager } from './WorkerManager';

export class MonacoService {
  private monaco: any = null;
  private isLoaded = false;
  private loadPromise: Promise<any> | null = null;
  private markersWired = false;

  async loadMonaco(): Promise<any> {
    if (this.isLoaded && this.monaco) return this.monaco;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      // Configure bundled Monaco web workers before Monaco initializes language services
      WorkerManager.initialize();
      // Dynamic import avoids SSR 'window is not defined' while bundling monaco-editor locally (zero CDN dependency)
      const monaco = await import('monaco-editor');
      loader.config({ monaco });
      const loaded = await loader.init();
      this.monaco = loaded;
      this.isLoaded = true;
      this.setupGlobals();
      return loaded;
    })();

    return this.loadPromise;
  }

  getMonaco() {
    if (!this.isLoaded) throw new Error('Monaco is not yet loaded. Call loadMonaco() first.');
    return this.monaco;
  }

  private setupGlobals() {
    if (!this.monaco || this.markersWired) return;
    this.markersWired = true;

    const ts = this.monaco.languages?.typescript;
    if (ts) {
      const compilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.NodeJs,
        allowNonTsExtensions: true,
        allowJs: true,
        checkJs: false,
        jsx: ts.JsxEmit.ReactJSX,
        strict: true,
        esModuleInterop: true,
        noEmit: true,
      };
      ts.typescriptDefaults.setCompilerOptions(compilerOptions);
      ts.javascriptDefaults.setCompilerOptions(compilerOptions);
      ts.typescriptDefaults.setDiagnosticsOptions({
        noSemanticValidation: false,
        noSyntaxValidation: false,
      });
      ts.javascriptDefaults.setDiagnosticsOptions({
        noSemanticValidation: false,
        noSyntaxValidation: false,
      });
      ts.typescriptDefaults.setEagerModelSync(true);
      ts.javascriptDefaults.setEagerModelSync(true);
    }

    // Bridge Monaco marker changes (TypeScript/JavaScript compiler diagnostics) to ProblemsPanel store
    this.monaco.editor.onDidChangeMarkers((uris: any[]) => {
      const store = useDiagnosticsStore.getState();
      for (const uri of uris) {
        const rawPath = typeof uri?.path === 'string' ? uri.path : String(uri);
        const normalizedUri = rawPath.replace(/^\/+/, '');
        const markers = this.monaco.editor.getModelMarkers({ resource: uri }) || [];
        const mapped: Diagnostic[] = markers.map((m: any, idx: number) => {
          let severity: DiagnosticSeverity = 'info';
          if (m.severity === 8) severity = 'error';
          else if (m.severity === 4) severity = 'warning';
          else if (m.severity === 1) severity = 'hint';
          return {
            id: `monaco:${normalizedUri}:${m.startLineNumber}:${m.startColumn}:${idx}`,
            uri: normalizedUri,
            severity,
            message: m.message,
            line: m.startLineNumber,
            column: m.startColumn,
            endLine: m.endLineNumber,
            endColumn: m.endColumn,
            source: 'monaco-ts',
            code: typeof m.code === 'object' ? m.code?.value : m.code,
          };
        });
        store.publishDiagnostics(normalizedUri, mapped, 'monaco-ts');
      }
    });

    // Clear stale diagnostics when workspace closes
    WorkspaceEvents.on(WorkspaceEventType.WorkspaceClosed, () => {
      useDiagnosticsStore.getState().clearDiagnostics();
    });
  }
}
