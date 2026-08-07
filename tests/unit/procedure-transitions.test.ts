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
});
