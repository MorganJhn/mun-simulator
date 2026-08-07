/**
 * Unit tests for the motion-window live status derivation
 * (ui-revamp §13.2): the pure view-model summarizes the LATEST motion-window
 * step from committed stream events — submissions, rejected (out-of-order)
 * motions, and ordering settlement — and never fabricates a window where none
 * exists.
 */
import { describe, expect, it } from 'vitest';
import { motionWindowState } from '../../apps/web/src/view-models/motions.js';
import type { TraceEvent } from '../../apps/web/src/types.js';

function evt(step: number, seq: number, type: string, payload: Record<string, unknown> = {}): TraceEvent {
  return {
    id: `evt_${seq}`,
    stepId: `run_x_step_${String(step).padStart(6, '0')}`,
    type,
    content: '',
    visibility: 'public',
    actorId: null,
    payload,
    eventSeq: seq,
    publicSeq: seq,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('motionWindowState', () => {
  it('counts submitted, rejected and valid motions from the latest motion-window step', () => {
    const events = [
      evt(1, 1, 'speech.delivered', { transcript: 'A speech' }),
      evt(2, 2, 'motion.submitted', { motionId: 'm_1' }),
      evt(2, 3, 'motion.submitted', { motionId: 'm_2' }),
      evt(2, 4, 'chair.motion_rejected', { motionId: 'm_3' }),
      evt(2, 5, 'motion.no_action'),
    ];
    expect(motionWindowState(events)).toEqual({ submitted: 3, valid: 2, invalid: 1, ordered: false });
  });

  it('returns undefined for a corpus without any motion-window step', () => {
    expect(motionWindowState([])).toBeUndefined();
    const events = [
      evt(1, 1, 'speech.delivered', { transcript: 'A speech' }),
      evt(2, 2, 'chair.speaker_recognized', { speakerId: 'del_1' }),
      evt(3, 3, 'point.raised', { text: 'Point of order' }),
    ];
    expect(motionWindowState(events)).toBeUndefined();
  });

  it('keeps the validity math at or above zero (rejected-only window)', () => {
    const events = [
      evt(2, 2, 'chair.motion_rejected', { motionId: 'm_1' }),
      evt(2, 3, 'chair.motion_rejected', { motionId: 'm_2' }),
    ];
    expect(motionWindowState(events)).toEqual({ submitted: 2, valid: 0, invalid: 2, ordered: false });
  });

  it('summarizes a window where no delegate raised a motion as zero counts', () => {
    const events = [
      evt(2, 2, 'motion.no_action'),
      evt(2, 3, 'motion.no_action'),
    ];
    expect(motionWindowState(events)).toEqual({ submitted: 0, valid: 0, invalid: 0, ordered: false });
  });

  it('reports ordering complete once chair.motion_order lands after the window step', () => {
    const events = [
      evt(2, 2, 'motion.submitted', { motionId: 'm_1' }),
      evt(2, 3, 'chair.motion_rejected', { motionId: 'm_2' }),
      evt(3, 4, 'chair.motion_order', { motionIds: ['m_1'] }),
    ];
    expect(motionWindowState(events)).toEqual({ submitted: 2, valid: 1, invalid: 1, ordered: true });
  });

  it('accepts motion.ordered as an ordering settlement marker', () => {
    const events = [
      evt(2, 2, 'motion.submitted', { motionId: 'm_1' }),
      evt(3, 3, 'motion.ordered', {}),
    ];
    expect(motionWindowState(events)?.ordered).toBe(true);
  });

  it('still reports a settled past window (historical corpus)', () => {
    const events = [
      evt(2, 2, 'motion.submitted', { motionId: 'm_1' }),
      evt(3, 3, 'chair.motion_order', { motionIds: ['m_1'] }),
      evt(4, 4, 'speech.delivered', { transcript: 'Later speech' }),
    ];
    expect(motionWindowState(events)).toEqual({ submitted: 1, valid: 1, invalid: 0, ordered: true });
  });

  it('supersedes an earlier window when a fresh motion window opens', () => {
    const events = [
      evt(2, 2, 'motion.submitted', { motionId: 'm_1' }),
      evt(3, 3, 'chair.motion_order', { motionIds: ['m_1'] }),
      evt(10, 10, 'motion.submitted', { motionId: 'm_2' }),
      evt(10, 11, 'motion.no_action'),
    ];
    expect(motionWindowState(events)).toEqual({ submitted: 1, valid: 1, invalid: 0, ordered: false });
  });
});
