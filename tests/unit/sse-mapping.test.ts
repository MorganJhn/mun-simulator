/**
 * §remediation S4: the SSE name mapping — every participation lifecycle
 * event (window open, window closed, submission updated) maps to the single
 * `participation.updated` client event the web app subscribes to; unknown
 * runtime events map to null (never forwarded). Stale-echo contract: the
 * client cache refreshes on exactly these names.
 */
import { describe, expect, it } from 'vitest';
import { sseName } from '../../apps/api/src/server.js';

describe('SSE name mapping (§remediation S4)', () => {
  it('maps every participation lifecycle event to participation.updated', () => {
    expect(sseName('delegate.opportunity_opened', {})).toBe('participation.updated');
    expect(sseName('delegate.window_closed', {})).toBe('participation.updated');
    expect(sseName('delegate.submission_updated', {})).toBe('participation.updated');
  });

  it('keeps the established activity/step/control/run mappings', () => {
    expect(sseName('activity.started', {})).toBe('activity.updated');
    expect(sseName('activity.completed', {})).toBe('activity.updated');
    expect(sseName('proceeding.step_committed', {})).toBe('step.committed');
    expect(sseName('run.status_changed', {})).toBe('run.status_changed');
    expect(sseName('control.play_next_requested', {})).toBe('run.control_updated');
    // §corrective F1: trace lifecycle events share one canonical signal.
    expect(sseName('trace.node_added', {})).toBe('trace.updated');
    expect(sseName('trace.node_updated', {})).toBe('trace.updated');
    expect(sseName('trace.node_completed', {})).toBe('trace.updated');
  });

  it('maps committed domain events through the payload type', () => {
    expect(sseName('proceeding.public_event_committed', { type: 'document.presentation_committed' })).toBe('document.updated');
    expect(sseName('proceeding.public_event_committed', { type: 'motion.ordered' })).toBe('motion.updated');
    expect(sseName('proceeding.public_event_committed', { type: 'document.question_answered' })).toBe('document.updated');
    expect(sseName('proceeding.public_event_committed', { type: 'speech.delivered' })).toBeNull();
  });

  it('never forwards unmapped runtime events', () => {
    expect(sseName('some.unknown_event', {})).toBeNull();
  });
});
