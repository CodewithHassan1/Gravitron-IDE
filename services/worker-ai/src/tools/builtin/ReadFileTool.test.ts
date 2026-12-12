import { describe, expect, it, vi } from 'vitest';
import { ReadFileTool } from './ReadFileTool';

describe('ReadFileTool activity provenance', () => {
  it('reports only lines actually returned when file content is truncated', async () => {
    const onFileAnalyzed = vi.fn();
    const content = `${'line\n'.repeat(2_000)}tail`;
    const result = await new ReadFileTool().execute(
      { path: 'src/sample.ts' },
      { readFile: vi.fn().mockResolvedValue(content) } as any,
      { agentId: 'agent-1', workspaceId: 'C:/workspace', signal: new AbortController().signal, onFileAnalyzed } as any
    );

    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(8_000);
    expect(onFileAnalyzed).toHaveBeenCalledWith({ relativePath: 'src/sample.ts', lineStart: 1, lineEnd: 1_600 });
  });

  it('does not claim failed reads or empty files as analyzed', async () => {
    const onFileAnalyzed = vi.fn();
    const tool = new ReadFileTool();
    await expect(tool.execute(
      { path: 'missing.ts' },
      { readFile: vi.fn().mockRejectedValue(new Error('not found')) } as any,
      { agentId: 'agent-1', workspaceId: 'C:/workspace', signal: new AbortController().signal, onFileAnalyzed } as any
    )).rejects.toThrow('not found');
    await tool.execute(
      { path: 'empty.ts' },
      { readFile: vi.fn().mockResolvedValue('') } as any,
      { agentId: 'agent-1', workspaceId: 'C:/workspace', signal: new AbortController().signal, onFileAnalyzed } as any
    );
    expect(onFileAnalyzed).not.toHaveBeenCalled();
  });
});
