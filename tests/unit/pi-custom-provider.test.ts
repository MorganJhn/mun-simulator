import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createModels } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CANONICAL_REASONING_LEVELS,
  clearCustomProviderProbeCache,
  createCustomOpenAIProvider,
  detectCustomProtocol,
  probeCustomReasoningLevels,
} from '../../packages/providers/src/pi/custom-provider.js';

interface RecordedRequest {
  path: string;
  body: Record<string, unknown>;
}

const servers: ReturnType<typeof createServer>[] = [];

beforeEach(() => clearCustomProviderProbeCache());

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
});

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

async function fakeProvider(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string }> {
  const server = createServer((request, response) => void handler(request, response));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake provider did not bind a TCP port.');
  return { baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

const responseEvents = [
  { type: 'response.created', response: { id: 'resp_test', status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_test', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } },
  { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
];

const chatEvents = [
  { id: 'chatcmpl_test', object: 'chat.completion.chunk', created: 0, model: 'chat-model', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
  { id: 'chatcmpl_test', object: 'chat.completion.chunk', created: 0, model: 'chat-model', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
  { id: 'chatcmpl_test', object: 'chat.completion.chunk', created: 0, model: 'chat-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
];

function writeEventStream(response: ServerResponse, events: readonly Record<string, unknown>[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
}

const keylessModels = () => createModels({
  authContext: { env: async () => undefined, fileExists: async () => false },
});

describe('custom OpenAI-compatible protocol detection', () => {
  it('selects Responses after a minimal successful Responses probe', async () => {
    const requests: RecordedRequest[] = [];
    const { baseUrl } = await fakeProvider(async (request, response) => {
      requests.push({ path: request.url ?? '', body: await readJson(request) });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 'resp_probe', output: [] }));
    });

    const result = await detectCustomProtocol({
      baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
    });

    expect(result).toMatchObject({ protocol: 'openai-responses', cached: false, error: null });
    expect(requests).toEqual([{ path: '/v1/responses', body: {
      model: 'test-model',
      input: 'Reply with one token.',
      max_output_tokens: 1,
    } }]);
  });

  it.each([404, 405, 501])('falls back to Chat Completions after Responses returns %i', async (status) => {
    const requests: RecordedRequest[] = [];
    const { baseUrl } = await fakeProvider(async (request, response) => {
      requests.push({ path: request.url ?? '', body: await readJson(request) });
      response.writeHead(request.url === '/v1/responses' ? status : 200, { 'content-type': 'application/json' });
      response.end('{}');
    });

    const result = await detectCustomProtocol({
      baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
    });

    expect(result).toMatchObject({
      protocol: 'openai-completions',
      cached: false,
      attempts: [
        { protocol: 'openai-responses', status, ok: false },
        { protocol: 'openai-completions', status: 200, ok: true },
      ],
      error: null,
    });
    expect(requests[1]).toEqual({ path: '/v1/chat/completions', body: {
      model: 'test-model',
      messages: [{ role: 'user', content: 'Reply with one token.' }],
      max_tokens: 1,
    } });
  });

  it.each([401, 403, 408, 429, 500, 503])('stops detection after Responses returns %i', async (status) => {
    let requestCount = 0;
    const { baseUrl } = await fakeProvider(async (request, response) => {
      requestCount += 1;
      await readJson(request);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'secret response body marker' }));
    });

    const result = await detectCustomProtocol({
      baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
    });

    expect(requestCount).toBe(1);
    expect(result).toMatchObject({
      protocol: null,
      attempts: [{ protocol: 'openai-responses', status, ok: false }],
      error: { status },
    });
    expect(JSON.stringify(result)).not.toContain('secret response body marker');
  });

  it('reports caller abort without attempting Chat Completions', async () => {
    let requestCount = 0;
    const { baseUrl } = await fakeProvider((_request, response) => {
      requestCount += 1;
      response.end('{}');
    });
    const controller = new AbortController();
    controller.abort();

    const result = await detectCustomProtocol({
      baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
      signal: controller.signal,
    });

    expect(requestCount).toBe(0);
    expect(result).toMatchObject({
      protocol: null,
      attempts: [{ protocol: 'openai-responses', status: null, ok: false }],
      error: { code: 'provider_aborted', status: null },
    });
  });

  it('reports a probe timeout without attempting Chat Completions', async () => {
    let requestCount = 0;
    const { baseUrl } = await fakeProvider(() => {
      requestCount += 1;
      // Keep the connection open until the detector aborts it.
    });

    const result = await detectCustomProtocol({
      baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
      timeoutMs: 20,
    });

    expect(requestCount).toBe(1);
    expect(result).toMatchObject({
      protocol: null,
      attempts: [{ protocol: 'openai-responses', status: null, ok: false }],
      error: { code: 'provider_timeout', status: null },
    });
  });

  it('reports a transport failure without attempting Chat Completions', async () => {
    const result = await detectCustomProtocol({
      baseUrl: 'http://127.0.0.1:1/v1',
      credentialRevision: 'credential-1',
      modelId: 'test-model',
      timeoutMs: 500,
    });

    expect(result).toMatchObject({
      protocol: null,
      attempts: [{ protocol: 'openai-responses', status: null, ok: false }],
      error: { code: 'provider_transport', status: null },
    });
  });

  it('rejects redirects without forwarding credentials', async () => {
    let redirectTargetHits = 0;
    const target = await fakeProvider((_request, response) => {
      redirectTargetHits += 1;
      response.end('{}');
    });
    const redirector = await fakeProvider(async (request, response) => {
      await readJson(request);
      response.writeHead(302, { location: `${target.baseUrl}/responses` });
      response.end();
    });

    const result = await detectCustomProtocol({
      baseUrl: redirector.baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
      apiKey: 'must-not-be-forwarded',
    });

    expect(redirectTargetHits).toBe(0);
    expect(result).toMatchObject({
      protocol: null,
      attempts: [{ protocol: 'openai-responses', status: 302, ok: false }],
      error: { code: 'provider_redirect', status: 302 },
    });
  });

  it('caches a detected protocol by normalized URL, credential revision, model, and Pi version', async () => {
    let requestCount = 0;
    const { baseUrl } = await fakeProvider(async (request, response) => {
      requestCount += 1;
      await readJson(request);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
    const common = { baseUrl, credentialRevision: 'credential-1', modelId: 'test-model' };

    expect((await detectCustomProtocol(common)).cached).toBe(false);
    expect((await detectCustomProtocol({ ...common, baseUrl: `${baseUrl}/` })).cached).toBe(true);
    expect(requestCount).toBe(1);

    await detectCustomProtocol({ ...common, credentialRevision: 'credential-2' });
    await detectCustomProtocol({ ...common, modelId: 'other-model' });
    await detectCustomProtocol({ ...common, piVersion: 'future-pi-version' });
    expect(requestCount).toBe(4);
  });
});

describe('custom OpenAI-compatible Pi provider', () => {
  it('constructs the selected lazy API provider without probing and supports keyless auth', async () => {
    const provider = createCustomOpenAIProvider({
      baseUrl: 'http://127.0.0.1:1/v1/',
      modelId: 'local-model',
      modelName: 'Local model',
      protocol: 'openai-responses',
      reasoningLevels: ['low', 'high'],
    });

    expect(provider).toMatchObject({
      id: 'custom-openai',
      name: 'Custom OpenAI-compatible',
      baseUrl: 'http://127.0.0.1:1/v1',
    });
    expect(provider.getModels()).toEqual([expect.objectContaining({
      id: 'local-model',
      name: 'Local model',
      api: 'openai-responses',
      provider: 'custom-openai',
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: 'low',
        medium: null,
        high: 'high',
        xhigh: null,
        max: null,
      },
    })]);
    await expect(provider.auth.apiKey!.resolve({
      ctx: { env: async () => undefined, fileExists: async () => false },
      signal: new AbortController().signal,
    })).resolves.toEqual({ auth: {}, source: 'keyless' });
  });

  it('refreshes /models explicitly and converts listed models conservatively', async () => {
    let request: { path: string; authorization: string | undefined } | undefined;
    const { baseUrl } = await fakeProvider((incoming, response) => {
      request = { path: incoming.url ?? '', authorization: incoming.headers.authorization };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{
        id: 'listed-model',
        name: 'Listed model',
        context_window: 8_192,
        max_output_tokens: 512,
      }] }));
    });
    const provider = createCustomOpenAIProvider({
      baseUrl,
      modelId: 'selected-model',
      protocol: 'openai-completions',
    });

    await provider.refreshModels!({
      credential: { type: 'api_key', key: 'refresh-key' },
      allowNetwork: true,
      signal: new AbortController().signal,
      publish: async (publication) => {
        publication.update?.();
        return true;
      },
    });

    expect(request).toEqual({ path: '/v1/models', authorization: 'Bearer refresh-key' });
    expect(provider.getModels()).toEqual([
      expect.objectContaining({ id: 'selected-model', api: 'openai-completions' }),
      expect.objectContaining({
        id: 'listed-model',
        name: 'Listed model',
        api: 'openai-completions',
        contextWindow: 8_192,
        maxTokens: 512,
        input: ['text'],
        reasoning: false,
      }),
    ]);
  });

  it('applies detected reasoning levels only to the selected model during /models refresh', async () => {
    const { baseUrl } = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [
        { id: 'selected-model' },
        { id: 'unprobed-model' },
      ] }));
    });
    const provider = createCustomOpenAIProvider({
      baseUrl,
      modelId: 'selected-model',
      protocol: 'openai-responses',
      reasoningLevels: ['low', 'high'],
    });

    await provider.refreshModels!({
      allowNetwork: true,
      signal: new AbortController().signal,
      publish: async (publication) => {
        publication.update?.();
        return true;
      },
    });

    expect(provider.getModels().find((model) => model.id === 'selected-model')).toMatchObject({ reasoning: true });
    expect(provider.getModels().find((model) => model.id === 'unprobed-model')).toMatchObject({ reasoning: false });
    expect(provider.getModels().find((model) => model.id === 'unprobed-model')).not.toHaveProperty('thinkingLevelMap');
  });

  it('normalizes malformed successful /models JSON without exposing its body and retains the baseline catalog', async () => {
    const responseBody = 'secret malformed provider response';
    const { baseUrl } = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(responseBody);
    });
    const provider = createCustomOpenAIProvider({
      baseUrl,
      modelId: 'selected-model',
      protocol: 'openai-responses',
    });
    let caught: unknown;

    try {
      await provider.refreshModels!({
        allowNetwork: true,
        signal: new AbortController().signal,
        publish: async (publication) => {
          publication.update?.();
          return true;
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({
      code: 'provider_invalid_response',
      message: 'Custom provider /models response was not valid JSON.',
    });
    expect(String(caught)).not.toContain(responseBody);
    expect(provider.getModels()).toEqual([expect.objectContaining({ id: 'selected-model' })]);
  });

  it('rejects /models redirects without forwarding credentials', async () => {
    let redirectTargetHits = 0;
    const target = await fakeProvider((_request, response) => {
      redirectTargetHits += 1;
      response.end('{"data":[]}');
    });
    const redirector = await fakeProvider((_request, response) => {
      response.writeHead(307, { location: `${target.baseUrl}/models` });
      response.end();
    });
    const provider = createCustomOpenAIProvider({
      baseUrl: redirector.baseUrl,
      modelId: 'selected-model',
      protocol: 'openai-responses',
    });

    await expect(provider.refreshModels!({
      credential: { type: 'api_key', key: 'must-not-be-forwarded' },
      allowNetwork: true,
      signal: new AbortController().signal,
      publish: async () => true,
    })).rejects.toMatchObject({ code: 'provider_redirect', status: 307 });
    expect(redirectTargetHits).toBe(0);
  });

  it('runs keyless Responses inference through Pi without an Authorization header', async () => {
    let authorization: string | undefined;
    let requestCount = 0;
    const { baseUrl } = await fakeProvider(async (request, response) => {
      requestCount += 1;
      authorization = request.headers.authorization;
      await readJson(request);
      writeEventStream(response, responseEvents);
    });
    const provider = createCustomOpenAIProvider({
      baseUrl,
      modelId: 'responses-model',
      protocol: 'openai-responses',
    });
    const models = keylessModels();
    models.setProvider(provider);

    const result = await models.completeSimple(provider.getModels()[0]!, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Respond.' }], timestamp: 0 }],
    }, { maxTokens: 32 });

    expect(requestCount).toBe(1);
    expect(authorization).toBeUndefined();
    expect(result).toMatchObject({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'ok' }],
    });
  });

  it('preserves a caller Authorization header while later keyless inference sends none', async () => {
    const authorizations: Array<string | undefined> = [];
    const { baseUrl } = await fakeProvider(async (request, response) => {
      authorizations.push(request.headers.authorization);
      await readJson(request);
      writeEventStream(response, responseEvents);
    });
    const provider = createCustomOpenAIProvider({
      baseUrl,
      modelId: 'responses-model',
      protocol: 'openai-responses',
    });
    const models = keylessModels();
    models.setProvider(provider);
    const model = provider.getModels()[0]!;

    const authorized = await models.completeSimple(model, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Respond.' }], timestamp: 0 }],
    }, { headers: { AuThOrIzAtIoN: 'Bearer caller-token' } });
    const keyless = await models.completeSimple(model, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Respond.' }], timestamp: 0 }],
    });

    expect(authorized.stopReason).toBe('stop');
    expect(keyless.stopReason).toBe('stop');
    expect(authorizations).toEqual(['Bearer caller-token', undefined]);
  });

  it.each([
    { name: 'blank Authorization', headers: { Authorization: '   ' }, expected: undefined },
    {
      name: 'blank case-varied duplicates',
      headers: { Authorization: '', authorization: '   ' },
      expected: undefined,
    },
    {
      name: 'a nonblank value before a blank duplicate',
      headers: { Authorization: 'Bearer first-token', authorization: ' ' },
      expected: 'Bearer first-token',
    },
    {
      name: 'a nonblank value after a blank duplicate',
      headers: { Authorization: ' ', authorization: 'Bearer second-token' },
      expected: 'Bearer second-token',
    },
    {
      name: 'case-varied nonblank duplicates',
      headers: { Authorization: 'Bearer first-token', authorization: 'Bearer second-token' },
      expected: 'Bearer second-token',
    },
  ])('normalizes $name before real Pi inference', async ({ headers, expected }) => {
    let authorization: string | undefined;
    const { baseUrl } = await fakeProvider(async (request, response) => {
      authorization = request.headers.authorization;
      await readJson(request);
      writeEventStream(response, responseEvents);
    });
    const provider = createCustomOpenAIProvider({
      baseUrl,
      modelId: 'responses-model',
      protocol: 'openai-responses',
    });
    const result = await provider.streamSimple(provider.getModels()[0]!, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Respond.' }], timestamp: 0 }],
    }, { headers }).result();

    expect(result.stopReason).toBe('stop');
    expect(authorization).toBe(expected);
  });

  it('does not strip caller Authorization that matches the internal keyless sentinel value', async () => {
    const sentinelLookingValue = 'Bearer custom-openai-keyless-runtime';
    let authorization: string | undefined;
    const { baseUrl } = await fakeProvider(async (request, response) => {
      authorization = request.headers.authorization;
      await readJson(request);
      writeEventStream(response, responseEvents);
    });
    const provider = createCustomOpenAIProvider({
      baseUrl,
      modelId: 'responses-model',
      protocol: 'openai-responses',
    });
    const models = keylessModels();
    models.setProvider(provider);

    const result = await models.completeSimple(provider.getModels()[0]!, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Respond.' }], timestamp: 0 }],
    }, { headers: { Authorization: sentinelLookingValue } });

    expect(result.stopReason).toBe('stop');
    expect(authorization).toBe(sentinelLookingValue);
  });

  it('runs keyless Chat inference through Pi with max_tokens and no Authorization header', async () => {
    let authorization: string | undefined;
    let body: Record<string, unknown> | undefined;
    const { baseUrl } = await fakeProvider(async (request, response) => {
      authorization = request.headers.authorization;
      body = await readJson(request);
      writeEventStream(response, chatEvents);
    });
    const provider = createCustomOpenAIProvider({
      baseUrl,
      modelId: 'chat-model',
      protocol: 'openai-completions',
    });
    const models = keylessModels();
    models.setProvider(provider);

    const result = await models.completeSimple(provider.getModels()[0]!, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Respond.' }], timestamp: 0 }],
    }, { maxTokens: 32 });

    expect(authorization).toBeUndefined();
    expect(body).toMatchObject({ model: 'chat-model', max_tokens: 32, stream: true });
    expect(body).not.toHaveProperty('max_completion_tokens');
    expect(result).toMatchObject({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'ok' }],
    });
  });

  it.each(['openai-responses', 'openai-completions'] as const)('rejects %s inference redirects before reaching the target', async (protocol) => {
    let redirectTargetHits = 0;
    const target = await fakeProvider((_request, response) => {
      redirectTargetHits += 1;
      writeEventStream(response, protocol === 'openai-responses' ? responseEvents : chatEvents);
    });
    const redirector = await fakeProvider(async (request, response) => {
      await readJson(request);
      response.writeHead(307, { location: `${target.baseUrl}${protocol === 'openai-responses' ? '/responses' : '/chat/completions'}` });
      response.end();
    });
    const provider = createCustomOpenAIProvider({ baseUrl: redirector.baseUrl, modelId: 'redirect-model', protocol });
    const models = keylessModels();
    models.setProvider(provider);

    const result = await models.completeSimple(provider.getModels()[0]!, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Respond.' }], timestamp: 0 }],
    }, { maxRetries: 0 });

    expect(result).toMatchObject({ stopReason: 'error' });
    expect(redirectTargetHits).toBe(0);
  });
});

