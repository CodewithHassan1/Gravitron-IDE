import { describe, expect, it, beforeEach } from 'vitest';
import { useDiagnosticsStore } from '../diagnosticsStore';

describe('useDiagnosticsStore (Priority 6A deduplication & unification)', () => {
  beforeEach(() => {
    useDiagnosticsStore.getState().clearDiagnostics();
  });

  it('deduplicates identical Monaco and workspace-ts diagnostics while preserving unopened file errors', () => {
    const store = useDiagnosticsStore.getState();

    // Workspace-wide scan reports errors in both open (src/math.ts) and unopened (src/unopened.ts)
    store.replaceSourceDiagnostics('workspace-ts', [
      {
        id: 'ws-1',
        uri: 'src/math.ts',
        severity: 'error',
        message: "Type 'string' is not assignable to type 'number'.",
        line: 4,
        column: 14,
        source: 'workspace-ts',
        code: 'TS2322',
      },
      {
        id: 'ws-2',
        uri: 'src/unopened.ts',
        severity: 'error',
        message: "Cannot find name 'missingVar'.",
        line: 2,
        column: 1,
        source: 'workspace-ts',
        code: 'TS2304',
      },
    ]);

    // Monaco reports the exact same error for open src/math.ts
    store.publishDiagnostics(
      '/src/math.ts',
      [
        {
          id: 'monaco-1',
          uri: '/src/math.ts',
          severity: 'error',
          message: "Type 'string' is not assignable to type 'number'.",
          line: 4,
          column: 14,
          source: 'monaco-ts',
          code: '2322',
        },
      ],
      'monaco-ts'
    );

    const unified = useDiagnosticsStore.getState().diagnostics;
    expect(unified).toHaveLength(2);
    expect(unified.find((d) => d.uri === 'src/math.ts')?.source).toBe('monaco-ts');
    expect(unified.find((d) => d.uri === 'src/unopened.ts')?.source).toBe('workspace-ts');

    // Fixing/deleting removes stale diagnostics cleanly
    store.replaceSourceDiagnostics('workspace-ts', []);
    store.publishDiagnostics('src/math.ts', [], 'monaco-ts');
    expect(useDiagnosticsStore.getState().diagnostics).toHaveLength(0);
  });
});
