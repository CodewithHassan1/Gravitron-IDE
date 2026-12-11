import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TypeScriptDiagnosticsService } from '../TypeScriptDiagnosticsService';

describe('TypeScriptDiagnosticsService (Priority 6A)', () => {
  let wsDir: string;

  beforeEach(() => {
    wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ts-diag-'));
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'node',
            strict: true,
            noEmit: true,
          },
          include: ['src/**/*'],
        },
        null,
        2
      ),
      'utf8'
    );
  });

  afterEach(() => {
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  it('detects type mismatches, undefined identifiers, invalid imports, and syntax errors across workspace files and clears them after correction/deletion', () => {
    fs.writeFileSync(
      path.join(wsDir, 'src', 'valid.ts'),
      'export function add(a: number, b: number): number { return a + b; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(wsDir, 'src', 'errors.ts'),
      [
        'import { missing } from "./nonexistent";',
        'export const badNum: number = "not-a-number";',
        'export const badRef = unknownIdentifier + 1;',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(wsDir, 'src', 'syntax.ts'),
      'export const broken = (;\n',
      'utf8'
    );

    const svc = new TypeScriptDiagnosticsService();
    const res1 = svc.analyzeWorkspace(wsDir);

    expect(res1.tsconfigPath).toBeTruthy();
    expect(res1.compilerError).toBeUndefined();
    expect(res1.configError).toBeUndefined();
    expect(res1.fileCount).toBe(3);

    const errUris = new Set(res1.diagnostics.map((d) => d.uri));
    expect(errUris.has('src/valid.ts')).toBe(false);
    expect(errUris.has('src/errors.ts')).toBe(true);
    expect(errUris.has('src/syntax.ts')).toBe(true);

    const messages = res1.diagnostics.map((d) => d.message).join('\n');
    expect(messages).toMatch(/Cannot find module/i);
    expect(messages).toMatch(/not assignable to type 'number'/i);
    expect(messages).toMatch(/Cannot find name 'unknownIdentifier'/i);

    // Fix src/errors.ts and delete src/syntax.ts -> stale diagnostics must disappear
    fs.writeFileSync(
      path.join(wsDir, 'src', 'errors.ts'),
      'export const goodNum: number = 42;\n',
      'utf8'
    );
    fs.unlinkSync(path.join(wsDir, 'src', 'syntax.ts'));

    const res2 = svc.analyzeWorkspace(wsDir);
    expect(res2.diagnostics).toHaveLength(0);
  });

  it('reports missing tsconfig.json honestly without crashing', () => {
    fs.unlinkSync(path.join(wsDir, 'tsconfig.json'));
    const svc = new TypeScriptDiagnosticsService();
    const res = svc.analyzeWorkspace(wsDir);
    expect(res.tsconfigPath).toBeNull();
    expect(res.configError).toMatch(/No tsconfig\.json/i);
    expect(res.diagnostics).toEqual([]);
  });
});