describe('custom OpenAI-compatible reasoning probes', () => {
  it('probes all six canonical Responses levels with one-token output and caches deterministic outcomes', async () => {
    const requests: RecordedRequest[] = [];
    const { baseUrl } = await fakeProvider(async (request, response) => {
      const body = await readJson(request);
      requests.push({ path: request.url ?? '', body });
      const level = (body.reasoning as { effort?: unknown } | undefined)?.effort;
      response.writeHead(level === 'low' || level === 'medium' ? 200 : 400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'body must not enter normalized results' }));
    });
    const input = {
      baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
      protocol: 'openai-responses' as const,
    };

    const first = await probeCustomReasoningLevels(input);
    const second = await probeCustomReasoningLevels(input);

    expect(CANONICAL_REASONING_LEVELS).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(first).toMatchObject({ reasoningLevels: ['low', 'medium'], cached: false });
    expect(second).toMatchObject({ reasoningLevels: ['low', 'medium'], cached: true });
    expect(requests).toHaveLength(6);
    expect(requests.map(({ path, body }) => ({
      path,
      level: (body.reasoning as { effort: string }).effort,
      maxOutputTokens: body.max_output_tokens,
    }))).toEqual(CANONICAL_REASONING_LEVELS.map((level) => ({
      path: '/v1/responses',
      level,
      maxOutputTokens: 1,
    })));
    expect(JSON.stringify(first)).not.toContain('body must not enter normalized results');
  });

  it('uses Chat Completions reasoning_effort with one-token output', async () => {
    const requests: RecordedRequest[] = [];
    const { baseUrl } = await fakeProvider(async (request, response) => {
      requests.push({ path: request.url ?? '', body: await readJson(request) });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });

    const result = await probeCustomReasoningLevels({
      baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
      protocol: 'openai-completions',
    });

    expect(result.reasoningLevels).toEqual(CANONICAL_REASONING_LEVELS);
    expect(requests.map(({ path, body }) => ({ path, level: body.reasoning_effort, maxTokens: body.max_tokens })))
      .toEqual(CANONICAL_REASONING_LEVELS.map((level) => ({
        path: '/v1/chat/completions',
        level,
        maxTokens: 1,
      })));
  });

  it('does not cache reasoning results containing a transient outcome', async () => {
    let requestCount = 0;
    const { baseUrl } = await fakeProvider(async (request, response) => {
      requestCount += 1;
      await readJson(request);
      response.writeHead(requestCount % 6 === 1 ? 500 : 400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'transient body' }));
    });
    const input = {
      baseUrl,
      credentialRevision: 'credential-1',
      modelId: 'test-model',
      protocol: 'openai-responses' as const,
    };

    expect((await probeCustomReasoningLevels(input)).cached).toBe(false);
    expect((await probeCustomReasoningLevels(input)).cached).toBe(false);
    expect(requestCount).toBe(12);
  });
});
