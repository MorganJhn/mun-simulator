import type { ProceduralPhase } from '../../contracts/src/index.js';
import { countWords, truncateWords } from './text.js';
export function requiredYes(rosterSize: number): number { return Math.floor(rosterSize / 2) + 1; }
export function selectSpeaker(requesters: string[], speakingCounts: Record<string, number>, priorSpeaker: string | null, pick: (candidates: string[]) => string): string | null {
  if (!requesters.length) return null;
  const low = Math.min(...requesters.map((id) => speakingCounts[id] ?? 0));
  let candidates = requesters.filter((id) => (speakingCounts[id] ?? 0) === low);
  if (priorSpeaker && candidates.includes(priorSpeaker) && candidates.length > 1) candidates = candidates.filter((id) => id !== priorSpeaker);
  return pick(candidates);
}

/**
 * §Phase-5: reference visibility. A COTW speech may cite only public events
 * the delegate could have seen: same run (all ids come from the run's event
 * set), public visibility, and within the current COTW's opened step or the
 * configured visible history (default: the whole run so far — the run is
 * one committee; every public event is visible history).
 */
export function validateCotwReferences(
  references: Array<{ event_id: string }>,
  visibleEventIds: ReadonlySet<string>,
): { valid: true } | { valid: false; code: 'reference_not_visible'; message: string } {
  for (const reference of references) {
    if (!visibleEventIds.has(reference.event_id)) {
      return { valid: false, code: 'reference_not_visible', message: `The referenced event ${reference.event_id} is not visible to this delegation.` };
    }
  }
  return { valid: true };
}
export function evaluateSpeech(text: string, speakerSeconds: number, wordsPerMinute = 130): { kind: 'publish' | 'cutoff' | 'reject'; targetWords: number; published: string } {
  const targetWords = Math.floor(speakerSeconds * wordsPerMinute / 60);
  const words = countWords(text);
  if (words > targetWords * 2) return { kind: 'reject', targetWords, published: '' };
  if (words > targetWords) return { kind: 'cutoff', targetWords, published: truncateWords(text, targetWords) };
  return { kind: 'publish', targetWords, published: text };
}
const NEXT: Record<ProceduralPhase, ProceduralPhase[]> = {
  preparation: ['preparation', 'preparation_review', 'conference_reset', 'run_complete'],
  preparation_review: ['preparation', 'conference_reset', 'run_complete'],
  conference_reset: ['roll_call', 'motion_window', 'run_complete'],
  roll_call: ['roll_call', 'gsl', 'motion_window', 'note_passing', 'backroom_diplomacy', 'crisis_response', 'run_complete'],
  gsl: ['gsl', 'motion_window', 'note_passing', 'backroom_diplomacy', 'crisis_response', 'run_complete'],
  motion_window: ['motion_validation', 'session_execution', 'note_passing', 'backroom_diplomacy', 'crisis_response', 'session_hold', 'run_complete'],
  motion_validation: ['motion_ballot', 'session_execution', 'note_passing', 'backroom_diplomacy', 'crisis_response', 'run_complete'],
  motion_ballot: ['motion_ballot', 'session_execution', 'gsl', 'note_passing', 'backroom_diplomacy', 'crisis_response', 'run_complete'],
  session_execution: ['session_execution', 'motion_window', 'note_passing', 'backroom_diplomacy', 'crisis_response', 'session_hold', 'run_complete'],
  note_passing: ['motion_window', 'motion_validation', 'motion_ballot', 'session_execution', 'backroom_diplomacy', 'crisis_response', 'session_hold', 'run_complete', 'roll_call', 'gsl', 'conference_reset'],
  backroom_diplomacy: ['motion_window', 'motion_validation', 'motion_ballot', 'session_execution', 'note_passing', 'crisis_response', 'session_hold', 'run_complete', 'roll_call', 'gsl', 'conference_reset'],
  crisis_response: ['motion_window', 'motion_validation', 'motion_ballot', 'session_execution', 'note_passing', 'backroom_diplomacy', 'session_hold', 'run_complete', 'roll_call', 'gsl', 'conference_reset'],
  session_hold: ['conference_reset', 'substantive_voting', 'run_complete'],
  substantive_voting: ['substantive_voting', 'session_hold', 'run_complete'],
  run_complete: [],
};
export function assertTransition(from: ProceduralPhase, to: ProceduralPhase): void { if (!NEXT[from].includes(to)) throw new Error(`Illegal phase transition: ${from} -> ${to}`); }
