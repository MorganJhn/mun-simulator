/**
 * §15.2: the live-envelope cache effects are pure functions over the
 * react-query cache — no DOM, node env. applyMomentBatchToCaches must
 * patch the snapshot page caches (live edge, older pages, moment-by-id)
 * with the exact dedup/replace semantics the SSE wiring relies on;
 * invalidateSignals must apply the INVALIDATIONS table to the right query
 * keys.
 */
import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { applyMomentBatchToCaches, invalidateSignals } from '../../apps/web/src/api/live-cache.js';
import { INVALIDATIONS } from '../../apps/web/src/api/live-signals.js';
import { workspaceKeys, STREAM_PAGE_SIZE } from '../../apps/web/src/api/query-keys.js';
import type { LiveSignal, StreamMoment, StreamSnapshot } from '../../apps/web/src/types.js';

const RUN = 'run_test';

function moment(id: string, firstStreamSeq: number, lastStreamSeq: number, revision: number, extra: Partial<StreamMoment> = {}): StreamMoment {
  return {
    id,
    runId: RUN,
    firstStreamSeq,
    lastStreamSeq,
    revision,
    projectionVersion: 1,
    kind: 'proceeding',
    hierarchyLevel: 'secondary',
    visibility: 'public',
    status: 'completed',
    title: `Moment ${id}`,
    metadata: {},
    startedAt: '2026-08-09T00:00:00.000Z',
    ...extra,
  };
}

function snapshot(moments: StreamMoment[], latestStreamSeq: number, extra: Partial<StreamSnapshot> = {}): StreamSnapshot {
  return {
    runId: RUN,
    total: moments.length,
    latestStreamSeq,
    moments,
    olderCursor: null,
    newerCursor: null,
    hasEarlier: false,
    ...extra,
  };
}

function newClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

