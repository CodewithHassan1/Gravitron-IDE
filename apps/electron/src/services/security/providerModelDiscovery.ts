import type { CloudProviderId } from '@ag/protocol';

export const CODE_ASSIST_DEFAULT_MODELS: string[] = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
];

export interface ModelDiscoveryResult {
  ok: boolean;
  status: number;
  models: string[];
  errorBody?: string;
}

const PREFERRED_GEMINI_ORDER = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.1-pro-preview',
];

export function sortDiscoveredModels(models: string[], providerType: CloudProviderId): string[] {
  const unique = Array.from(new Set(models.map((m) => m.trim()).filter(Boolean)));
  if (providerType === 'gemini') {
    return unique.sort((a, b) => {
      const idxA = PREFERRED_GEMINI_ORDER.indexOf(a);
      const idxB = PREFERRED_GEMINI_ORDER.indexOf(b);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return b.localeCompare(a);
    });
  }
  return unique.sort();
}

export async function discoverGeminiModels(params: {
  apiKey?: string;
  accessToken?: string;
  projectId?: string;
  baseURL?: string;
  signal?: AbortSignal;
}): Promise<ModelDiscoveryResult> {
  const rawBase = (params.baseURL || 'https://generativelanguage.googleapis.com')
    .replace(/\/+$/, '')
    .replace(/\/v1beta$/, '');
  const query = params.apiKey ? `?key=${encodeURIComponent(params.apiKey)}` : '';
  const headers: Record<string, string> = {};
  if (params.accessToken && !params.apiKey) {
    headers.Authorization = `Bearer ${params.accessToken}`;
    if (params.projectId?.trim()) {
      headers['x-goog-user-project'] = params.projectId.trim();
    }
  }

  const res = await fetch(`${rawBase}/v1beta/models${query}`, {
    headers,
    signal: params.signal,
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      models: [],
      errorBody: await res.text().catch(() => ''),
    };
  }

  const json = (await res.json()) as {
    models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
  };
  const discovered = (json.models || [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((id) => id.length > 0 && !/embedding|imagen|veo|aqa/i.test(id));

  return {
    ok: true,
    status: res.status,
    models: sortDiscoveredModels(discovered, 'gemini'),
  };
}

export async function discoverOpenAIModels(params: {
  credential: string;
  baseURL?: string;
  signal?: AbortSignal;
}): Promise<ModelDiscoveryResult> {
  const base = (params.baseURL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const res = await fetch(`${base}/models`, {
    headers: { Authorization: `Bearer ${params.credential}` },
    signal: params.signal,
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      models: [],
      errorBody: await res.text().catch(() => ''),
    };
  }
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  const discovered = (json.data || [])
    .map((m) => String(m.id || ''))
    .filter((id) => /^(gpt-|o1|o3|o4|codex)/i.test(id));
  return {
    ok: true,
    status: res.status,
    models: sortDiscoveredModels(discovered, 'openai'),
  };
}

export async function discoverAnthropicModels(params: {
  apiKey: string;
  baseURL?: string;
  signal?: AbortSignal;
}): Promise<ModelDiscoveryResult> {
  const base = (params.baseURL || 'https://api.anthropic.com').replace(/\/+$/, '');
  const res = await fetch(`${base}/v1/models`, {
    headers: {
      'x-api-key': params.apiKey,
      'anthropic-version': '2023-06-01',
    },
    signal: params.signal,
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      models: [],
      errorBody: await res.text().catch(() => ''),
    };
  }
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  const discovered = (json.data || []).map((m) => String(m.id || '')).filter((id) => id.length > 0);
  return {
    ok: true,
    status: res.status,
    models: sortDiscoveredModels(discovered, 'anthropic'),
  };
}
