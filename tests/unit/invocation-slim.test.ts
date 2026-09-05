import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { parseInvocationTrace } from '../../packages/traces/src/index.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Run-wide record reads must never ship megabyte prompt blobs: on a 2GB
 * box a single 300-step run materializes ~500MB of heap per
 * /invocations or /traces hit and OOMs the API (empty notes/documents
 * everywhere while it is down). The dropped bytes are provably unread —
 * no web/test/server consumer touches them (see invocation-payload audit). */
describe('invocation record slim reads', () => {
  const seedRun = (db: HarnessDatabase, runId: string) => {
    db.db.prepare("INSERT INTO scenario_snapshots(id, scenario_id, content_json, hash, created_at) VALUES(?,?,?,?,?)").run('snap', 't', '{}', 'h', new Date().toISOString());
    db.db.prepare("INSERT INTO runs(id, scenario_snapshot_id, mode, seed, status, phase, step_seq, config_json, state_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(runId, 'snap', 'mock', 's', 'paused', 'gsl', 0, '{}', '{}', new Date().toISOString(), new Date().toISOString());
    db.db.prepare("INSERT INTO run_delegates(id, run_id, country, roster_position) VALUES(?,?,?,?)").run('del_1', runId, 'Testland', 1);
  };
  it('listInvocations omits the megabyte payload_json column', () => {
    const db = new HarnessDatabase(join(mkdtempSync(join(tmpdir(), 'invslim-')), 'db.sqlite'));
    seedRun(db, 'run_x');
    db.db.prepare("INSERT INTO invocations(id,run_id,delegate_id,reason,status,step_attempt_id,activity_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)").run(
      'inv_1', 'run_x', 'del_1', 'research', 'committed', null, null,
      JSON.stringify({ opportunityId: 'opp', messages: [{ role: 'user', content: 'x'.repeat(1_000_000) }] }),
      new Date().toISOString(),
    );
    const rows = db.invocations.listInvocations('run_x') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('payload_json');
    expect(rows[0]).toMatchObject({ id: 'inv_1', reason: 'research' });
  });
  it('traceMessages skips the request parse for envelopes without adapter keys', () => {
    const db = new HarnessDatabase(join(mkdtempSync(join(tmpdir(), 'invslim-')), 'db.sqlite'));
    seedRun(db, 'run_x');
    db.db.prepare("INSERT INTO invocations(id,run_id,delegate_id,reason,status,step_attempt_id,activity_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)").run('inv_1', 'run_x', 'del_1', 'research', 'committed', null, null, '{}', new Date().toISOString());
    db.db.prepare("INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      'pm_1', 'run_x', null, 'inv_1', 0, 'assistant', 'hi', null,
      JSON.stringify({ provider: 'opencode-go', model: { id: 'm' }, payload: { model: 'm', messages: [{ role: 'system', content: 'y'.repeat(1_000_000) }] } }),
      JSON.stringify({ assistant: { reasoning_content: 'r', responseModel: 'm' } }), null, null, 'committed', new Date().toISOString(),
    );
    const rows = db.invocations.traceMessages('run_x') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.raw_request_json).toBeNull();
    const trace = parseInvocationTrace(
      { id: 'inv_1', delegate_id: 'del_1', reason: 'research', status: 'committed', stage: 'committed', step_seq: 0, payload_json: '{}', created_at: new Date().toISOString() } as never,
      rows as never, [], [], [],
    );
    expect(trace.messages[0]).toMatchObject({ reasoning: 'r', model: 'm' });
  });
  it('traceMessages slims raw_request_json to the parsed adapter/model paths', () => {
    const db = new HarnessDatabase(join(mkdtempSync(join(tmpdir(), 'msgslim-')), 'db.sqlite'));
    seedRun(db, 'run_x');
    db.db.prepare("INSERT INTO invocations(id,run_id,delegate_id,reason,status,step_attempt_id,activity_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)").run('inv_1', 'run_x', 'del_1', 'research', 'committed', null, null, '{}', new Date().toISOString());
    db.db.prepare("INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      'pm_1', 'run_x', null, 'inv_1', 0, 'assistant', 'hi', null,
      JSON.stringify({ endpoint: 'https://opencode.ai/zen/go/v1', body: { model: 'm', messages: [{ role: 'system', content: 'y'.repeat(1_000_000) }] } }),
      null, null, null, 'committed', new Date().toISOString(),
    );
    const rows = db.invocations.traceMessages('run_x') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    const slim = JSON.parse(String(rows[0]!.raw_request_json)) as Record<string, unknown>;
    expect(slim.endpoint).toBe('https://opencode.ai/zen/go/v1');
    expect((slim.body as { model: string }).model).toBe('m');
    expect(JSON.stringify(slim).length).toBeLessThan(1000);
  });
  it('traceInvocations keeps only scalars + the nudge window (megabyte prompts never ship)', () => {
    const db = new HarnessDatabase(join(mkdtempSync(join(tmpdir(), 'invslim-')), 'db.sqlite'));
    seedRun(db, 'run_x');
    const nudge = { reason: 'research_depth', text: 'Dig deeper.' };
    db.db.prepare("INSERT INTO invocations(id,run_id,delegate_id,reason,status,step_attempt_id,activity_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)").run(
      'inv_1', 'run_x', 'del_1', 'research', 'committed', null, null,
      JSON.stringify({
        opportunityId: 'opp', continuation: 2, promptTemplateVersion: 'v3', allowedToolNames: ['search'],
        messages: [
          { role: 'system', content: 'x'.repeat(1_000_000) },
          { role: 'user', content: `${'y'.repeat(500_000)} ACTIVITY_NUDGE ${JSON.stringify(nudge)}\n\ntail` },
        ],
      }),
      new Date().toISOString(),
    );
    const rows = db.invocations.traceInvocations('run_x') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    const projected = JSON.parse(String(rows[0]!.payload_json)) as Record<string, unknown>;
    expect(projected).toMatchObject({ opportunityId: 'opp', continuation: 2, promptTemplateVersion: 'v3', allowedToolNames: ['search'] });
    expect(JSON.stringify(projected).length).toBeLessThan(20_000);
    const trace = parseInvocationTrace(rows[0] as never, [], [], [], []);
    expect(trace.nudge).toEqual(nudge);
  });
});
