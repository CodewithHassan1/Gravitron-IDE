import type {
CloudProviderId,
DiscoveredModelMetadata,
GoogleCloudProjectInfo,
ProviderQuotaGroup,
ProviderUsageSummary,
} from '@ag/protocol';

export interface ModelDiscoveryResult {
  ok: boolean;
  status: number;
  models: string[];
  modelsMeta?: DiscoveredModelMetadata[];
  errorBody?: string;
}

const PREFERRED_GEMINI_ORDER = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.8-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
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
  signal?: AbortSignal,
  endpoints?: {
    resourceManagerBaseUrl?: string;
    serviceUsageBaseUrl?: string;
  }
): Promise<GoogleCloudProjectInfo[]> {
  const crmBase = (endpoints?.resourceManagerBaseUrl || 'https://cloudresourcemanager.googleapis.com').replace(/\/+$/, '');
  const suBase = (endpoints?.serviceUsageBaseUrl || 'https://serviceusage.googleapis.com').replace(/\/+$/, '');
  try {
    const crmRes = await fetch(
      `${crmBase}/v1/projects?filter=lifecycleState%3AACTIVE&pageSize=12`,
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
            `${suBase}/v1/projects/${encodeURIComponent(projectId)}/services?filter=state:ENABLED&pageSize=200`,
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
    const nonChatSpecialized =
      /embedding|imagen|veo|aqa|robotics|audio|music|transcription|transcribe|tts|speech|text-to-speech|speech-to-text|lyria|nano-banana|image/i.test(
        id
      ) ||
      /music generation|text-to-speech|image generation|audio generation|video generation/i.test(
        String(m.description || '')
      );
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

function formatQuotaWindowLabel(unit?: string): string | undefined {
  if (!unit) return undefined;
  if (unit.includes('/min')) return 'Per minute (RPM / TPM)';
  if (unit.includes('/d')) return 'Daily (RPD)';
  if (unit.includes('/h')) return 'Hourly';
  return unit;
}

function computeNextWindowReset(unit?: string): string | undefined {
  const now = new Date();
  if (!unit) return undefined;
  if (unit.includes('/min')) {
    return new Date(Math.ceil((now.getTime() + 1000) / 60_000) * 60_000).toISOString();
  }
  if (unit.includes('/d')) {
    // Google API daily quotas reset at midnight Pacific Time; report UTC midnight UTC+0 next boundary note or omit ambiguous TZ
    const nextUtc = new Date(now);
    nextUtc.setUTCDate(nextUtc.getUTCDate() + 1);
    nextUtc.setUTCHours(8, 0, 0, 0);
    return nextUtc.toISOString();
  }
  return undefined;
}

function parseMonitoringPointValue(pt: any): number | undefined {
  const v = pt?.value;
  if (!v) return undefined;
  if (v.int64Value !== undefined) {
    const n = Number(v.int64Value);
    return Number.isFinite(n) ? n : undefined;
  }
  if (typeof v.doubleValue === 'number' && Number.isFinite(v.doubleValue)) {
    return v.doubleValue;
  }
  return undefined;
}

/**
 * Queries official Google Cloud Service Usage (`consumerQuotaMetrics`) and
 * Cloud Monitoring (`monitoring.googleapis.com/v3/projects/{project}/timeSeries`)
 * for real project quota limits and usage without fabricating numbers.
 */
export async function discoverGoogleQuotaAndUsage(params: {
  accessToken?: string;
  projectId?: string;
  availableModels?: string[];
  serviceUsageBaseUrl?: string;
  monitoringBaseUrl?: string;
  signal?: AbortSignal;
}): Promise<ProviderUsageSummary> {
  const nowMs = Date.now();
  const notExposed = 'Not exposed by Google for external third-party OAuth';

  if (!params.accessToken || !params.projectId?.trim()) {
    return {
      source: 'unavailable',
      syncStatus: 'unavailable',
      lastSyncedAt: nowMs,
      summaryText:
        'Google does not expose consumer Google AI plan quotas (5-hour/weekly windows or AI Credits) to third-party OAuth apps.',
      fiveHourWindowStatus: notExposed,
      weeklyWindowStatus: notExposed,
      aiCreditsStatus: notExposed,
      quotaGroups: [],
    };
  }

  const projectId = params.projectId.trim();
  const suBase = (params.serviceUsageBaseUrl || 'https://serviceusage.googleapis.com').replace(/\/+$/, '');
  const monBase = (params.monitoringBaseUrl || 'https://monitoring.googleapis.com').replace(/\/+$/, '');
  const targetService = 'generativelanguage.googleapis.com';

  let quotaGroups: ProviderQuotaGroup[] = [];
  let suError: string | undefined;

  try {
    let pageToken: string | undefined;
    let pageCount = 0;
    const maxPages = 10;

    do {
      pageCount++;
      if (pageCount > maxPages) break;

      const suUrl = new URL(
        `${suBase}/v1beta1/projects/${encodeURIComponent(projectId)}/services/${targetService}/consumerQuotaMetrics`
      );
      suUrl.searchParams.set('pageSize', '100');
      if (pageToken) suUrl.searchParams.set('pageToken', pageToken);

      const suRes = await fetch(suUrl.toString(), {
        headers: { Authorization: `Bearer ${params.accessToken}` },
        signal: params.signal,
      });

      if (!suRes.ok) {
        const text = await suRes.text().catch(() => '');
        suError = `Service Usage quota lookup returned HTTP ${suRes.status}${text ? `: ${text.slice(0, 120)}` : ''}`;
        break;
      }

      const suJson = (await suRes.json().catch(() => ({}))) as {
        metrics?: Array<{
          metric?: string;
          displayName?: string;
          unit?: string;
          consumerQuotaLimits?: Array<{
            name?: string;
            unit?: string;
            quotaBuckets?: Array<{
              effectiveLimit?: string | number;
              defaultLimit?: string | number;
              dimensions?: Record<string, string>;
            }>;
          }>;
        }>;
        nextPageToken?: string;
      };

      for (const m of suJson.metrics || []) {
        const metricName = String(m.metric || '').trim();
        if (!metricName) continue;

        // Exclude streaming/bidi and decision-oriented metrics that do not apply to standard chat models
        if (/bidi_generate_content|create_decision/i.test(metricName)) continue;

        // Prioritize standard generate_content* request/token metrics (including free_tier / paid_tier variants)
        const isStandardGeneration =
          /generate_content.*(requests|input_token|output_token|token_count|tokens)/i.test(metricName);
        if (!isStandardGeneration && !/tokens|requests/i.test(metricName)) continue;

        const limits = Array.isArray(m.consumerQuotaLimits) ? m.consumerQuotaLimits : [];
        for (const lim of limits) {
          const buckets = Array.isArray(lim.quotaBuckets) ? lim.quotaBuckets : [];
          for (const bucket of buckets) {
            const rawEff = bucket.effectiveLimit ?? bucket.defaultLimit;
            const parsedLimit = rawEff !== undefined ? Number(rawEff) : NaN;
            if (!Number.isFinite(parsedLimit) || parsedLimit < 0) continue;

            const unit = lim.unit || m.unit;
            const dimModel = bucket.dimensions?.model?.trim();
            const dimLoc = bucket.dimensions?.location || bucket.dimensions?.region;
            const labelBase = m.displayName?.trim() || metricName.replace(`${targetService}/`, '');
            const scopeTag = dimModel || (dimLoc ? `${dimLoc}` : 'Shared project quota');

            // Associate model dimension only when the metric data actually carries a model dimension
            const modelIds = dimModel ? [dimModel] : undefined;
            quotaGroups.push({
              id: `${metricName}:${lim.name || unit || ''}:${dimModel || dimLoc || 'global'}`,
              label: `${labelBase} (${scopeTag})`,
              metric: metricName,
              unit,
              windowLabel: formatQuotaWindowLabel(unit),
              limit: parsedLimit,
              resetAt: computeNextWindowReset(unit),
              modelIds,
              source: 'official_api',
            });
          }
        }
      }

      pageToken = suJson.nextPageToken;
    } while (pageToken);

    // Sort: standard generate_content* request/token metrics first, preferring project-wide & coding model dims
    quotaGroups.sort((a, b) => {
      const aStd = /generate_content.*(requests|input_token|output_token|token_count|tokens)/i.test(
        a.metric || ''
      );
      const bStd = /generate_content.*(requests|input_token|output_token|token_count|tokens)/i.test(
        b.metric || ''
      );
      if (aStd !== bStd) return aStd ? -1 : 1;
      const aShared = !a.modelIds || a.modelIds.some((id) => /gemini-(3|2\.5)/i.test(id));
      const bShared = !b.modelIds || b.modelIds.some((id) => /gemini-(3|2\.5)/i.test(id));
      if (aShared !== bShared) return aShared ? -1 : 1;
      return 0;
    });

    quotaGroups = quotaGroups.slice(0, 12);
  } catch (err: any) {
    suError = err?.message || 'Unable to query Google Service Usage quota API';
  }

  // Query official Cloud Monitoring timeSeries for real consumption counts where available
  let retrievedUsageCount = 0;
  let monError: string | undefined;
  if (quotaGroups.length > 0) {
    try {
      const endIso = new Date(nowMs).toISOString();
      const startIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
      const filter = encodeURIComponent(
        `metric.type="serviceruntime.googleapis.com/quota/rate/net_usage" AND resource.type="consumer_quota" AND resource.labels.service="${targetService}"`
      );
      const monUrl = `${monBase}/v3/projects/${encodeURIComponent(projectId)}/timeSeries?filter=${filter}&interval.startTime=${encodeURIComponent(startIso)}&interval.endTime=${encodeURIComponent(endIso)}`;
      const monRes = await fetch(monUrl, {
        headers: { Authorization: `Bearer ${params.accessToken}` },
        signal: params.signal,
      });
      if (!monRes.ok) {
        monError = `Cloud Monitoring returned HTTP ${monRes.status}`;
      } else {
        const monJson = (await monRes.json().catch(() => ({}))) as {
          timeSeries?: Array<{
            metric?: { labels?: Record<string, string> };
            points?: Array<any>;
          }>;
        };
        for (const ts of monJson.timeSeries || []) {
          const tsMetric = ts.metric?.labels?.quota_metric;
          const latestPoint = Array.isArray(ts.points) && ts.points.length > 0 ? ts.points[0] : undefined;
          const usedVal = parseMonitoringPointValue(latestPoint);
          if (!tsMetric || usedVal === undefined) continue;

          for (const g of quotaGroups) {
            if (g.metric === tsMetric && g.limit !== undefined) {
              g.used = (g.used || 0) + usedVal;
              g.remaining = Math.max(0, g.limit - g.used);
              g.remainingPercent =
                g.limit > 0 ? Math.max(0, Math.min(100, Math.round((g.remaining / g.limit) * 100))) : 0;
              g.exhausted = g.remaining <= 0;
              retrievedUsageCount += 1;
            }
          }
        }
      }
    } catch (err: any) {
      monError = err?.message || 'Unable to reach Cloud Monitoring API';
    }
  }

  const reqGroup = quotaGroups.find((g) => /request/i.test(g.metric || g.label));
  const tokGroup = quotaGroups.find((g) => /token/i.test(g.metric || g.label));
  const anyExhausted = quotaGroups.some((g) => g.exhausted);

  if (quotaGroups.length > 0) {
    const syncStatus = anyExhausted
      ? 'exhausted'
      : retrievedUsageCount > 0
        ? 'retrieved'
        : 'partial';
    return {
      source: 'official_api',
      syncStatus,
      lastSyncedAt: nowMs,
      syncError: monError,
      remainingRequests: reqGroup?.remaining,
      remainingTokens: tokGroup?.remaining,
      resetAt: reqGroup?.resetAt || tokGroup?.resetAt,
      summaryText:
        retrievedUsageCount > 0
          ? `Retrieved ${quotaGroups.length} Google Cloud quota limit(s) and live consumption metrics for project '${projectId}'.`
          : `Retrieved ${quotaGroups.length} Google Cloud quota ceiling(s) for project '${projectId}' (${monError ? `${monError}; live usage counter unavailable` : 'live usage counter requires Cloud Monitoring API'}).`,
      fiveHourWindowStatus: notExposed,
      weeklyWindowStatus: notExposed,
      aiCreditsStatus: notExposed,
      quotaGroups,
    };
  }

  return {
    source: 'unavailable',
    syncStatus: 'unavailable',
    lastSyncedAt: nowMs,
    syncError: suError || monError,
    summaryText: suError
      ? `Quota retrieval unavailable for '${projectId}': ${suError}`
      : `No Generative Language quota metrics returned for project '${projectId}'.`,
    fiveHourWindowStatus: notExposed,
    weeklyWindowStatus: notExposed,
    aiCreditsStatus: notExposed,
    quotaGroups: [],
  };
}
