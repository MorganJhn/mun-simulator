/**
 * §43.4: client scaling guards for the bounded web runtime.
 *
 * (a) The proceedings view model must build and flatten a ~3000-moment
 *     stream with bounded time/memory — the composition stays finite and
 *     correct, and full-detail bundles are TOOL-LESS by default (§38/§39:
 *     tool/reasoning rows come from the focused per-activity trace of
 *     EXPANDED activities only, never from run-wide arrays).
 * (b) The pure windowing helper (visibleRange) keeps the mounted row window
 *     far below the total row count with overscan — the virtualization
 *     contract behind "large proceedings never mounts thousands of DOM
 *     nodes".
 */
import { describe, expect, it } from 'vitest';
import { buildProceedings, countProceedingsRows } from '../../apps/web/src/view-models/proceedings.js';
import { flattenProceedings } from '../../apps/web/src/components/workspace/ProceedingsStream.js';
import { visibleRange } from '../../apps/web/src/view-models/virtualWindow.js';
import type { Delegate, StreamMoment } from '../../apps/web/src/types.js';

const DELEGATES: Delegate[] = [
  { id: 'del_france', country: 'France', rosterPosition: 1, speakingCount: 2 },
  { id: 'del_india', country: 'India', rosterPosition: 2, speakingCount: 3 },
  { id: 'del_brazil', country: 'Brazil', rosterPosition: 3, speakingCount: 1 },
];

let seq = 0;

/** One materialized moment — the projection shape (metadata carries stepSeq,
 * committedStepId, type/payload for proceedings). */
function moment(kind: StreamMoment['kind'], step: number, overrides: Partial<StreamMoment> = {}): StreamMoment {
  seq += 1;
  const baseMeta = {
    stepSeq: step,
    committedStepId: `run_x_step_${String(step).padStart(6, '0')}`,
    type: overrides.title ?? 'moment',
    eventId: `evt_${seq}`,
    occurredAt: '2026-01-01T00:00:00.000Z',
    actorId: null,
    content: '',
    payload: {},
  };
  const mergedMeta = { ...baseMeta, ...(overrides.metadata) };
  const { metadata: _ignored, ...rest } = overrides;
  return {
    id: `m_${seq}`,
    runId: 'run_x',
    firstStreamSeq: seq,
    lastStreamSeq: seq,
    revision: 1,
    projectionVersion: 4,
    kind,
    hierarchyLevel: 'primary',
    visibility: 'public',
    status: 'completed',
    title: overrides.title ?? 'moment',
    metadata: mergedMeta,
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:00.000Z',
    ...rest,
  };
}

/** ~3000 synthetic moments across 300 committed steps: a stream larger than
 * any real run, exercising the view model at scale. */
function buildLargeStream(stepCount = 300): StreamMoment[] {
  const moments: StreamMoment[] = [];
  for (let step = 1; step <= stepCount; step += 1) {
    moments.push(moment('step_boundary', step, {
      title: 'Step committed',
      summary: `phase speaker_flow`,
      metadata: { stepSeq: step, committedStepId: `run_x_step_${String(step).padStart(6, '0')}`, phaseAfter: 'speaker_flow', type: 'speech.window_opened' },
    }));
    for (let s = 0; s < 3; s += 1) {
      moments.push(moment('proceeding', step, {
        title: 'speech.delivered',
        metadata: { stepSeq: step, committedStepId: `run_x_step_${String(step).padStart(6, '0')}`, type: 'speech.delivered', eventId: `evt_speech_${step}_${s}`, actorId: 'del_france', content: `Speech ${step}.${s}`, payload: {} },
      }));
    }
    for (let a = 0; a < 4; a += 1) {
      moments.push(moment('activity', step, {
        title: 'research',
        status: 'completed',
        actorId: 'del_india',
        activityId: `act_${step}_${a}`,
        startedAt: '2026-01-01T00:00:00.000Z',
        completedAt: '2026-01-01T00:00:01.000Z',
        metadata: { stepSeq: step, committedStepId: `run_x_step_${String(step).padStart(6, '0')}` },
      }));
    }
    moments.push(moment('control_notice', step, {
      title: 'control.play_next_requested',
      metadata: { stepSeq: step, committedStepId: `run_x_step_${String(step).padStart(6, '0')}`, action: 'play_next' },
    }));
    moments.push(moment('listener_cluster', step, {
      title: 'listeners',
      metadata: {
        stepSeq: step,
        committedStepId: `run_x_step_${String(step).padStart(6, '0')}`,
        // Distinct listener activity ids — listeners are OTHER delegates'
        // in-flight activities, never the same ids as this step's bundles
        // (ambient rows are keyed amb-<activityId> like bundles).
        listenerActivityIds: [`lst_${step}_0`, `lst_${step}_1`, `lst_${step}_2`],
        listenerActorIds: ['del_france', 'del_india', 'del_brazil'],
        listenerStatuses: { [`lst_${step}_0`]: 'running', [`lst_${step}_1`]: 'completed', [`lst_${step}_2`]: 'completed' },
      },
    }));
  }
  return moments;
}