describe('applyMomentBatchToCaches (§15.2)', () => {
  it('merges the batch into the live-edge cache: appends new, replaces newer revisions, sorts', () => {
    const client = newClient();
    const m1 = moment('m1', 1, 1, 1);
    const m2 = moment('m2', 2, 2, 1);
    client.setQueryData(workspaceKeys.stream(RUN), snapshot([m1, m2], 2));

    const m2v2 = moment('m2', 2, 2, 2, { title: 'Moment m2 v2' });
    const m3 = moment('m3', 3, 3, 1);
    applyMomentBatchToCaches(client, RUN, [m3, m2v2, m1]); // unsorted batch

    const data = client.getQueryData<StreamSnapshot>(workspaceKeys.stream(RUN));
    expect(data?.moments.map((m) => `${m.id}:${m.revision}`)).toEqual(['m1:1', 'm2:2', 'm3:1']);
    expect(data?.latestStreamSeq).toBe(3);
    expect(data?.moments[1]?.title).toBe('Moment m2 v2');
  });

  it('drops a batch moment whose revision is not newer than the cached one (dedup/replace)', () => {
    const client = newClient();
    const m1 = moment('m1', 1, 1, 2);
    client.setQueryData(workspaceKeys.stream(RUN), snapshot([m1], 1));

    applyMomentBatchToCaches(client, RUN, [moment('m1', 1, 1, 1), moment('m1', 1, 1, 2)]);

    const data = client.getQueryData<StreamSnapshot>(workspaceKeys.stream(RUN));
    expect(data?.moments.map((m) => `${m.id}:${m.revision}`)).toEqual(['m1:2']);
  });

  it('never merges moments older than the live-edge window into the latest page', () => {
    const client = newClient();
    const m10 = moment('m10', 10, 10, 1);
    client.setQueryData(workspaceKeys.stream(RUN), snapshot([m10], 10));

    const older = moment('m5', 5, 5, 1);
    applyMomentBatchToCaches(client, RUN, [older]);

    const data = client.getQueryData<StreamSnapshot>(workspaceKeys.stream(RUN));
    expect(data?.moments.map((m) => m.id)).toEqual(['m10']);
  });

  it('patches older loaded pages by moment id with a revision guard', () => {
    const client = newClient();
    const pageKey = workspaceKeys.streamPage(RUN, null, 'cursor-a', 200);
    const m5 = moment('m5', 5, 5, 1);
    const m7 = moment('m7', 7, 7, 1);
    client.setQueryData(pageKey, snapshot([m5, m7], 7));

    // m5 updated; m7 replayed at the SAME revision (must stay untouched); m9 absent from the page.
    const m5v2 = moment('m5', 5, 5, 2, { title: 'm5 v2' });
    const m9 = moment('m9', 9, 9, 1);
    applyMomentBatchToCaches(client, RUN, [m5v2, moment('m7', 7, 7, 1), m9]);

    const data = client.getQueryData<StreamSnapshot>(pageKey);
    expect(data?.moments.map((m) => `${m.id}:${m.revision}`)).toEqual(['m5:2', 'm7:1']);
    expect(data?.moments[0]?.title).toBe('m5 v2');
  });

  it('applies the NEWEST revision when a batch carries the same moment twice', () => {
    const client = newClient();
    const pageKey = workspaceKeys.streamPage(RUN, null, 'cursor-a', 200);
    client.setQueryData(pageKey, snapshot([moment('m5', 5, 5, 1)], 5));

    applyMomentBatchToCaches(client, RUN, [moment('m5', 5, 5, 2), moment('m5', 5, 5, 3)]);

    const data = client.getQueryData<StreamSnapshot>(pageKey);
    expect(data?.moments.map((m) => `${m.id}:${m.revision}`)).toEqual(['m5:3']);
  });

  it('patches every loaded page and leaves unrelated caches alone', () => {
    const client = newClient();
    const pageA = workspaceKeys.streamPage(RUN, null, 'cursor-a', 200);
    const pageB = workspaceKeys.streamPage(RUN, null, 'cursor-b', 200);
    client.setQueryData(pageA, snapshot([moment('m5', 5, 5, 1)], 5));
    client.setQueryData(pageB, snapshot([moment('m6', 6, 6, 1)], 6));
    client.setQueryData(workspaceKeys.documents(RUN), { docs: true });

    applyMomentBatchToCaches(client, RUN, [moment('m5', 5, 5, 2)]);

    expect(client.getQueryData<StreamSnapshot>(pageA)?.moments[0]?.revision).toBe(2);
    expect(client.getQueryData<StreamSnapshot>(pageB)?.moments[0]?.revision).toBe(1);
    // A page with no matching moment is not rewritten.
    expect(client.getQueryData<StreamSnapshot>(pageB)?.moments[0]?.title).toBe('Moment m6');
    // Non-stream caches are untouched.
    expect(client.getQueryData(workspaceKeys.documents(RUN))).toEqual({ docs: true });
  });

  it('trims the live edge to the newest STREAM_PAGE_SIZE moments (§37/§43.1)', () => {
    const client = newClient();
    // Seed a 100-moment edge, then stream in 300 more across three batches —
    // the edge must never exceed one page and must keep the NEWEST moments.
    const seed = Array.from({ length: 100 }, (_, index) => moment(`m${index + 1}`, index + 1, index + 1, 1));
    client.setQueryData(workspaceKeys.stream(RUN), snapshot(seed, 100));

    const batch = (start: number) =>
      Array.from({ length: 100 }, (_, index) => moment(`m${start + index}`, start + index, start + index, 1));
    applyMomentBatchToCaches(client, RUN, batch(101));
    applyMomentBatchToCaches(client, RUN, batch(201));
    applyMomentBatchToCaches(client, RUN, batch(301));

    const data = client.getQueryData<StreamSnapshot>(workspaceKeys.stream(RUN));
    expect(data?.moments.length).toBeLessThanOrEqual(STREAM_PAGE_SIZE);
    expect(data?.moments.length).toBe(STREAM_PAGE_SIZE);
    // The retained window starts at the largest possible firstStreamSeq
    // (newest page) and ends at the newest moment.
    expect(data?.moments[0]?.firstStreamSeq).toBe(400 - STREAM_PAGE_SIZE + 1);
    expect(data?.moments.at(-1)?.lastStreamSeq).toBe(400);
    expect(data?.latestStreamSeq).toBe(400);

    // The trim keeps the server total untouched (total comes from the
    // snapshot, not from the edge cache).
    expect(data?.total).toBe(100);
  });

  it('still patches revisions inside the trimmed edge and never reinserts evicted moments (§37)', () => {
    const client = newClient();
    const seed = Array.from({ length: 10 }, (_, index) => moment(`m${index + 1}`, index + 1, index + 1, 1));
    client.setQueryData(workspaceKeys.stream(RUN), snapshot(seed, 10));

    // Grow well past the page bound so the edge trims to the newest page.
    const batch = (start: number) =>
      Array.from({ length: 100 }, (_, index) => moment(`m${start + index}`, start + index, start + index, 1));
    applyMomentBatchToCaches(client, RUN, batch(11));
    applyMomentBatchToCaches(client, RUN, batch(111));
    applyMomentBatchToCaches(client, RUN, batch(211));

    const data = client.getQueryData<StreamSnapshot>(workspaceKeys.stream(RUN));
    const oldestSeq = data?.moments[0]?.firstStreamSeq ?? 0;
    expect(oldestSeq).toBeGreaterThan(50);

    // A revision of a moment INSIDE the retained window patches in place.
    const inWindow = moment(`m${oldestSeq + 5}`, oldestSeq + 5, oldestSeq + 5, 2, { title: 'revised in window' });
    applyMomentBatchToCaches(client, RUN, [inWindow]);
    const revised = client.getQueryData<StreamSnapshot>(workspaceKeys.stream(RUN))?.moments.find((m) => m.id === inWindow.id);
    expect(revised?.revision).toBe(2);
    expect(revised?.title).toBe('revised in window');

    // A connect-replay moment OLDER than the retained window never re-enters
    // the live edge (it belongs to loaded historical page caches).
    const evicted = moment('m1', 1, 1, 9);
    applyMomentBatchToCaches(client, RUN, [evicted]);
    const after = client.getQueryData<StreamSnapshot>(workspaceKeys.stream(RUN));
    expect(after?.moments.some((m) => m.id === 'm1')).toBe(false);
    expect(after?.moments.length).toBeLessThanOrEqual(STREAM_PAGE_SIZE);
  });
});

