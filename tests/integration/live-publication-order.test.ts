/**
 * §corrective post-9afd2cc §16: contiguous live publication regression
 * suite.
 *
 * STREAM-2: if N is fanned, every durable event in the local delivery
 * interval below N has already been fanned in order. A post-commit event
 * must force publication of the just-committed durable range first, and
 * catch-up pages the ENTIRE interval (one 1000-row page is not enough).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  HarnessDatabase,
  SqliteRuntimeEventStore,
} from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

async function setup(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-live-order-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(
    store,
    resolve(process.cwd(),'tests/fixtures/scenarios'),
    join(root, 'exports'),
  );
  const run = await app.createRun({
    scenarioId: 'smoke-paros',
    seed,
    mode: 'mock',
    mockProfile: 'happy_path',
  });
  return { store, app, run };
}

describe('contiguous live publication', () => {
  it('does not publish a runtime event from a rolled-back outer transaction', async () => {
    const { store, app, run } = await setup('live-order-rollback');
    const baseline = app.spine.latestSeq(run.id);
    app.spine.seedPublicationCursorAtTail(run.id);
    const seen: number[] = [];
    const off = app.spine.subscribe((event) => {
      if (event.runId === run.id) seen.push(event.streamSeq);
    });

    expect(() => store.transaction(() => {
      app.spine.emit({ runId: run.id, eventType: 'run.status_changed', authority: 'observational', visibility: 'system', channel: 'control', status: 'running', summary: 'must roll back', payload: { from: 'paused', to: 'running' } });
      throw new Error('abort outer transaction');
    })).toThrow('abort outer transaction');

    expect(app.spine.latestSeq(run.id)).toBe(baseline);
    expect(seen).toEqual([]);
    off();
    app.close();
    store.close();
  });

  it('publishes direct durable gaps before a later emitted event', async () => {
    const { store, app, run } = await setup('live-order-gap');
    const baseline = app.spine.latestSeq(run.id);

    app.spine.seedPublicationCursorAtTail(run.id);

    const seen: number[] = [];
    const off = app.spine.subscribe((event) => {
      if (event.runId === run.id) seen.push(event.streamSeq);
    });

    const directStore = new SqliteRuntimeEventStore(store.db);

    const first = directStore.append({
      runId: run.id,
      eventType: 'run.status_changed',
      authority: 'observational',
      visibility: 'system',
      channel: 'control',
      status: 'running',
      summary: 'first direct',
      payload: { from: 'paused', to: 'running' },
    });

    const second = directStore.append({
      runId: run.id,
      eventType: 'run.status_changed',
      authority: 'observational',
      visibility: 'system',
      channel: 'control',
      status: 'running',
      summary: 'second direct',
      payload: { from: 'running', to: 'running' },
    });

    const later = app.spine.emit({
      runId: run.id,
      eventType: 'run.status_changed',
      authority: 'observational',
      visibility: 'system',
      channel: 'control',
      status: 'running',
      summary: 'later emitted',
      payload: { from: 'running', to: 'running' },
    });

    expect(first.streamSeq).toBe(baseline + 1);
    expect(second.streamSeq).toBe(baseline + 2);
    expect(later.streamSeq).toBe(baseline + 3);
    expect(seen).toEqual([baseline + 1, baseline + 2, baseline + 3]);

    off();
    app.close();
    store.close();
  });

  it('catchUpFrom pages past 1000 durable events', async () => {
    const { store, app, run } = await setup('live-order-page');
    app.spine.seedPublicationCursorAtTail(run.id);
    const baseline = app.spine.latestSeq(run.id);
    const directStore = new SqliteRuntimeEventStore(store.db);

    for (let index = 0; index < 2505; index += 1) {
      directStore.append({
        runId: run.id,
        eventType: 'run.status_changed',
        authority: 'observational',
        visibility: 'system',
        channel: 'control',
        status: 'running',
        summary: `event ${index}`,
        payload: { index },
      });
    }

    const seen: number[] = [];
    const off = app.spine.subscribe((event) => {
      if (event.runId === run.id) seen.push(event.streamSeq);
    });

    app.spine.catchUpFrom(run.id);

    expect(seen).toHaveLength(2505);
    expect(seen[0]).toBe(baseline + 1);
    expect(seen.at(-1)).toBe(baseline + 2505);

    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index]).toBe(seen[index - 1]! + 1);
    }

    off();
    app.close();
    store.close();
  });
});