describe('large view model (§43.4a)', () => {
  it('builds and flattens a ~3000-moment stream with finite, correct row counts', () => {
    const moments = buildLargeStream();
    expect(moments.length).toBe(3000);

    const stepsVm = buildProceedings({ moments, delegates: DELEGATES });
    expect(stepsVm.length).toBe(300);
    const timelineTotal = countProceedingsRows(stepsVm);
    expect(Number.isFinite(timelineTotal)).toBe(true);
    expect(timelineTotal).toBeGreaterThan(2000);

    const rows = flattenProceedings(stepsVm, 'full-detail');
    expect(Number.isFinite(rows.length)).toBe(true);
    // 300 step headers + every timeline row the flattener emits.
    expect(rows.length).toBeGreaterThan(300);
    // Flat row keys must be unique across the whole stream — duplicate keys
    // would break roving focus / search / virtualization identity.
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    // Every row carries its step, and the stream keeps chronological order.
    const steps = rows.map((row) => row.step);
    expect(Math.min(...steps)).toBe(1);
    expect(Math.max(...steps)).toBe(300);

    // §38/§39: bundles are tool-less by default — full-detail emits NO tool
    // or reasoning rows unless the focused per-activity enrichment added
    // them. The run-wide record layer never feeds this list.
    expect(rows.filter((row) => row.kind === 'tool' || row.kind === 'reasoning')).toEqual([]);
  });

  it('story density hides private rows; story-plus-activity and full-detail differ only by trace rows', () => {
    const stepsVm = buildProceedings({ moments: buildLargeStream(), delegates: DELEGATES });
    const story = flattenProceedings(stepsVm, 'story');
    const withBundles = flattenProceedings(stepsVm, 'story-plus-activity');
    const fullDetail = flattenProceedings(stepsVm, 'full-detail');

    // story: headers + public rows only.
    expect(story.length).toBeGreaterThan(300);
    expect(story.some((row) => row.kind === 'bundle' || row.kind === 'ambient')).toBe(false);
    // Unenriched bundles: story-plus-activity and full-detail are identical
    // (no trace rows exist to add).
    expect(withBundles.some((row) => row.kind === 'bundle')).toBe(true);
    expect(withBundles.some((row) => row.kind === 'ambient')).toBe(true);
    expect(fullDetail.length).toBe(withBundles.length);
  });
});

describe('visibleRange windowing (§43.4b)', () => {
  it('keeps the mounted window far below the total row count with overscan', () => {
    const rowCount = 3000;
    const viewport = 800;
    const estimate = 96;
    const overscan = 12;

    const mid = visibleRange(rowCount, 40_000, viewport, estimate, overscan);
    expect(mid.end - mid.start + 1).toBeLessThan(100);
    expect(mid.end - mid.start + 1).toBeGreaterThan(0);
    // The window sits where the scroll offset points, not at the list edges.
    expect(mid.start).toBeGreaterThan(100);
    expect(mid.end).toBeLessThan(2900);

    const top = visibleRange(rowCount, 0, viewport, estimate, overscan);
    expect(top.start).toBe(0);
    expect(top.end).toBeLessThan(50);

    const bottom = visibleRange(rowCount, 3000 * estimate, viewport, estimate, overscan);
    expect(bottom.end).toBe(rowCount - 1);
    expect(bottom.start).toBeGreaterThan(2900);

    // Window size is bounded by (viewport/estimate) + 2×overscan, NOT by the
    // row count — the bounded-mount guarantee.
    const windowSize = mid.end - mid.start + 1;
    expect(windowSize).toBeLessThanOrEqual(Math.ceil(viewport / estimate) + 2 * overscan + 1);
    expect(windowSize).toBeLessThan(rowCount / 20);
  });

  it('clamps degenerate inputs', () => {
    expect(visibleRange(0, 0, 800, 96, 12)).toEqual({ start: 0, end: -1 });
    const preLayout = visibleRange(500, 0, 0, 96, 12);
    expect(preLayout.end - preLayout.start + 1).toBeLessThanOrEqual(24);
    const small = visibleRange(5, 0, 800, 96, 12);
    expect(small).toEqual({ start: 0, end: 4 });
  });
});
