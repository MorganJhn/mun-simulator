/**
 * Phase 12 §17.3/§17.4: projection scale + export memory bound.
 *
 * §17.3 builds a 50k-event run (10k activity moments) through the projector
 * API and pins STRUCTURAL bounds only — batches applied sum to the event
 * count, catch-up applies exactly the lag, the shadow rebuild folds every
 * event, the flipped generation equals the active generation, and no
 * moment/effect row is left behind. Wall time and batch sizes are recorded
 * informationally, never asserted.
 *
 * §17.4 proves the operator export never buffers the payload: the array
 * APIs are killed with throwing stubs and the export still completes over
 * 50k+ rows, the underlying row iterator yields incrementally, and every
 * runtime event reaches trace.jsonl.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { HarnessDatabase, SqliteRuntimeEventStore } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import type { NewRuntimeEvent } from '../../packages/domain/src/runtime-event.js';

const PROJECTOR = 'committee-stream-v1';
const TOTAL_EVENTS = 50_000;
const MOMENT_EVENTS = 10_000;
const HEARTBEAT_EVENTS = TOTAL_EVENTS - MOMENT_EVENTS;
const PROJECTED_BEFORE_CATCHUP = 40_000;
const PROJECTION_BATCH_SIZE = 500;
// createRun's bootstrap publishes one run.status_changed event, which the
// projector folds into a single control-notice moment.
const BOOTSTRAP_MOMENTS = 1;

/** 10k distinct public proceeding events — each projects to its own moment
 * (keyed by domainEventId) with no foreign-key scaffolding. */
function proceedingEvents(runId: string, count: number): NewRuntimeEvent[] {
  const events: NewRuntimeEvent[] = [];
  for (let i = 1; i <= count; i += 1) {
    events.push({
      runId,
      eventType: 'proceeding.public_event_committed',
      authority: 'authoritative',
      visibility: 'public',
      channel: 'proceeding',
      summary: 'scale proceeding',
      payload: { domainEventId: `domain_scale_${i}`, type: 'scale.proceeding' },
    });
  }
  return events;
}

function heartbeatEvents(runId: string, count: number): NewRuntimeEvent[] {
  const events: NewRuntimeEvent[] = [];
  for (let i = 1; i <= count; i += 1) {
    events.push({
      runId,
      eventType: 'technical.heartbeat',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      status: 'running',
      summary: 'hb',
      payload: { i },
    });
  }
  return events;
}

/** Append 50k runtime events (10k moment-creating) and project 40k of them
 * in bounded batches. Returns the run plus the observed batch stats. */
async function buildProjectionRun(): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string; root: string; appendMs: number; base: number; tail: number }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-proj-scale-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'projection-scale' });
  const eventStore = new SqliteRuntimeEventStore(store.db);
  eventStore.ensureRun(run.id);
  const base = eventStore.latestSequence(run.id);
  const tail = base + TOTAL_EVENTS;

  const appendStart = performance.now();
  const appendChunks = [proceedingEvents(run.id, MOMENT_EVENTS), heartbeatEvents(run.id, HEARTBEAT_EVENTS)];
  for (const chunk of appendChunks) {
    for (let offset = 0; offset < chunk.length; offset += 2_000) eventStore.appendMany(chunk.slice(offset, offset + 2_000));
  }
  const appendMs = performance.now() - appendStart;
  expect(eventStore.latestSequence(run.id)).toBe(tail);

  // Project 40k of the 50k events in bounded batches (the §17.3 catch-up
  // target lags 10k behind).
  const projected = boundedSyncTo(app, run.id, base + PROJECTED_BEFORE_CATCHUP);
  expect(projected.applied).toBe(PROJECTED_BEFORE_CATCHUP);
  expect(projected.complete).toBe(true);
  return { store, app, runId: run.id, root, appendMs, base, tail };
}

/** Loop bounded syncTo calls (maxEvents = the projector's own batch size)
 * until the target is covered. Records elapsed ms and the largest batch. */
function boundedSyncTo(app: HarnessApplication, runId: string, upto: number): { applied: number; complete: boolean; batches: number; maxBatch: number; elapsedMs: number } {
  const start = performance.now();
  let applied = 0;
  let batches = 0;
  let maxBatch = 0;
  let complete = false;
  while (!complete) {
    const step = app.projector.syncTo(runId, upto, { maxEvents: PROJECTION_BATCH_SIZE });
    applied += step.applied;
    batches += 1;
    maxBatch = Math.max(maxBatch, step.applied);
    complete = step.complete;
    expect(step.applied).toBeLessThanOrEqual(PROJECTION_BATCH_SIZE);
    if (step.applied === 0 && !complete) throw new Error('syncTo stalled without progress');
  }
  return { applied, complete, batches, maxBatch, elapsedMs: performance.now() - start };
}

function projectionState(store: HarnessDatabase, runId: string): { g: number; a: number; r: number } {
  const row = store.db.prepare('SELECT projection_generation AS g,active_generation AS a,rebuild_in_progress AS r FROM stream_projection_state WHERE run_id=? AND projector_name=?').get(runId, PROJECTOR) as { g: number; a: number; r: number } | undefined;
  if (!row) throw new Error('Missing projection state');
  return row;
}

function momentGenerations(store: HarnessDatabase, runId: string): number[] {
  const rows = store.db.prepare('SELECT DISTINCT projection_generation AS g FROM stream_moments WHERE run_id=? AND projector_name=?').all(runId, PROJECTOR) as Array<{ g: number }>;
  return rows.map((row) => row.g).sort((x, y) => x - y);
}

function effectCount(store: HarnessDatabase, runId: string): number {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM stream_projection_effects WHERE run_id=? AND projector_name=?').get(runId, PROJECTOR) as { n: number };
  return row.n;
}