describe('invalidateSignals (§15.2)', () => {
  it('invalidates exactly the INVALIDATIONS keys for each signal kind', () => {
    const client = newClient();
    // Seed EVERY query key the INVALIDATIONS table can produce, so each
    // invalidateQueries call has a real target to mark.
    const allKeys = new Set<string>();
    for (const signal of Object.keys(INVALIDATIONS) as LiveSignal[]) {
      for (const key of INVALIDATIONS[signal](RUN)) allKeys.add(JSON.stringify(key));
    }
    for (const keyText of allKeys) client.setQueryData(JSON.parse(keyText) as readonly unknown[], {});
    expect(client.getQueryCache().getAll().length).toBeGreaterThan(0);

    for (const signal of Object.keys(INVALIDATIONS) as LiveSignal[]) {
      invalidateSignals(client, RUN, [signal]);
      for (const key of INVALIDATIONS[signal](RUN)) {
        const state = client.getQueryState(key);
        expect(state?.isInvalidated, `${signal} should invalidate ${JSON.stringify(key)}`).toBe(true);
      }
    }
  });

  it('leaves unrelated families untouched per signal', () => {
    const client = newClient();
    client.setQueryData(workspaceKeys.documents(RUN), {});
    client.setQueryData(workspaceKeys.control(RUN), {});

    invalidateSignals(client, RUN, ['activity.updated']);

    expect(client.getQueryState(workspaceKeys.documents(RUN))?.isInvalidated).toBe(false);
    expect(client.getQueryState(workspaceKeys.control(RUN))?.isInvalidated).toBe(false);
  });

  it('invalidates nothing for signals with an empty invalidation list', () => {
    const client = newClient();
    client.setQueryData(workspaceKeys.documents(RUN), {});

    invalidateSignals(client, RUN, ['motion.updated']);

    expect(client.getQueryState(workspaceKeys.documents(RUN))?.isInvalidated).toBe(false);
  });
});
