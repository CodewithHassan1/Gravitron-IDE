import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderFactory } from '../src/factory';
import { cleanSchemaForGemini } from '../src/providers/GeminiProvider';
import { ProviderError, ProviderErrorType } from '../src/errors';
import { AIStreamEventType } from '../src/types';

function createSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('GeminiProvider OAuth Bearer and Vertex AI OAuth support', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
  });

  it('requires OAuth access token when authMode is oauth_bearer or vertex_ai_oauth', () => {
    expect(() =>
      ProviderFactory.createProvider('gemini', { authMode: 'oauth_bearer' })
    ).toThrow(/OAuth access token is missing/i);
    expect(() =>
      ProviderFactory.createProvider('gemini', { authMode: 'vertex_ai_oauth', projectId: 'p1' })
    ).toThrow(/OAuth access token is missing/i);
    expect(() =>
      ProviderFactory.createProvider('gemini', { authMode: 'vertex_ai_oauth', oauthAccessToken: 'tok' })
    ).toThrow(/projectId is required/i);
  });

  it('executes completeChat and embeddings via Google OAuth Bearer without API key', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer ya29.oauth-user-token');
      expect(headers['x-goog-user-project']).toBe('my-gcp-proj');

      if (url.includes(':generateContent')) {
        expect(url).toContain('/v1beta/models/gemini-2.5-flash:generateContent');
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: 'Checked repo ' },
                    {
                      functionCall: { name: 'read_file', args: { path: 'README.md' } },
                      thoughtSignature: 'sig-123',
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes(':embedContent')) {
        return new Response(JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(
        JSON.stringify({ embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    globalThis.fetch = fetchMock as any;

    const provider = ProviderFactory.createProvider('gemini', {
      authMode: 'oauth_bearer',
      oauthAccessToken: 'ya29.oauth-user-token',
      projectId: 'my-gcp-proj',
    });

    const result = await provider.completeChat({
      model: 'models/gemini-2.5-flash',
      messages: [
        { role: 'system', content: 'Be helpful' },
        { role: 'user', content: 'Inspect README' },
      ],
    });

    expect(result.content).toBe('Checked repo ');
    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls?.[0]).toMatchObject({
      name: 'read_file',
      arguments: { path: 'README.md' },
      thoughtSignature: 'sig-123',
    });
    expect(result.usage.totalTokens).toBe(20);

    const emb = await provider.embed('hello');
    expect(emb).toEqual([0.1, 0.2, 0.3]);

    const batchEmb = await provider.embedBatch(['a', 'b']);
    expect(batchEmb).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
  });

  it('streams SSE tool calls via official generativelanguage OAuth and Vertex AI OAuth without private endpoints', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      expect(url).not.toContain('cloudcode-pa');
      expect(url).not.toContain('v1internal');
      const headers = (init?.headers || {}) as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer ya29.oauth-stream-token');
      const body = JSON.parse(String(init?.body || '{}'));
      expect(body.contents).toHaveLength(1);
      expect(body.systemInstruction.parts[0].text).toBe('IDE agent');

      if (url.includes('aiplatform.googleapis.com')) {
        expect(url).toBe(
          'https://us-central1-aiplatform.googleapis.com/v1/projects/vertex-proj-1/locations/us-central1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
        );
      } else {
        expect(headers['x-goog-user-project']).toBe('oauth-proj-1');
        expect(url).toBe(
          'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
        );
      }

      return new Response(
        createSseStream([
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Hello ' }] } }],
          })}\n\n`,
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: 'read_file', args: { path: 'package.json' } }, thoughtSignature: 'ts-9' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    });
    globalThis.fetch = fetchMock as any;

    const oauthProvider = ProviderFactory.createProvider('gemini', {
      authMode: 'oauth_bearer',
      oauthAccessToken: 'ya29.oauth-stream-token',
      projectId: 'oauth-proj-1',
      maxRetries: 0,
    });

    const events: any[] = [];
    for await (const ev of oauthProvider.streamChat({
      model: 'gemini-2.5-flash',
      messages: [
        { role: 'system', content: 'IDE agent' },
        { role: 'user', content: 'Inspect package.json' },
      ],
    })) {
      events.push(ev);
    }

    expect(events.find((e) => e.type === AIStreamEventType.TextDelta)?.content).toBe('Hello ');
    expect(events.find((e) => e.type === AIStreamEventType.ToolCallComplete)?.toolCall).toMatchObject({
      name: 'read_file',
      arguments: { path: 'package.json' },
      thoughtSignature: 'ts-9',
    });
    expect(events.find((e) => e.type === AIStreamEventType.Finish)?.finishReason).toBe('tool_calls');
    expect(events.find((e) => e.type === AIStreamEventType.Usage)?.usage.totalTokens).toBe(9);

    const vertexProvider = ProviderFactory.createProvider('gemini', {
      authMode: 'vertex_ai_oauth',
      oauthAccessToken: 'ya29.oauth-stream-token',
      projectId: 'vertex-proj-1',
      location: 'us-central1',
      maxRetries: 0,
    });
    const vertexEvents: any[] = [];
    for await (const ev of vertexProvider.streamChat({
      model: 'gemini-2.5-flash',
      messages: [
        { role: 'system', content: 'IDE agent' },
        { role: 'user', content: 'Inspect package.json' },
      ],
    })) {
      vertexEvents.push(ev);
    }
    expect(vertexEvents.find((e) => e.type === AIStreamEventType.TextDelta)?.content).toBe('Hello ');
  });

  it('maps 401 and 429 HTTP errors cleanly without silent retries on auth failures', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    ) as any;

    const provider = ProviderFactory.createProvider('gemini', {
      authMode: 'oauth_bearer',
      oauthAccessToken: 'expired-token',
      maxRetries: 2,
    });

    await expect(
      provider.completeChat({
        model: 'gemini-2.5-flash',
        messages: [{ role: 'user', content: 'hi' }],
      })
    ).rejects.toSatisfy((err: ProviderError) => err.errorType === ProviderErrorType.Authentication);

    // Verify 429 RESOURCE_EXHAUSTED parses RetryInfo + QuotaFailure details without fabricating limits
    const noRetryProvider = ProviderFactory.createProvider('gemini', {
      authMode: 'oauth_bearer',
      oauthAccessToken: 'valid-token',
      maxRetries: 0,
    });
    globalThis.fetch = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: 'Quota exceeded for quota metric generate_content_requests',
            status: 'RESOURCE_EXHAUSTED',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [
                  {
                    quotaMetric: 'generativelanguage.googleapis.com/generate_content_requests',
                    quotaId: 'GenerateRequestsPerMinutePerProjectPerModel',
                  },
                ],
              },
              {
                '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                retryDelay: '35s',
              },
            ],
          },
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )
    ) as any;

    await expect(
      noRetryProvider.completeChat({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hi' }],
      })
    ).rejects.toSatisfy(
      (err: ProviderError) =>
        err.errorType === ProviderErrorType.RateLimit &&
        err.quotaDetails?.quotaMetric ===
          'generativelanguage.googleapis.com/generate_content_requests' &&
        err.quotaDetails?.retryAfterSeconds === 35 &&
        Boolean(err.quotaDetails?.resetAt)
    );
  });

  it('strips additionalProperties and unsupported JSON Schema keywords recursively while preserving nested tool declarations', async () => {
    const dirtySchema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'https://gravitron.local/tool.json',
      type: 'object',
      additionalProperties: false,
      $defs: {
        EditItem: {
          type: 'object',
          additionalProperties: false,
          properties: {
            lineRange: {
              type: ['integer', 'null'],
              description: 'Optional starting line',
              default: 1,
            },
            replacement: {
              type: 'string',
              minLength: 1,
              description: 'Replacement text',
            },
          },
          required: ['replacement', 'nonExistentField'],
        },
      },
      properties: {
        path: { type: 'string', description: 'Workspace relative path' },
        edits: {
          type: 'array',
          minItems: 1,
          items: { $ref: '#/$defs/EditItem' },
          description: 'List of edits',
        },
        metadata: {
          type: 'object',
          additionalProperties: { type: 'string' },
          properties: {},
          description: 'Arbitrary record metadata',
        },
        mode: {
          anyOf: [{ type: 'string', enum: ['fast', 'safe'] }, { type: 'null' }],
          description: 'Execution mode',
        },
      },
      required: ['path', 'edits'],
    };

    const cleaned = cleanSchemaForGemini(dirtySchema);
    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain('additionalProperties');
    expect(serialized).not.toContain('$schema');
    expect(serialized).not.toContain('$defs');
    expect(serialized).not.toContain('$id');
    expect(serialized).not.toContain('"default"');

    expect(cleaned.type).toBe('object');
    expect(cleaned.required).toEqual(['path', 'edits']);
    expect(cleaned.properties.path).toEqual({ type: 'string', description: 'Workspace relative path' });
    expect(cleaned.properties.edits.type).toBe('array');
    expect(cleaned.properties.edits.minItems).toBe(1);
    expect(cleaned.properties.edits.items.properties.lineRange).toEqual({
      type: 'integer',
      nullable: true,
      description: 'Optional starting line',
    });
    expect(cleaned.properties.edits.items.properties.replacement).toEqual({
      type: 'string',
      minLength: 1,
      description: 'Replacement text',
    });
    expect(cleaned.properties.edits.items.required).toEqual(['replacement']);
    expect(cleaned.properties.mode).toEqual({
      type: 'string',
      enum: ['fast', 'safe'],
      nullable: true,
      description: 'Execution mode',
    });
    expect(cleaned.properties.metadata).toEqual({
      type: 'object',
      description: 'Arbitrary record metadata',
    });

    // Verify mapped payload sent by streamChat contains multiple cleaned tool declarations
    let capturedBody: any = null;
    globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body || '{}'));
      return new Response(
        createSseStream([
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          })}\n\n`,
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }) as any;

    const provider = ProviderFactory.createProvider('gemini', {
      authMode: 'oauth_bearer',
      oauthAccessToken: 'tok-schema-test',
      projectId: 'proj-schema-test',
    });
    for await (const _ev of provider.streamChat({
      model: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: 'test' }],
      tools: [
        { name: 'read_file', description: 'Read file', inputSchema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } }, required: ['path'] } },
        { name: 'write_file', description: 'Write file', inputSchema: dirtySchema },
      ],
    })) {
      // consume
    }

    const decls = capturedBody.tools[0].functionDeclarations;
    expect(decls).toHaveLength(2);
    expect(JSON.stringify(decls)).not.toContain('additionalProperties');
    expect(decls[0].parameters.required).toEqual(['path']);
    expect(decls[1].parameters.properties.edits.items.required).toEqual(['replacement']);
  });

  it('strips additionalProperties from deeply nested arrays and object $defs while preserving nullable union types and enum', () => {
    const dirty = {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              tags: { type: 'array', items: { type: 'string', minLength: 1 } },
              priority: { type: ['string', 'null'], enum: ['low', 'high', null], nullable: true },
            },
            required: ['tags'],
          },
        },
        mode: { type: 'string', enum: ['read', 'write'], minimum: 1, maximum: 10 },
      },
      required: ['items'],
    };

    const cleaned = cleanSchemaForGemini(dirty);
    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain('additionalProperties');
    expect(serialized).not.toContain('$schema');
    expect(serialized).not.toContain('$defs');
    expect(serialized).not.toContain('$id');
    expect(serialized).not.toContain('"default"');

    expect(cleaned.properties.items.type).toBe('array');
    expect(cleaned.properties.items.items.type).toBe('object');
    expect(cleaned.properties.items.items.properties.tags.type).toBe('array');
    expect(cleaned.properties.items.items.properties.tags.items).toEqual({ type: 'string', minLength: 1 });
    expect(cleaned.properties.items.items.properties.priority).toEqual({
      type: 'string',
      enum: ['low', 'high', 'null'],
      nullable: true,
    });
    expect(cleaned.properties.items.items.required).toEqual(['tags']);
    expect(cleaned.properties.mode).toEqual({ type: 'string', enum: ['read', 'write'], minimum: 1, maximum: 10 });
  });

  it('resolves nested $ref within $defs and strips unresolved references', () => {
    const dirty = {
      type: 'object',
      $defs: {
        Coord: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] },
      },
      properties: {
        start: { $ref: '#/$defs/Coord' },
        end: { $ref: '#/$defs/Missing' },
      },
      required: ['start'],
    };

    const cleaned = cleanSchemaForGemini(dirty);
    expect(JSON.stringify(cleaned)).not.toContain('$defs');
    expect(JSON.stringify(cleaned)).not.toContain('$ref');
    expect(cleaned.properties.start).toEqual({ type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] });
    expect(cleaned.properties.end).toEqual({});
    expect(cleaned.required).toEqual(['start']);
  });
});