function momentCount(store: HarnessDatabase, runId: string): number {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND projector_name=?').get(runId, PROJECTOR) as { n: number };
  return row.n;
}

describe('§17.3 projection at scale: 50k events / 10k moments', () => {
  it('catch-up applies exactly the 10k-event lag; the shadow rebuild folds all 50k with no rows left behind', async () => {
    const { store, app, runId, appendMs, base, tail } = await buildProjectionRun();
    const beforeMoments = momentCount(store, runId);
    expect(beforeMoments).toBe(MOMENT_EVENTS + BOOTSTRAP_MOMENTS);
    expect(effectCount(store, runId)).toBe(base + PROJECTED_BEFORE_CATCHUP);

    // Catch-up of the remaining 10k events, still bounded per batch.
    const catchUp = boundedSyncTo(app, runId, tail);
    expect(catchUp.applied).toBe(TOTAL_EVENTS - PROJECTED_BEFORE_CATCHUP);
    expect(catchUp.maxBatch).toBeLessThanOrEqual(PROJECTION_BATCH_SIZE);
    expect(app.projector.latestProjectedSeq(runId)).toBe(tail);
    expect(momentCount(store, runId)).toBe(MOMENT_EVENTS + BOOTSTRAP_MOMENTS);
    expect(effectCount(store, runId)).toBe(tail);

    // Shadow rebuild over the full history.
    const rebuildStart = performance.now();
    const rebuilt = app.rebuildProjection(runId);
    const rebuildMs = performance.now() - rebuildStart;
    expect(rebuilt.alreadyInProgress).toBe(false);
    expect(rebuilt.appliedEvents).toBe(tail);
    expect(rebuilt.lastStreamSeq).toBe(tail);

    // Final generation == active generation; the superseded generation and
    // its moments are gone; every event maps to exactly one effect. The
    // rebuild's own technical.projection_rebuilt notice is delivered through
    // the broker and applied after the flip, so it carries one extra 'none'
    // effect row.
    expect(projectionState(store, runId)).toMatchObject({ g: 1, a: 1, r: 0 });
    expect(momentGenerations(store, runId)).toEqual([1]);
    expect(momentCount(store, runId)).toBe(MOMENT_EVENTS + BOOTSTRAP_MOMENTS);
    expect(effectCount(store, runId)).toBe(tail + 1);

    // The projection-specific integrity invariants hold after the flip.
    const checks = app.integrity(runId).checks;
    expect(checks).toMatchObject({
      projectionVersionMatches: true,
      projectionRowsNeverRegress: true,
      streamCursorIsMonotonic: true,
    });

    // Informational, never asserted: wall time and batch ceilings.
    console.info(`[§17.3] append 50k events: ${appendMs.toFixed(0)}ms; catch-up 10k: ${catchUp.elapsedMs.toFixed(0)}ms in ${catchUp.batches} batches (max ${catchUp.maxBatch}); rebuild 50k: ${rebuildMs.toFixed(0)}ms`);
    store.close();
  }, 180_000);
});

describe('§17.4 export memory bound over 50k events', () => {
  it('streams the whole export incrementally — array APIs dead, iterator yields row by row, all events land in trace.jsonl', async () => {
    const { store, app, runId, root, tail } = await buildProjectionRun();
    const catchUp = boundedSyncTo(app, runId, tail);
    expect(catchUp.complete).toBe(true);

    // The underlying generator the exporter streams from: an IterableIterator
    // that yields incrementally, starting at the earliest runtime event.
    const iterator = store.iterateTableRows(runId, 'runtimeEvents');
    expect(typeof iterator.next).toBe('function');
    expect(typeof iterator[Symbol.iterator]).toBe('function');
    const first = iterator.next();
    expect(first.done).toBe(false);
    const firstRow = first.value as Record<string, unknown> | undefined;
    expect(firstRow?.stream_seq).toBe(1);
    let iteratorRows = first.done ? 0 : 1;
    for (const row of iterator) {
      void row;
      iteratorRows += 1;
    }
    const eventRows = (store.db.prepare('SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=?').get(runId) as { n: number }).n;
    expect(iteratorRows).toBe(eventRows);
    expect(eventRows).toBeGreaterThanOrEqual(20_000);

    // Kill every materializing array API; a streaming export still succeeds.
    const storeAsAny = store as unknown as { tableRows: unknown; publicEventLines: unknown; votesForRun: unknown; sourceDocuments: unknown };
    const original = {
      tableRows: storeAsAny.tableRows, publicEventLines: storeAsAny.publicEventLines,
      votesForRun: storeAsAny.votesForRun, sourceDocuments: storeAsAny.sourceDocuments,
    };
    const boom = (): never => { throw new Error('createExports must stream rows — the materializing array API was called'); };
    try {
      storeAsAny.tableRows = boom;
      storeAsAny.publicEventLines = boom;
      storeAsAny.votesForRun = boom;
      storeAsAny.sourceDocuments = boom;
      const output = app.createExports(runId, join(root, 'exports'), 'operator_audit');
      const tracePath = join(output.directory, 'trace.jsonl');
      const trace = readFileSync(tracePath, 'utf8');
      const traceLines = trace.split('\n').filter((line) => line.length > 0);
      const runtimeEventRecords = traceLines.filter((line) => line.includes('"runtime_event"')).length;
      expect(runtimeEventRecords).toBe(eventRows);
    } finally {
      storeAsAny.tableRows = original.tableRows;
      storeAsAny.publicEventLines = original.publicEventLines;
      storeAsAny.votesForRun = original.votesForRun;
      storeAsAny.sourceDocuments = original.sourceDocuments;
    }
    store.close();
  }, 180_000);
});
