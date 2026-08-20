/**
 * Regression: when a provider returns tool calls that fail batch validation
 * (format_failure), the assistant message is committed but its tool_calls
 * were previously left unpaired — no tool result message was written, so the
 * committed session history was unbalanced and the repair ledger flagged it
 * (`sessionHistoryNeedsNoRepair` = false). The invoke() path must now emit a
 * tool result message echoing the validation error for every rejected call,
 * keeping committed history balanced by construction.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { ProviderInvocationService } from '../../packages/application/src/execution/provider-invocation.js';
import type { ProviderAdapter, ProviderCallResult } from '../../packages/providers/src/index.js';
import type { RuntimeEventService } from '../../packages/application/src/runtime-event-service.js';
import type { TraceLifecycleService } from '../../packages/application/src/execution/trace-lifecycle.js';

/** A provider that returns a real tool name that is NOT in the allowed set. */
function fakeProvider(): ProviderAdapter {
  return {
    id: 'fake',
    async complete(): Promise<ProviderCallResult> {
      return {
        content: 'I will cast a vote.',
        toolCalls: [{ id: 'call_bad', name: 'cast_vote', arguments: {} }],
        rawRequest: {},
        rawResponse: {},
        usage: { inputTokens: 0, outputTokens: 0 },
        finishReason: 'tool_calls',
      };
    },
    async countTokens() { return { tokens: 10, method: 'byte_estimated' }; },
    async probe() { return {}; },
  } as unknown as ProviderAdapter;
}

function stubTrace(): TraceLifecycleService {
  // trace methods are no-ops for this test; invocation never fails without them.
  const noop = () => ({});
  return { emit: noop, invocationNode: noop, childNode: noop, toolCallNodes: new Map(), completeNode: noop, node: noop, takeOrdinal: () => 0 } as unknown as TraceLifecycleService;
}
function stubSpine(): RuntimeEventService {
  return { emit: () => undefined } as unknown as RuntimeEventService;
}

describe('provider-invocation validation echo', () => {
  it('writes a balancing tool result message for a validation-failed tool call', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'mun-invoke-'));
    const store = new HarnessDatabase(join(storeRoot, 'run.sqlite'));
    const exportRoot = mkdtempSync(join(tmpdir(), 'mun-invoke-export-'));
    // Seed a minimal run + active conference session so activeSessionInfo resolves.
    const app = new (await import('../../packages/application/src/index.js')).HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), exportRoot);
    const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'invoke-echo' });
    const delegate = store.delegates(run.id)[0]!;
    const phase = 'preparation';
    const session = store.activeSessionInfo(run.id, delegate.id, phase)!;
    expect(session).toBeTruthy();

    const svc = new ProviderInvocationService(store, stubSpine(), fakeProvider(), stubTrace());
    const links = { attemptId: 'attempt_x', activityId: 'activity_x', invocationId: 'inv_x' };
    let threw = false;
    let err: unknown;
    try {
      await svc.invoke(run, delegate, 'preparation_research', 0, 'opp_x', [], new Set(), ['search_sources'] as never, 60_000, links);
    } catch (e) {
      threw = true;
      err = e;
    }
    expect(threw).toBe(true);

    // The assistant message (order 0) AND the tool result echo (order 1) must
    // both be staged so the committed history stays balanced.
    const rows = store.db.prepare("SELECT role, message_order, normalized_payload_json FROM provider_messages WHERE run_id=? AND session_id=? AND record_state='staged' ORDER BY message_order").all(run.id, session.id) as Array<{ role: string; message_order: number; normalized_payload_json: string | null }>;
    const assistant = rows.find((r) => r.role === 'assistant' && r.message_order === 0);
    const toolEcho = rows.find((r) => r.role === 'tool' && r.message_order === 1);
    expect(assistant, 'assistant message present').toBeTruthy();
    expect(toolEcho, 'tool result echo present (invariant fix)').toBeTruthy();
    // The tool echo must pair with the rejected call id.
    const payload = JSON.parse(toolEcho!.normalized_payload_json!);
    expect(payload.toolCallId).toBe('call_bad');
    expect(payload.content).toMatch(/not available|invalid/i);
    store.close();
  });
});
