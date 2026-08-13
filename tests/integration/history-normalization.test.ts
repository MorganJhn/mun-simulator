/**
 * §19: active session history normalization.
 *
 * The materialization repair layer must be DEFENSIVE, not the primary
 * mechanism: the batch executor writes balanced assistant+tool pairs and
 * commits them atomically, so newly committed history is balanced by
 * construction. Repairs are counted durably per session (history_repairs)
 * and surfaced through integrity() + diagnostics — a repair against
 * COMMITTED rows is legacy malformed history or an impossible committed
 * invariant violation, and it must never be silently hidden. Staged rows
 * from interrupted attempts are not materialized and never count.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

async function setup(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-history-'));
  const store = new HarnessDatabase(join(root, 'run.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id };
}

/** Materialize a session through the real prompt path; returns repairs. */
function materialize(app: HarnessApplication, runId: string, delegateId: string, phase: 'preparation' | 'conference'): { repairs: number; materialized: number } {
  const info = app.store.activeSessionInfo(runId, delegateId, phase);
  if (!info) return { repairs: 0, materialized: 0 };
  return { repairs: info.historyRepairs, materialized: info.history.length };
}

describe('§19 history normalization', () => {
  it('newly committed tool batches are balanced by construction — no materialization ever repairs them', async () => {
    const { store, app, runId } = await setup('history-balanced');
    // Drive to conference so real tool batches (assistant + tool pairs)
    // are committed on every delegate's session.
    let steps = 0;
    for (;;) {
      const conference = (store.db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE run_id=? AND phase='conference' AND status='active'").get(runId) as { n: number }).n;
      const committedTools = (store.db.prepare("SELECT COUNT(*) AS n FROM provider_messages pm JOIN agent_sessions s ON s.id=pm.session_id WHERE pm.run_id=? AND s.phase='conference' AND pm.role='tool' AND pm.record_state='committed'").get(runId) as { n: number }).n;
      if (conference > 0 && committedTools > 0) break;
      if (steps++ > 140) throw new Error('Conference tool batches never committed.');
      await app.advanceOneStep(runId);
    }
    // Materialize every active session: nothing may be dropped.
    const delegates = store.delegates(runId);
    let sessionsChecked = 0;
    let committedTotal = 0;
    let materializedTotal = 0;
    for (const delegate of delegates) {
      for (const phase of ['preparation', 'conference'] as const) {
        const session = store.activeSessionInfo(runId, delegate.id, phase);
        if (!session) continue;
        sessionsChecked += 1;
        const committed = (store.db.prepare("SELECT COUNT(*) AS n FROM provider_messages WHERE session_id=? AND record_state='committed'").get(session.id) as { n: number }).n;
        expect(session.historyRepairs).toBe(0);
        expect(session.history.length).toBe(committed);
        committedTotal += committed;
        materializedTotal += session.history.length;
      }
    }
    expect(sessionsChecked).toBeGreaterThan(0);
    expect(committedTotal).toBeGreaterThan(0);
    expect(materializedTotal).toBe(committedTotal);
    // Integrity agrees: no session needed repair.
    expect(store.integrity(runId).checks.sessionHistoryNeedsNoRepair).toBe(true);
    expect(app.diagnostics.sessionHistoryRepairs(runId)).toHaveLength(0);
    store.close();
  });

  it('legacy malformed COMMITTED history is repaired visibly — counted, surfaced, never silently hidden', async () => {
    const { store, app, runId } = await setup('history-legacy');
    // One preparation step so a session exists.
    await app.advanceOneStep(runId);
    const delegate = store.delegates(runId)[0]!;
    const branch = store.timelines.activeBranch(runId)!;
    const session = store.activeSessionInfo(runId, delegate.id, 'preparation')!;
    const now = new Date().toISOString();
    // Legacy artifact: a committed assistant message whose tool call was
    // never answered, plus an orphan committed tool message.
    const insert = (id: string, order: number, role: string, content: string, payload: string | null) => {
      store.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, runId, session.id, null, order, role, content, payload, null, null, null, null, 'committed', now);
    };
    insert('pmsg_legacy_unanswered', 2, 'assistant', 'I will search', JSON.stringify({ role: 'assistant', content: 'I will search', toolCalls: [{ id: 'call_orphan_a', name: 'search_sources', arguments: {} }] }));
    insert('pmsg_legacy_orphan_tool', 3, 'tool', '{}', JSON.stringify({ role: 'tool', content: '{}', toolCallId: 'call_never_declared' }));
    void branch;

    // Materialization drops BOTH unpaired entries, counts the repair, and
    // emits a balanced history.
    const before = materialize(app, runId, delegate.id, 'preparation');
    expect(before.repairs).toBe(2);
    const sessionRow = store.db.prepare('SELECT COUNT(*) AS n FROM agent_session_history_repairs WHERE session_id=?').get(session.id) as { n: number };
    expect(sessionRow.n).toBe(2);
    const info = store.activeSessionInfo(runId, delegate.id, 'preparation')!;
    expect(info.history.some((m) => m.role === 'tool' && m.toolCallId === 'call_never_declared')).toBe(false);
    expect(info.history.some((m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.id === 'call_orphan_a'))).toBe(false);

    // The operator can SEE the repair: integrity flips and diagnostics list it.
    expect(store.integrity(runId).checks.sessionHistoryNeedsNoRepair).toBe(false);
    const listed = app.diagnostics.sessionHistoryRepairs(runId);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.sessionId).toBe(session.id);
    expect(listed[0]!.repairs).toBe(2);
    store.close();
  });

  it('drops a tool call whose result is separated by another assistant message', async () => {
    const { store, app, runId } = await setup('history-nonadjacent-tool-result');
    await app.advanceOneStep(runId);
    const delegate = store.delegates(runId)[0]!;
    const session = store.activeSessionInfo(runId, delegate.id, 'preparation')!;
    const now = new Date().toISOString();
    const insert = (id: string, order: number, role: string, payload: Record<string, unknown>) => {
      store.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, runId, session.id, null, order, role, String(payload.content ?? ''), JSON.stringify(payload), null, null, null, null, 'committed', now);
    };
    insert('pmsg_nonadjacent_assistant_a', 2, 'assistant', { role: 'assistant', content: 'First call', toolCalls: [{ id: 'call_a', name: 'search_sources', arguments: {} }] });
    insert('pmsg_nonadjacent_assistant_b', 3, 'assistant', { role: 'assistant', content: 'A later assistant turn' });
    insert('pmsg_nonadjacent_tool_a', 4, 'tool', { role: 'tool', content: '{"ok":true}', toolCallId: 'call_a' });

    const info = store.activeSessionInfo(runId, delegate.id, 'preparation')!;
    const first = info.history.find((message) => message.content === 'First call');
    expect(first?.toolCalls).toBeUndefined();
    expect(info.history.some((message) => message.role === 'tool' && message.toolCallId === 'call_a')).toBe(false);
    expect(info.historyRepairs).toBe(2);
    store.close();
  });

  it('orders one invocation’s assistant call before its persisted tool result even when timestamps arrive inverted', async () => {
    const { store, app, runId } = await setup('history-inverted-timestamps');
    await app.advanceOneStep(runId);
    const delegate = store.delegates(runId)[0]!;
    const session = store.activeSessionInfo(runId, delegate.id, 'preparation')!;
    const base = Date.now();
    const invocationId = 'inv_inverted_timestamp';
    store.db.prepare('INSERT INTO invocations(id,run_id,delegate_id,reason,status,payload_json,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(invocationId, runId, delegate.id, 'preparation_research', 'committed', '{}', new Date(base).toISOString());
    const insert = (id: string, order: number, role: string, payload: Record<string, unknown>, createdAt: string) => {
      store.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, runId, session.id, invocationId, order, role, String(payload.content ?? ''), JSON.stringify(payload), null, null, null, null, 'committed', createdAt);
    };
    // The terminal executor can persist the tool result before the provider
    // response record is stamped. Invocation order remains authoritative.
    insert('pmsg_inverted_tool', 1, 'tool', { role: 'tool', content: '{"ok":true}', toolCallId: 'call_inverted' }, new Date(base).toISOString());
    insert('pmsg_inverted_assistant', 0, 'assistant', { role: 'assistant', content: 'Call the tool', toolCalls: [{ id: 'call_inverted', name: 'search_sources', arguments: {} }] }, new Date(base + 1_000).toISOString());

    const info = store.activeSessionInfo(runId, delegate.id, 'preparation')!;
    const index = info.history.findIndex((message) => message.content === 'Call the tool');
    expect(info.history[index]?.toolCalls?.[0]?.id).toBe('call_inverted');
    expect(info.history[index + 1]).toMatchObject({ role: 'tool', toolCallId: 'call_inverted' });
    expect(info.historyRepairs).toBe(0);
    store.close();
  });

  it('interrupted-attempt STAGED rows are never materialized and never counted as repairs', async () => {
    const { store, app, runId } = await setup('history-staged');
    await app.advanceOneStep(runId);
    const delegate = store.delegates(runId)[0]!;
    const session = store.activeSessionInfo(runId, delegate.id, 'preparation')!;
    const now = new Date().toISOString();
    // An interrupted attempt's partial history: staged assistant + tool
    // rows that were never committed (the attempt was abandoned).
    const insert = (id: string, order: number, role: string, content: string, payload: string | null, state: 'staged' | 'abandoned') => {
      store.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, runId, session.id, null, order, role, content, payload, null, null, null, null, state, now);
    };
    insert('pmsg_staged_unanswered', 2, 'assistant', 'partial batch', JSON.stringify({ role: 'assistant', content: 'partial batch', toolCalls: [{ id: 'call_staged', name: 'search_sources', arguments: {} }] }), 'staged');
    insert('pmsg_staged_orphan_tool', 3, 'tool', '{}', JSON.stringify({ role: 'tool', content: '{}', toolCallId: 'call_staged' }), 'staged');
    insert('pmsg_abandoned_tool', 4, 'tool', '{}', JSON.stringify({ role: 'tool', content: '{}', toolCallId: 'call_abandoned' }), 'abandoned');

    // Normalization never engages: staged/abandoned rows are not part of
    // committed history, so the materialized history is unchanged and the
    // repair counter stays at zero.
    const info = store.activeSessionInfo(runId, delegate.id, 'preparation')!;
    expect(info.historyRepairs).toBe(0);
    expect(info.history.some((m) => m.role === 'tool' && m.toolCallId === 'call_staged')).toBe(false);
    expect(info.history.some((m) => m.role === 'tool' && m.toolCallId === 'call_abandoned')).toBe(false);
    expect(store.integrity(runId).checks.sessionHistoryNeedsNoRepair).toBe(true);
    store.close();
  });
});
