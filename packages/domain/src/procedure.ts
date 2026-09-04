import type { ProceduralPhase } from '../../contracts/src/index.js';
import { countWords, truncateWords } from './text.js';
export function requiredYes(rosterSize: number): number { return Math.floor(rosterSize / 2) + 1; }

/**
 * §RoP-config: majority thresholds are scenario configuration, not engine
 * constants — conferences adopt different rules of procedure. One resolver,
 * three consumers (roll-call quorum, procedural-motion ballots, substantive
 * votes). Defaults reproduce the previous hardcoded behavior exactly.
 */
export type MajorityMode = 'simple_majority' | 'absolute_majority' | 'two_thirds' | 'unanimous' | 'fixed';
export interface MajorityRule { mode: MajorityMode; fixed?: number; }
export interface SubstantiveVoteRule { mode: 'majority_of_votes_cast' | 'absolute_majority' | 'two_thirds'; requireNoVeto: boolean; }
export interface MajoritiesConfig { quorum: MajorityRule; proceduralMotion: MajorityRule; substantiveVote: SubstantiveVoteRule; gslEmptyRoundsBeforeFloor: number; }
export const DEFAULT_MAJORTIES: MajoritiesConfig = {
  quorum: { mode: 'simple_majority' },
  proceduralMotion: { mode: 'simple_majority' },
  substantiveVote: { mode: 'majority_of_votes_cast', requireNoVeto: true },
  gslEmptyRoundsBeforeFloor: 2,
};
/** Yes-votes needed for a rule to carry. `present` = delegates that have
 * responded / are voting; `roster` = full committee size. */
export function thresholdYes(rule: MajorityRule, house: { present: number; roster: number }): number {
  const base = rule.mode === 'absolute_majority' ? house.roster : house.present;
  switch (rule.mode) {
    case 'simple_majority': return Math.floor(base / 2) + 1;
    case 'absolute_majority': return Math.floor(base / 2) + 1;
    case 'two_thirds': return Math.ceil(base * 2 / 3);
    case 'unanimous': return base;
    case 'fixed': return rule.fixed ?? 1;
    default: throw new Error(`Unknown majority rule mode: ${String((rule as { mode?: unknown }).mode)}`);
  }
}
const MAJORITY_MODES = ['simple_majority', 'absolute_majority', 'two_thirds', 'unanimous', 'fixed'] as const;
const SUBSTANTIVE_MODES = ['majority_of_votes_cast', 'absolute_majority', 'two_thirds'] as const;
/** Parse the scenario's `procedure.majorities` block. Missing → today's
 * hardcoded defaults; a provided-but-invalid value fails closed (§audit
 * BENCH-01), never a silent repair. */
export function normalizeMajorities(value: unknown): MajoritiesConfig {
  if (value === undefined || value === null) return { ...DEFAULT_MAJORTIES, quorum: { ...DEFAULT_MAJORTIES.quorum }, proceduralMotion: { ...DEFAULT_MAJORTIES.proceduralMotion }, substantiveVote: { ...DEFAULT_MAJORTIES.substantiveVote } };
  const input = (value ?? {}) as Record<string, unknown>;
  const readRule = (raw: unknown, field: string): MajorityRule => {
    if (raw === undefined || raw === null) return { ...DEFAULT_MAJORTIES[field as 'quorum' | 'proceduralMotion'] };
    const rec = (raw ?? {}) as Record<string, unknown>;
    const mode = String(rec.mode ?? '');
    if (!(MAJORITY_MODES as readonly string[]).includes(mode)) throw new Error(`Scenario majorities.${field}.mode is invalid: ${mode || '<missing>'}`);
    const out: MajorityRule = { mode: mode as MajorityMode };
    if (rec.fixed !== undefined) {
      const fixed = Number(rec.fixed);
      if (!Number.isInteger(fixed) || fixed < 1) throw new Error(`Scenario majorities.${field}.fixed is invalid: ${String(rec.fixed)}`);
      out.fixed = fixed;
    }
    if (out.mode === 'fixed' && out.fixed === undefined) throw new Error(`Scenario majorities.${field}.fixed is required for mode 'fixed'.`);
    return out;
  };
  const substantiveRaw = (input.substantive_vote ?? input.substantiveVote ?? {}) as Record<string, unknown>;
  const substantiveMode = String(substantiveRaw.mode ?? DEFAULT_MAJORTIES.substantiveVote.mode);
  if (!(SUBSTANTIVE_MODES as readonly string[]).includes(substantiveMode)) throw new Error(`Scenario majorities.substantiveVote.mode is invalid: ${substantiveMode || '<missing>'}`);
  const emptyRoundsRaw = input.gsl_empty_rounds_before_floor ?? input.gslEmptyRoundsBeforeFloor;
  let emptyRounds = DEFAULT_MAJORTIES.gslEmptyRoundsBeforeFloor;
  if (emptyRoundsRaw !== undefined && emptyRoundsRaw !== null) {
    emptyRounds = Number(emptyRoundsRaw);
    if (!Number.isInteger(emptyRounds) || emptyRounds < 1) throw new Error(`Scenario majorities.gslEmptyRoundsBeforeFloor is invalid: ${String(emptyRoundsRaw)}`);
  }
  return {
    quorum: readRule(input.quorum ?? input.quorum_majority, 'quorum'),
    proceduralMotion: readRule(input.procedural_motion ?? input.proceduralMotion, 'proceduralMotion'),
    substantiveVote: { mode: substantiveMode as SubstantiveVoteRule['mode'], requireNoVeto: substantiveRaw.require_no_veto === undefined && substantiveRaw.requireNoVeto === undefined ? DEFAULT_MAJORTIES.substantiveVote.requireNoVeto : Boolean(substantiveRaw.require_no_veto ?? substantiveRaw.requireNoVeto) },
    gslEmptyRoundsBeforeFloor: emptyRounds,
  };
}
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
