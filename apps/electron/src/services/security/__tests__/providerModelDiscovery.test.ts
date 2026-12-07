import { beforeEach,describe,expect,it,vi } from 'vitest';
import {
discoverGeminiModels,
discoverGoogleQuotaAndUsage
} from '../providerModelDiscovery';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
});

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = vi.fn((url: string, init?: RequestInit) => handler(url, init)) as any;
}

describe('Gemini model discovery regression', () => {
  it('sorts gemini-3.5-flash-lite first and excludes embedding/media models', async () => {
    mockFetch(() =>
      new Response(
        JSON.stringify({
          models: [
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/imagen-3.0-generate-002', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/veo-2.0-generate-001', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const result = await discoverGeminiModels({ apiKey: 'test-key' });
    expect(result.ok).toBe(true);
    expect(result.models[0]).toBe('gemini-3.5-flash-lite');
    expect(result.models).not.toContain('text-embedding-004');
    expect(result.models).not.toContain('imagen-3.0-generate-002');
    expect(result.models).not.toContain('veo-2.0-generate-001');

    const embedMeta = result.modelsMeta?.find((m) => m.id === 'text-embedding-004');
    expect(embedMeta?.available).toBe(false);
    expect(embedMeta?.unavailableReason).toContain('Unsupported for chat completion');
  });

  it('strips models/ prefix and returns empty when no chat models', async () => {
    mockFetch(() =>
      new Response(
        JSON.stringify({ models: [{ name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const result = await discoverGeminiModels({ apiKey: 'test-key' });
    expect(result.ok).toBe(true);
    expect(result.models).toEqual([]);
    expect(result.modelsMeta?.[0]?.available).toBe(false);
  });

  it('returns error without fabricated fallback model list', async () => {
    mockFetch(() => new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 401, headers: { 'Content-Type': 'application/json' } }));

    const result = await discoverGeminiModels({ apiKey: 'bad-key' });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(401);
    expect(result.models).toEqual([]);
    expect(result.modelsMeta).toBeUndefined();
  });
});

describe('Google quota pagination regression', () => {
  const projectId = 'gcp-test-proj';

  function quotaPage(metrics: any[], nextPageToken?: string) {
    return JSON.stringify({
      metrics,
      nextPageToken,
    });
  }

  it('paginates across multiple quota pages using nextPageToken', async () => {
    const page1Metrics = [
      {
        metric: 'generativelanguage.googleapis.com/generate_content_requests',
        displayName: 'Generate Content Requests',
        unit: '1/min/{project}',
        consumerQuotaLimits: [
          {
            name: 'projects/gcp-test-proj/services/generativelanguage.googleapis.com/consumerQuotaMetrics/requests/limits/%2Fmin%2Fproject',
            unit: '1/min/{project}',
            quotaBuckets: [{ effectiveLimit: '60', defaultLimit: '60' }],
          },
        ],
      },
    ];
    const page2Metrics = [
      {
        metric: 'generativelanguage.googleapis.com/generate_content_input_token',
        displayName: 'Input Tokens',
        unit: '1/min/{project}',
        consumerQuotaLimits: [
          {
            name: 'projects/gcp-test-proj/services/generativelanguage.googleapis.com/consumerQuotaMetrics/tokens/limits/%2Fmin%2Fproject',
            unit: '1/min/{project}',
            quotaBuckets: [{ effectiveLimit: '100000', defaultLimit: '100000' }],
          },
        ],
      },
    ];

    let calls = 0;
    mockFetch((url: string) => {
      calls++;
      if (url.includes('timeSeries')) {
        return new Response(
          JSON.stringify({
            timeSeries: [
              {
                metric: { labels: { quota_metric: 'generativelanguage.googleapis.com/generate_content_requests' } },
                points: [{ value: { int64Value: '12' } }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (calls === 1) {
        return new Response(quotaPage(page1Metrics, 'page-2-token'), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(quotaPage(page2Metrics), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const result = await discoverGoogleQuotaAndUsage({
      accessToken: 'token',
      projectId,
    });

    expect(calls).toBe(3);
    expect(result.syncStatus).toBe('retrieved');
    expect(result.quotaGroups?.length).toBeGreaterThanOrEqual(2);
    const requestGroup = result.quotaGroups?.find((g) => g.metric?.includes('generate_content_requests'));
    const tokenGroup = result.quotaGroups?.find((g) => g.metric?.includes('generate_content_input_token'));
    expect(requestGroup?.limit).toBe(60);
    expect(tokenGroup?.limit).toBe(100000);
  });

  it('excludes bidi_generate_content and create_decision metrics', async () => {
    mockFetch(() =>
      new Response(
        quotaPage([
          {
            metric: 'generativelanguage.googleapis.com/bidi_generate_content',
            displayName: 'Bidi Generate Content',
            unit: '1/min/{project}',
            consumerQuotaLimits: [
              {
                name: 'projects/gcp-test-proj/services/generativelanguage.googleapis.com/consumerQuotaMetrics/bidi/limits/%2Fmin%2Fproject',
                unit: '1/min/{project}',
                quotaBuckets: [{ effectiveLimit: '10', defaultLimit: '10' }],
              },
            ],
          },
          {
            metric: 'generativelanguage.googleapis.com/create_decision',
            displayName: 'Create Decision',
            unit: '1/min/{project}',
            consumerQuotaLimits: [
              {
                name: 'projects/gcp-test-proj/services/generativelanguage.googleapis.com/consumerQuotaMetrics/decision/limits/%2Fmin%2Fproject',
                unit: '1/min/{project}',
                quotaBuckets: [{ effectiveLimit: '5', defaultLimit: '5' }],
              },
            ],
          },
          {
            metric: 'generativelanguage.googleapis.com/generate_content_requests',
            displayName: 'Generate Content Requests',
            unit: '1/min/{project}',
            consumerQuotaLimits: [
              {
                name: 'projects/gcp-test-proj/services/generativelanguage.googleapis.com/consumerQuotaMetrics/requests/limits/%2Fmin%2Fproject',
                unit: '1/min/{project}',
                quotaBuckets: [{ effectiveLimit: '60', defaultLimit: '60' }],
              },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const result = await discoverGoogleQuotaAndUsage({ accessToken: 'token', projectId });
    const metrics = result.quotaGroups?.map((g) => g.metric) ?? [];
    expect(metrics).not.toContain('generativelanguage.googleapis.com/bidi_generate_content');
    expect(metrics).not.toContain('generativelanguage.googleapis.com/create_decision');
    expect(metrics).toContain('generativelanguage.googleapis.com/generate_content_requests');
  });

  it('associates modelIds only when a model dimension is present on the bucket', async () => {
    mockFetch(() =>
      new Response(
        quotaPage([
          {
            metric: 'generativelanguage.googleapis.com/generate_content_requests',
            displayName: 'Generate Content Requests',
            unit: '1/min/{project}',
            consumerQuotaLimits: [
              {
                name: 'projects/gcp-test-proj/services/generativelanguage.googleapis.com/consumerQuotaMetrics/requests/limits/%2Fmin%2Fproject',
                unit: '1/min/{project}',
                quotaBuckets: [
                  {
                    effectiveLimit: '60',
                    defaultLimit: '60',
                    dimensions: { model: 'gemini-2.5-flash', location: 'us-central1' },
                  },
                  {
                    effectiveLimit: '100',
                    defaultLimit: '100',
                    dimensions: { location: 'us-central1' },
                  },
                ],
              },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const result = await discoverGoogleQuotaAndUsage({ accessToken: 'token', projectId });
    const withModel = result.quotaGroups?.find((g) => g.modelIds?.includes('gemini-2.5-flash'));
    const withoutModel = result.quotaGroups?.find((g) => g.modelIds === undefined && g.label.includes('us-central1'));
    expect(withModel).toBeDefined();
    expect(withoutModel).toBeDefined();
  });

  it('returns unavailable when project has no Generative Language quota metrics', async () => {
    mockFetch(() =>
      new Response(JSON.stringify({ metrics: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const result = await discoverGoogleQuotaAndUsage({ accessToken: 'token', projectId });
    expect(result.syncStatus).toBe('unavailable');
    expect(result.quotaGroups).toEqual([]);
    expect(result.summaryText).toContain('No Generative Language quota metrics returned');
  });
});
