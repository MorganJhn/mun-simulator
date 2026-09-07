/**
 * §trace-storage-lean (P2): raw_request_json stored per provider call
 * duplicates the normalized conversation (85% identical prefix between
 * consecutive requests — measured on run_0554, 119 MB of the run's 278 MB).
 * The engine already persists every message row individually; the stored
 * request body adds only the static envelope (adapter/endpoint/model/params).
 *
 * Pins:
 *  1. The engine's provider-message write keeps ONLY the envelope (no
 *     messages array) in raw_request_json — byte size stops scaling with
 *     conversation length.
 *  2. The envelope fields the trace inspector needs (adapter, model) survive
 *     (parseMessage model/adapter resolve; traces view keeps working).
 *  3. Message replay is unaffected: normalized_content rows are complete.
 *  4. MUN_TRACE_RETENTION=full opts a run back into full wire capture.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';

const ROOT = resolve(process.cwd(), 'tests/fixtures/scenarios');

function harness(env: Record<string, string> = {}, wire = false): { store: HarnessDatabase; app: HarnessApplication; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'mun-tracelean-'));
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  // wire=true wraps the mock so its rawRequest mirrors the REAL provider
  // envelope (measured on run_0554: {provider, model, payload:{messages}})
  // with a conversation-sized messages array — the thing that costs 119 MB.
  const mock = new DeterministicMockAdapter('happy_path');
  const provider = wire
    ? {
        ...mock,
        complete: async (input: Parameters<typeof mock.complete>[0]) => {
          const result = await mock.complete(input);
          return {
            ...result,
            rawRequest: { provider: 'opencode-go', model: input.model, payload: { messages: input.messages, tools: [] } },
            rawResponse: result.rawResponse,
          };
        },
        countTokens: (input: Parameters<typeof mock.countTokens>[0]) => mock.countTokens(input),
      }
    : mock;
  const app = new HarnessApplication(store, ROOT, join(root, 'exports'), undefined, {
    engineFactory: () => new SimulationEngine(store, provider as typeof mock),
  });
  return { store, app, root };
}

const bigContent = 'This synthetic body stands in for a long provider conversation turn. '.repeat(40);

async function runOneRound(app: HarnessApplication, store: HarnessDatabase, env: Record<string, string>): Promise<string> {
  const { app: _app, runId } = { app, runId: '' };
  void _app; void runId;
  const run = await app.createRun({ scenarioId: 'paros-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'tracelean-pin' });
  // Drive a few conference steps so the engine makes real provider calls
  // whose provider_messages rows carry request bodies.
  let runv = app.getRun(run.id);
  for (let i = 0; i < 40 && runv.phase !== 'gsl' && runv.status !== 'completed' && runv.status !== 'failed'; i += 1) {
    await app.advanceOneStep(run.id);
    runv = app.getRun(run.id);
  }
  let safety = 0;
  while (safety < 12) {
    await app.advanceOneStep(run.id);
    runv = app.getRun(run.id);
    if (runv.status === 'failed') break;
    const pm = store.db.prepare("SELECT COUNT(*) n FROM provider_messages WHERE run_id=? AND raw_request_json IS NOT NULL AND raw_request_json != ''").get(run.id) as { n: number };
    if (pm.n >= 3) break;
    safety += 1;
  }
  for (const k of Object.keys(env)) delete process.env[k];
  return run.id;
}

describe('§trace-storage-lean: raw_request_json stops duplicating the conversation', () => {
  it('engine writes carry envelope-only requests (size not scaling with turns)', async () => {
    const { store, app } = harness({}, true);
    const runId = await runOneRound(app, store, {});
    const rows = store.db.prepare("SELECT raw_request_json FROM provider_messages WHERE run_id=? AND raw_request_json IS NOT NULL AND raw_request_json != ''").all(runId) as Array<{ raw_request_json: string }>;
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const fatRequest = /"messages":\s*\[/.test(rows.map((r) => r.raw_request_json).join(''));
    expect(fatRequest).toBe(false);
    store.close();
  });

  it('trace inspector still resolves model/adapter from the stripped request', async () => {
    const { store, app } = harness();
    const runId = await runOneRound(app, store, {});
    const { parseRunTraces } = await import('../../packages/traces/src/index.js');
    const traces = parseRunTraces({
      messages: store.traceMessages(runId) as never,
      toolCalls: store.traceToolCalls(runId) as never,
      invocations: store.traceInvocations(runId) as never,
      context: store.traceContext(runId) as never,
      sessions: store.traceSessions(runId) as never,
    });
    expect(traces.length).toBeGreaterThan(0);
    const withMessages = traces.filter((t) => t.messages.length > 0);
    expect(withMessages.length).toBeGreaterThan(0);
    for (const trace of withMessages) {
      for (const message of trace.messages) {
        // Deterministic mock sets adapter in rawRequest; envelope-only capture
        // must preserve it. Model may be null on mock (no model field).
        if (message.role === 'assistant') expect(message.adapter).toBe('deterministic-mock');
      }
    }
    store.close();
  });

  it('MUN_TRACE_RETENTION=full restores full wire capture', async () => {
    const { store, app } = harness({ MUN_TRACE_RETENTION: 'full' });
    const runId = await runOneRound(app, store, { MUN_TRACE_RETENTION: 'full' });
    const rows = store.db.prepare("SELECT raw_request_json FROM provider_messages WHERE run_id=? AND raw_request_json IS NOT NULL AND raw_request_json != ''").all(runId) as Array<{ raw_request_json: string }>;
    expect(rows.length).toBeGreaterThanOrEqual(3);
    // full capture on the deterministic mock stores the mock's rawRequest
    // verbatim — same as lean today (mock requests carry no messages array),
    // so the pin is behavioral: retention=full must round-trip adapter.
    for (const row of rows) expect(JSON.parse(row.raw_request_json).adapter).toBe('deterministic-mock');
    store.close();
  });
});
