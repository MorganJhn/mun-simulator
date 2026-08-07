/**
 * Workspace status label unit tests (corrective revision §7, §11.4): the
 * workspace header status must never contradict the global run status.
 * "running with no active session" is Live · phase — never Paused; "paused
 * with an active session" is Paused · Session — never Live.
 */
import { describe, expect, it } from 'vitest';
import { workspaceStatusLabel } from '../../apps/web/src/view-models/workspace.js';
import type { Run } from '../../apps/web/src/types.js';

function run(status: Run['status'], phase = 'motion_window'): Run {
  return {
    id: 'run_test',
    seed: 'e2e-seed',
    mode: 'mock',
    status,
    phase,
    stepSeq: 13,
    config: { scenarioId: 'paros-2024' },
    createdAt: '2026-08-07T02:00:00.000Z',
    updatedAt: '2026-08-07T02:00:00.000Z',
  } as Run;
}

function state(activeSession: { kind: string } | null, sessionCount = 1) {
  return { activeSession, sessionCount };
}

describe('workspaceStatusLabel (§7)', () => {
  it('no run → no status', () => {
    expect(workspaceStatusLabel(undefined, state(null))).toBeUndefined();
  });

  it('completed → Completed regardless of session', () => {
    expect(workspaceStatusLabel(run('completed'), state(null))).toBe('Completed');
    expect(workspaceStatusLabel(run('completed'), state({ kind: 'moderated_caucus' }))).toBe('Completed');
  });

  it('failed → Failed regardless of session', () => {
    expect(workspaceStatusLabel(run('failed'), state(null))).toBe('Failed');
    expect(workspaceStatusLabel(run('failed'), state({ kind: 'moderated_caucus' }))).toBe('Failed');
  });

  it('paused + active session → Paused · Session N · kind', () => {
    expect(workspaceStatusLabel(run('paused'), state({ kind: 'consultation_of_whole' }, 2))).toBe('Paused · Session 2 · Consultation of the Whole');
  });

  it('paused + no session → Paused · phase label (never invents a session)', () => {
    expect(workspaceStatusLabel(run('paused', 'motion_window'), state(null))).toBe('Paused · Motion window');
  });

  it('running + active session → Live · Session N · kind', () => {
    expect(workspaceStatusLabel(run('running'), state({ kind: 'unmoderated_caucus' }))).toBe('Live · Session 1 · Unmoderated Caucus');
  });

  it('running + no active session must NOT say Paused', () => {
    expect(workspaceStatusLabel(run('running', 'preparation'), state(null))).toBe('Live · Preparation');
    expect(workspaceStatusLabel(run('running'), state(null))).not.toContain('Paused');
  });

  it('humanizes non-session phases', () => {
    expect(workspaceStatusLabel(run('paused', 'motion_ballot'), state(null))).toBe('Paused · Motion ballot');
  });
});
