const REGISTRY = 'https://open-vsx.org';
const REQUEST_TIMEOUT_MS = 12_000;
const CACHE_TTL_MS = 5 * 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 100;

export type OpenVsxSort = 'relevance' | 'downloadCount' | 'timestamp' | 'rating';
export interface OpenVsxExtension {
  namespace: string;
  name: string;
  version: string;
  displayName: string;
  description: string;
  categories: string[];
  tags: string[];
  icon?: string;
  downloadCount?: number;
  averageRating?: number;
  timestamp?: string;
  homepage?: string;
  license?: string;
  files?: Record<string, string>;
  extensionId: string;
  detailUrl: string;
  cached?: boolean;
}
export interface OpenVsxSearchResult { extensions: OpenVsxExtension[]; totalSize: number; offset: number; size: number; cached: boolean }

type FetchLike = typeof fetch;
const cache = new Map<string, { expires: number; value: OpenVsxSearchResult }>();

function normalize(raw: any): OpenVsxExtension | null {
  if (!raw || typeof raw.namespace !== 'string' || typeof raw.name !== 'string' || typeof raw.version !== 'string') return null;
  const namespace = raw.namespace.trim(); const name = raw.name.trim();
  if (!/^[\w.-]+$/.test(namespace) || !/^[\w.-]+$/.test(name)) return null;
  return {
    namespace, name, version: raw.version,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName : name,
    description: typeof raw.description === 'string' ? raw.description : '',
    categories: Array.isArray(raw.categories) ? raw.categories.filter((x: unknown): x is string => typeof x === 'string') : [],
    tags: Array.isArray(raw.tags) ? raw.tags.filter((x: unknown): x is string => typeof x === 'string') : [],
    icon: typeof raw.files?.icon === 'string' ? raw.files.icon : undefined,
    downloadCount: Number.isFinite(raw.downloadCount) ? raw.downloadCount : undefined,
    averageRating: Number.isFinite(raw.averageRating) ? raw.averageRating : undefined,
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : undefined,
    homepage: typeof raw.homepage === 'string' ? raw.homepage : undefined,
    license: typeof raw.license === 'string' ? raw.license : undefined,
    files: raw.files && typeof raw.files === 'object' ? raw.files : undefined,
    extensionId: `${namespace}.${name}`,
    detailUrl: `${REGISTRY}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
  };
}

async function requestJson(url: URL, fetcher: FetchLike, signal?: AbortSignal): Promise<any> {
  if (url.protocol !== 'https:' || url.hostname !== 'open-vsx.org') throw new Error('Registry URL rejected.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetcher(url, { signal: controller.signal, redirect: 'error', headers: { accept: 'application/json' } });
    if (response.status === 429) throw new Error('Open VSX rate limit reached. Try again shortly.');
    if (!response.ok) throw new Error(`Open VSX request failed (${response.status}).`);
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) throw new Error('Open VSX response exceeded the size limit.');
    if (!response.body) throw new Error('Open VSX returned an empty response.');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      byteLength += chunk.value.byteLength;
      if (byteLength > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('Open VSX response exceeded the size limit.');
      }
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
  }
}

export async function searchOpenVsx(options: {
  query?: string; category?: string; sortBy?: OpenVsxSort; offset?: number; size?: number; signal?: AbortSignal; refresh?: boolean; fetcher?: FetchLike;
} = {}): Promise<OpenVsxSearchResult> {
  const query = typeof options.query === 'string' ? options.query.trim().slice(0, 160) : '';
  const category = typeof options.category === 'string' && /^[\w -]{1,40}$/.test(options.category) ? options.category.trim() : '';
  const validSorts: OpenVsxSort[] = ['relevance', 'downloadCount', 'timestamp', 'rating'];
  const sortBy = validSorts.includes(options.sortBy as OpenVsxSort) ? options.sortBy as OpenVsxSort : query ? 'relevance' : 'downloadCount';
  const rawOffset = Number(options.offset);
  const rawSize = Number(options.size);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.min(100_000, Math.floor(rawOffset))) : 0;
  const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.max(1, Math.min(50, Math.floor(rawSize))) : 20;
  const key = JSON.stringify([query, category, sortBy, offset, size]);
  const cached = cache.get(key);
  if (!options.refresh && cached && cached.expires > Date.now()) return { ...cached.value, cached: true };
  const url = new URL('/api/-/search', REGISTRY);
  url.searchParams.set('query', query); url.searchParams.set('sortBy', sortBy);
  if (category) url.searchParams.set('category', category);
  url.searchParams.set('sortOrder', 'desc'); url.searchParams.set('offset', String(offset)); url.searchParams.set('size', String(size));
  const raw = await requestJson(url, options.fetcher || fetch, options.signal);
  const extensions = (Array.isArray(raw?.extensions) ? raw.extensions : []).map(normalize).filter(Boolean) as OpenVsxExtension[];
  const result = { extensions, totalSize: Number.isFinite(raw?.totalSize) ? raw.totalSize : extensions.length, offset, size, cached: false };
  if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
  cache.set(key, { expires: Date.now() + CACHE_TTL_MS, value: result });
  return result;
}

export async function getOpenVsxExtension(namespace: string, name: string, signal?: AbortSignal, fetcher: FetchLike = fetch): Promise<OpenVsxExtension> {
  if (typeof namespace !== 'string' || typeof name !== 'string' || !/^[\w.-]+$/.test(namespace) || !/^[\w.-]+$/.test(name)) throw new Error('Invalid extension identifier.');
  const raw = await requestJson(new URL(`/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/latest`, REGISTRY), fetcher, signal);
  const extension = normalize(raw);
  if (!extension) throw new Error('Open VSX returned invalid extension metadata.');
  return extension;
}
