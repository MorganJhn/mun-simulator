import { describe, expect, it } from 'vitest';
import { assertTransition } from '../../packages/domain/src/procedure.js';
import type { ProceduralPhase } from '../../packages/contracts/src/index.js';

describe('procedure transitions', () => {
  it('allows session execution to self-advance, return to motions, or complete', () => {
    expect(() => assertTransition('session_execution', 'session_execution')).not.toThrow();
    expect(() => assertTransition('session_execution', 'motion_window')).not.toThrow();
    expect(() => assertTransition('session_execution', 'run_complete')).not.toThrow();
  });
  it('§audit ARCH-04: the removed residue phases are not valid phases', () => {
    expect(() => assertTransition('session_execution', 'document_review' as ProceduralPhase)).toThrow('Illegal phase transition');
    expect(() => assertTransition('preparation', 'preparation_finalization' as ProceduralPhase)).toThrow('Illegal phase transition');
  });
  it('allows the ballot and validation to open a session', () => {
    expect(() => assertTransition('motion_validation', 'session_execution')).not.toThrow();
    expect(() => assertTransition('motion_ballot', 'session_execution')).not.toThrow();
    expect(() => assertTransition('motion_ballot', 'motion_ballot')).not.toThrow();
  });
  it('rejects entering a session from an unrelated phase', () => {
    expect(() => assertTransition('preparation', 'session_execution')).toThrow('Illegal phase transition');
    expect(() => assertTransition('conference_reset', 'session_execution')).toThrow('Illegal phase transition');
  });
  it('rejects leaving session_execution for the old caucus phases', () => {
    // The caucus stage machine lives in the session, not the run phase.
    // The caucus stage machine lives in the session, not the run phase.
    expect(() => assertTransition('session_execution', 'caucus_open' as ProceduralPhase)).toThrow('Illegal phase transition');
    expect(() => assertTransition('session_execution', 'speech' as ProceduralPhase)).toThrow('Illegal phase transition');
  });
  it('run_complete is terminal', () => {
    expect(() => assertTransition('run_complete', 'motion_window')).toThrow('Illegal phase transition');
    expect(() => assertTransition('run_complete', 'run_complete')).toThrow('Illegal phase transition');
  });
  it('allows adjournment (run_complete) from any pre-closure phase', () => {
    for (const from of ['preparation', 'preparation_review', 'conference_reset', 'roll_call', 'gsl', 'motion_validation', 'motion_ballot'] as ProceduralPhase[]) {
      expect(() => assertTransition(from, 'run_complete')).not.toThrow();
    }
  });
  it('keeps session_hold gated: only reset, voting, or completion', () => {
    expect(() => assertTransition('session_hold', 'conference_reset')).not.toThrow();
    expect(() => assertTransition('session_hold', 'substantive_voting')).not.toThrow();
    expect(() => assertTransition('session_hold', 'run_complete')).not.toThrow();
    expect(() => assertTransition('session_hold', 'roll_call')).toThrow('Illegal phase transition');
    expect(() => assertTransition('session_hold', 'note_passing')).toThrow('Illegal phase transition');
  });
  it('keeps substantive_voting gated', () => {
    expect(() => assertTransition('substantive_voting', 'session_hold')).not.toThrow();
    expect(() => assertTransition('substantive_voting', 'run_complete')).not.toThrow();
    expect(() => assertTransition('substantive_voting', 'note_passing')).toThrow('Illegal phase transition');
    expect(() => assertTransition('substantive_voting', 'roll_call')).toThrow('Illegal phase transition');
  });
});
