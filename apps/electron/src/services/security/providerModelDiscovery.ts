import type {
  CloudProviderId,
  DiscoveredModelMetadata,
  GoogleCloudProjectInfo,
} from '@ag/protocol';

export interface ModelDiscoveryResult {
  ok: boolean;
  status: number;
  models: string[];
  modelsMeta?: DiscoveredModelMetadata[];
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

/**
 * Discovers active Google Cloud projects accessible to the authenticated user
 * via the official public Cloud Resource Manager and Service Usage APIs.
 */
export async function discoverGoogleCloudProjects(
  accessToken: string,
  signal?: AbortSignal
): Promise<GoogleCloudProjectInfo[]> {
  try {
    const crmRes = await fetch(
      'https://cloudresourcemanager.googleapis.com/v1/projects?filter=lifecycleState%3AACTIVE&pageSize=12',
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal,
      }
    );
    if (!crmRes.ok) {
      return [];
    }
    const crmJson = (await crmRes.json().catch(() => ({}))) as {
      projects?: Array<{ projectId?: string; name?: string }>;
    };
    const rawProjects = (crmJson.projects || [])
      .filter((p) => typeof p.projectId === 'string' && p.projectId.trim().length > 0)
      .slice(0, 6);

    const inspected = await Promise.all(
      rawProjects.map(async (proj): Promise<GoogleCloudProjectInfo> => {
        const projectId = proj.projectId!.trim();
        let geminiApiEnabled = false;
        let vertexAiEnabled = false;
        try {
          const suRes = await fetch(
            `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/services?filter=state:ENABLED&pageSize=200`,
            {
              headers: { Authorization: `Bearer ${accessToken}` },
              signal,
            }
          );
          if (suRes.ok) {
            const suJson = (await suRes.json().catch(() => ({}))) as {
              services?: Array<{ config?: { name?: string }; name?: string }>;
            };
            for (const svc of suJson.services || []) {
              const svcName = String(svc?.config?.name || svc?.name || '');
              if (svcName.endsWith('generativelanguage.googleapis.com')) {
                geminiApiEnabled = true;
              } else if (svcName.endsWith('aiplatform.googleapis.com')) {
                vertexAiEnabled = true;
              }
            }
          }
        } catch {
          // Non-fatal: Service Usage API may not be enabled on that project
        }
        return {
          projectId,
          name: proj.name?.trim() || projectId,
          geminiApiEnabled,
          vertexAiEnabled,
        };
      })
    );

    return inspected.sort((a, b) => {
      if (a.geminiApiEnabled !== b.geminiApiEnabled) return a.geminiApiEnabled ? -1 : 1;
      if (a.vertexAiEnabled !== b.vertexAiEnabled) return a.vertexAiEnabled ? -1 : 1;
      return a.projectId.localeCompare(b.projectId);
    });
  } catch {
    return [];
  }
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
    models?: Array<{
      name?: string;
      displayName?: string;
      description?: string;
      inputTokenLimit?: number;
      outputTokenLimit?: number;
      supportedGenerationMethods?: string[];
    }>;
  };

  const modelsMeta: DiscoveredModelMetadata[] = [];
  const availableIds: string[] = [];

  for (const m of json.models || []) {
    const id = String(m.name || '').replace(/^models\//, '').trim();
    if (!id) continue;
    const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
    const supportsChat = methods.includes('generateContent');
    const nonChatSpecialized = /embedding|imagen|veo|aqa|robotics/i.test(id);
    const available = supportsChat && !nonChatSpecialized;
    let unavailableReason: string | undefined;
    if (!supportsChat) {
      unavailableReason = methods.length
        ? `Unsupported for chat completion (supports: ${methods.join(', ')})`
        : 'Does not support generateContent';
    } else if (nonChatSpecialized) {
      unavailableReason = 'Specialized non-coding model (embedding/media)';
    }

    if (available) {
      availableIds.push(id);
    }

    modelsMeta.push({
      id,
      displayName: m.displayName?.trim() || id,
      description: m.description?.trim(),
      inputTokenLimit: typeof m.inputTokenLimit === 'number' ? m.inputTokenLimit : undefined,
      outputTokenLimit: typeof m.outputTokenLimit === 'number' ? m.outputTokenLimit : undefined,
      supportedGenerationMethods: methods,
      available,
      unavailableReason,
    });
  }

  const sortedAvailable = sortDiscoveredModels(availableIds, 'gemini');
  modelsMeta.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    const idxA = sortedAvailable.indexOf(a.id);
    const idxB = sortedAvailable.indexOf(b.id);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    return a.id.localeCompare(b.id);
  });

  return {
    ok: true,
    status: res.status,
    models: sortedAvailable,
    modelsMeta,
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
  const sorted = sortDiscoveredModels(discovered, 'openai');
  return {
    ok: true,
    status: res.status,
    models: sorted,
    modelsMeta: sorted.map((id) => ({ id, displayName: id, available: true })),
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
  const json = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
  const rows = (json.data || []).filter((m) => typeof m.id === 'string' && m.id.trim().length > 0);
  const discovered = rows.map((m) => String(m.id || '').trim());
  const sorted = sortDiscoveredModels(discovered, 'anthropic');
  return {
    ok: true,
    status: res.status,
    models: sorted,
    modelsMeta: sorted.map((id) => {
      const found = rows.find((r) => r.id?.trim() === id);
      return {
        id,
        displayName: found?.display_name?.trim() || id,
        available: true,
      };
    }),
  };
}
