/**
 * Phase 2: runtime event spine (revision directive §10, §23.2 SSE resume).
 *
 * - a committed step appends authoritative runtime events in the same
 *   transaction as the step itself (§9.7)
 * - control requests and run status changes emit control events
 * - SSE resumption with Last-Event-ID replays every later event exactly once,
 *   ordered by stream_seq
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'runtime-spine-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-spine-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'spine' });
  return { store, app, run };
}

function committedEvents(store: HarnessDatabase, runId: string) {
  return store.db.prepare("SELECT stream_seq,event_type,authority,channel,visibility,payload_json FROM runtime_events WHERE run_id=? ORDER BY stream_seq").all(runId) as Array<{ stream_seq: number; event_type: string; authority: string; channel: string; visibility: string; payload_json: string }>;
}

describe('runtime event spine', () => {
  it('writes authoritative events in the same transaction as the committed step', async () => {
    const { store, app, run } = await setup();
    // Drive until at least one public event has been committed (steps 1-3 are
    // system-only preparation commits).
    let guard = 0;
    while (store.events(run.id, 'public').length === 0 && guard < 10) {
      await app.executeCommand(run.id, `spine-step-${guard}`, 'advance_one_step');
      guard += 1;
    }
    expect(store.events(run.id, 'public').length).toBeGreaterThan(0);
    const events = committedEvents(store, run.id);
    const types = events.map((item) => item.event_type);
    // create -> status_changed, then a control event before every step.
    expect(types[0]).toBe('run.status_changed');
    expect(types.filter((item) => item === 'control.play_next_requested').length).toBeGreaterThan(0);
    const commitBlocks: Array<Array<{ stream_seq: number; event_type: string }>> = [];
    let current: Array<{ stream_seq: number; event_type: string }> = [];
    for (const item of events) {
      if (item.event_type === 'proceeding.step_committed') { current.push(item); commitBlocks.push(current); current = []; }
      else if (item.event_type.startsWith('proceeding.')) current.push(item);
    }
    expect(commitBlocks.length).toBeGreaterThanOrEqual(2);
    for (const block of commitBlocks) {
      const typesInBlock = block.map((item) => item.event_type);
      expect(typesInBlock.at(-1)).toBe('proceeding.step_committed');
      const phaseIndex = typesInBlock.indexOf('proceeding.phase_changed');
      expect(phaseIndex).toBeGreaterThanOrEqual(0);
      expect(phaseIndex).toBeLessThan(block.length - 1);
    }
    for (const item of events) {
      expect(item.authority).toBe(item.event_type.startsWith('proceeding.') || item.event_type === 'step_attempt.committed' || item.event_type === 'artifact.write_committed' ? 'authoritative' : 'observational');
      if (item.event_type.startsWith('proceeding.')) expect(item.channel).toBe('proceeding');
      else if (item.event_type.startsWith('control.') || item.event_type === 'run.status_changed') expect(item.channel).toBe('control');
    }
    // Stream sequence is contiguous and starts at 1.
    expect(events.map((item) => item.stream_seq)).toEqual(events.map((_, index) => index + 1));
    // The latest step record carries the range and hashes.
    const step = store.db.prepare('SELECT first_stream_seq,last_stream_seq,phase_before,phase_after,state_after_hash,effects_json FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(run.id) as { first_stream_seq: number; last_stream_seq: number; phase_before: string; phase_after: string; state_after_hash: string; effects_json: string };
    const lastBlock = commitBlocks.at(-1)!;
    expect(step.first_stream_seq).toBe(lastBlock[0]!.stream_seq);
    expect(step.last_stream_seq).toBe(lastBlock.at(-1)!.stream_seq);
    expect(step.state_after_hash).toMatch(/^[a-f0-9]{64}$/);
    // Public trace events map 1:1 to public_event_committed events in order.
    const publicTrace = store.events(run.id, 'public');
    const committed = events.filter((item) => item.event_type === 'proceeding.public_event_committed');
    expect(committed).toHaveLength(publicTrace.length);
    committed.forEach((item, index) => {
      const payload = JSON.parse(item.payload_json) as { domainEventId: string; type: string };
      expect(payload.type).toBe(publicTrace[index]!.type);
      expect(payload.domainEventId).toBe(publicTrace[index]!.id);
    });
    store.close();
  });

  it('emits control and status events for commands', async () => {
    const { store, app, run } = await setup();
    await app.executeCommand(run.id, 'pause-cmd', 'pause');
    const events = committedEvents(store, run.id);
    expect(events.some((item) => item.event_type === 'control.pause_after_step_requested')).toBe(true);
    expect(events.some((item) => item.event_type === 'run.status_changed' && JSON.parse(item.payload_json).to === 'paused')).toBe(true);
    store.close();
  });

  it('resumes an SSE connection without missing or duplicating events', async () => {
    const { app, run } = await setup();
    await app.executeCommand(run.id, 'sse-step', 'advance_one_step');
    const latest = app.spine.latestSeq(run.id);
    expect(latest).toBeGreaterThanOrEqual(4);
    const server = buildServer(app);
    await server.listen({ host: '127.0.0.1', port: 0 });
    const address = server.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;

    const readSse = async (after: number, expected: number): Promise<Array<{ id: number; type: string }>> => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await fetch(`${base}/api/v2/runs/${run.id}/live?after=${after}`, { headers: { 'X-MUN-View': 'omniscient', authorization: `Bearer ${OPERATOR_TOKEN}` }, signal: controller.signal });
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const seen: Array<{ id: number; type: string }> = [];
        while (seen.length < expected) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const idLine = block.split('\n').find((line) => line.startsWith('id: '));
            const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
            if (idLine && dataLine) {
              const envelope = JSON.parse(dataLine.slice(6)) as { streamSeq: number; runtimeEvent: { eventType: string } };
              seen.push({ id: envelope.streamSeq, type: envelope.runtimeEvent.eventType });
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
        controller.abort();
        return seen;
      } finally {
        clearTimeout(timeout);
      }
    };

    // Connect after seq 1: every later event must appear exactly once, in order.
    const resumed = await readSse(1, latest - 1);
    expect(resumed.map((item) => item.id)).toEqual(Array.from({ length: latest - 1 }, (_, index) => index + 2));
    const names = new Set(resumed.map((item) => item.type));
    expect(names).toContain('proceeding.step_committed');
    expect(names).toContain('step_attempt.started');
    expect(names).toContain('activity.scheduled');
    await server.close();
    app.store.close();
  });
});
