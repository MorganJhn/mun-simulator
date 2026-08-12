import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeGoAdapter } from '../../packages/providers/src/opencode-go.js';
import { ProviderHttpError } from '../../packages/providers/src/http-error.js';
import type { ProviderCallInput } from '../../packages/providers/src/types.js';
import { OpportunityDeadlineExceededError } from '../../packages/domain/src/cancellation.js';

/**
 * §5: the unified provider retry engine — exact attempt counts for every
 * failure class, computed from a single effective budget decided BEFORE the
 * loop, with one backoff (Retry-After / 400 ramp / exponential clamp),
 * deadline clamping, and cancellation. Streaming and non-streaming paths
 * must retry identically.
 */

const adapter = new OpenCodeGoAdapter('test-key', 'https://provider.test/v1', 'test-model');

function baseInput(overrides: Partial<ProviderCallInput> = {}): ProviderCallInput {
  return {
    runSeed: 'seed', delegateId: 'del_0001', country: 'China', reason: 'motion_intent', continuation: 0,
    opportunityId: 'opp_test', signal: new AbortController().signal, deadlineAt: Date.now() + 120_000,
    perRequestTimeoutMs: 60_000, maxAttempts: 3, ...overrides,
  };
}

function jsonResponse(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

const okBody = { choices: [{ message: { content: 'ok', tool_calls: [] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };

function sseResponse(chunks: string[], headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
}

const sseOk = sseResponse([
  'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n',
]);

/** Assert the promise rejects with a ProviderHttpError carrying the status. */
async function expectHttpStatus(promise: Promise<unknown>, status: number): Promise<void> {
  try {
    await promise;
    throw new Error('expected rejection');
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect((error as ProviderHttpError).status).toBe(status);
  }
}

describe('§5 unified provider retry engine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('transient 400s exhaust the EXTENDED budget (base + 2 = 5 attempts), never the base budget', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(400, { error: 'gateway load' }));
    vi.stubGlobal('fetch', fetchMock);
    const promise = adapter.complete(baseInput());
    const assertion = expectHttpStatus(promise, 400);
    // Backoff ramp for the 400 class: 4s, 8s, 12s, 16s between the 5 attempts.
    for (const delay of [4_000, 8_000, 12_000, 16_000]) await vi.advanceTimersByTimeAsync(delay);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('a transient 400 recovers on the next attempt', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(400, { error: 'load' }))
      .mockResolvedValue(jsonResponse(200, okBody));
    vi.stubGlobal('fetch', fetchMock);
    const promise = adapter.complete(baseInput());
    await vi.advanceTimersByTimeAsync(4_000);
    const result = await promise;
    expect(result.content).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403])('configuration rejections (%d) get exactly ONE attempt', async (status) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status, { error: 'auth' }));
    vi.stubGlobal('fetch', fetchMock);
    await expectHttpStatus(adapter.complete(baseInput()), status);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('deterministic 4xx (422) gets exactly ONE attempt', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(422, { error: 'schema' }));
    vi.stubGlobal('fetch', fetchMock);
    await expectHttpStatus(adapter.complete(baseInput()), 422);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('429 retries with an exponential backoff and recovers', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(429, { error: 'rate' }, { 'retry-after': '1' }))
      .mockResolvedValue(jsonResponse(200, okBody));
    vi.stubGlobal('fetch', fetchMock);
    const promise = adapter.complete(baseInput());
    // retry-after: 1s — the second attempt must not fire before it elapses.
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result.content).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('repeated 500s exhaust the BASE budget (3 attempts) with the exponential ramp', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(500, { error: 'boom' }));
    vi.stubGlobal('fetch', fetchMock);
    const promise = adapter.complete(baseInput());
    const assertion = expectHttpStatus(promise, 500);
    for (const delay of [1_000, 2_000]) await vi.advanceTimersByTimeAsync(delay);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('Retry-After is honored and clamped to 60 seconds', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(429, { error: 'rate' }, { 'retry-after': '120' }))
      .mockResolvedValue(jsonResponse(200, okBody));
    vi.stubGlobal('fetch', fetchMock);
    const promise = adapter.complete(baseInput());
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result.content).toBe('ok');
  });

  it('an expired deadline fails BEFORE any request and never retries', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(adapter.complete(baseInput({ deadlineAt: Date.now() - 1 }))).rejects.toBeInstanceOf(OpportunityDeadlineExceededError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancellation aborts the backoff sleep and surfaces the abort reason', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(400, { error: 'load' }));
    vi.stubGlobal('fetch', fetchMock);
    const promise = adapter.complete(baseInput({ signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort(new Error('stop_now'));
    await expect(promise).rejects.toThrow('stop_now');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('transport errors retry to the base budget and classify as provider_transport', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);
    const promise = adapter.complete(baseInput());
    const assertion = expect(promise).rejects.toMatchObject({ code: 'provider_transport' });
    for (const delay of [1_000, 2_000]) await vi.advanceTimersByTimeAsync(delay);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  describe('streaming parity — the streaming path retries identically', () => {
    it('recovers after two transient 400s with the same backoff', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonResponse(400, { error: 'load' }))
        .mockResolvedValueOnce(jsonResponse(400, { error: 'load' }))
        .mockResolvedValue(sseOk);
      vi.stubGlobal('fetch', fetchMock);
      const emitted: string[] = [];
      const promise = adapter.complete(baseInput({ onEvent: (event) => emitted.push(event.content) }));
      for (const delay of [4_000, 8_000]) await vi.advanceTimersByTimeAsync(delay);
      const result = await promise;
      expect(result.content).toBe('Hello world');
      expect(emitted.join('')).toBe('Hello world');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('exhausts the EXTENDED budget (5 attempts) on repeated 400s', async () => {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse(400, { error: 'load' }));
      vi.stubGlobal('fetch', fetchMock);
      const promise = adapter.complete(baseInput({ onEvent: () => {} }));
      const assertion = expectHttpStatus(promise, 400);
      for (const delay of [4_000, 8_000, 12_000, 16_000]) await vi.advanceTimersByTimeAsync(delay);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('401 gets exactly ONE attempt in the streaming path too', async () => {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse(401, { error: 'auth' }));
      vi.stubGlobal('fetch', fetchMock);
      await expectHttpStatus(adapter.complete(baseInput({ onEvent: () => {} })), 401);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
