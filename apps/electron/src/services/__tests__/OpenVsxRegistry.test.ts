import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchOpenVsx, getOpenVsxExtension } from '../OpenVsxRegistry';

describe('Open VSX registry client', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('searches live metadata with bounded pagination and normalizes missing fields', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain('/api/-/search?');
      expect(String(input)).toContain('offset=20');
      expect(String(input)).toContain('size=10');
      return new Response(JSON.stringify({ totalSize: 45, extensions: [{ namespace: 'sample', name: 'lint', version: '1.2.0', files: {} }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await searchOpenVsx({ query: 'lint', offset: 20, size: 10, fetcher });
    expect(result.totalSize).toBe(45);
    expect(result.extensions[0]).toMatchObject({ extensionId: 'sample.lint', displayName: 'lint', description: '', version: '1.2.0' });
    expect(result.cached).toBe(false);
  });

  it('caches results and refresh bypasses the cache', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ totalSize: 0, extensions: [] }), { status: 200 })) as unknown as typeof fetch;
    const query = `cache-${Date.now()}`;
    await searchOpenVsx({ query, fetcher });
    const cached = await searchOpenVsx({ query, fetcher });
    expect(cached.cached).toBe(true);
    await searchOpenVsx({ query, fetcher, refresh: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('surfaces rate limits, registry failures and invalid detail metadata', async () => {
    const limited = (async () => new Response('', { status: 429 })) as unknown as typeof fetch;
    await expect(searchOpenVsx({ query: `limit-${Date.now()}`, fetcher: limited })).rejects.toThrow(/rate limit/i);
    const invalid = (async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch;
    await expect(getOpenVsxExtension('sample', 'broken', undefined, invalid)).rejects.toThrow(/invalid extension metadata/i);
    const unavailable = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
    await expect(searchOpenVsx({ query: `offline-${Date.now()}`, fetcher: unavailable })).rejects.toThrow(/503/);
  });
});
