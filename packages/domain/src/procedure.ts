import type { MotionInput, ProceduralPhase } from '../../contracts/src/index.js';
import { countWords, truncateWords } from './text.js';

export type MotionValidation = { valid: true } | { valid: false; code: 'procedure_invalid'; message: string };
export function validateMotion(input: MotionInput): MotionValidation {
  if (input.totalDurationSeconds < 180 || input.totalDurationSeconds > 480) return { valid: false, code: 'procedure_invalid', message: 'The Chair requires a caucus duration from 180 through 480 seconds.' };
  if (input.speakerTimeSeconds < 45 || input.speakerTimeSeconds > 90) return { valid: false, code: 'procedure_invalid', message: 'The Chair requires speaker time from 45 through 90 seconds.' };
  if (Math.floor(input.totalDurationSeconds / input.speakerTimeSeconds) < 3) return { valid: false, code: 'procedure_invalid', message: 'The motion must allow at least three complete speaking slots.' };
  if (!input.topic.trim()) return { valid: false, code: 'procedure_invalid', message: 'The Chair requires a topic.' };
  return { valid: true };
}
export function requiredYes(rosterSize: number): number { return Math.floor(rosterSize / 2) + 1; }
export function selectSpeaker(requesters: string[], speakingCounts: Record<string, number>, priorSpeaker: string | null, pick: (candidates: string[]) => string): string | null {
  if (!requesters.length) return null;
  const low = Math.min(...requesters.map((id) => speakingCounts[id] ?? 0));
  let candidates = requesters.filter((id) => (speakingCounts[id] ?? 0) === low);
  if (priorSpeaker && candidates.includes(priorSpeaker) && candidates.length > 1) candidates = candidates.filter((id) => id !== priorSpeaker);
  return pick(candidates);
}
export function evaluateSpeech(text: string, speakerSeconds: number, wordsPerMinute = 130): { kind: 'publish' | 'cutoff' | 'reject'; targetWords: number; published: string } {
  const targetWords = Math.floor(speakerSeconds * wordsPerMinute / 60);
  const words = countWords(text);
  if (words > targetWords * 2) return { kind: 'reject', targetWords, published: '' };
  if (words > targetWords) return { kind: 'cutoff', targetWords, published: truncateWords(text, targetWords) };
  return { kind: 'publish', targetWords, published: text };
}
const NEXT: Record<ProceduralPhase, ProceduralPhase[]> = { preparation: ['preparation', 'preparation_finalization', 'conference_reset'], preparation_finalization: ['preparation_finalization', 'conference_reset'], conference_reset: ['motion_window'], motion_window: ['motion_validation'], motion_validation: ['motion_ballot', 'caucus_open'], motion_ballot: ['motion_ballot', 'caucus_open'], caucus_open: ['floor_window', 'caucus_closed'], floor_window: ['speaker_recognition', 'caucus_closed'], speaker_recognition: ['speech'], speech: ['listener_batch', 'floor_window'], listener_batch: ['floor_window', 'formal_point_window', 'caucus_closed'], formal_point_window: ['floor_window', 'point_response'], point_response: ['floor_window'], caucus_closed: ['run_complete'], run_complete: [] };
export function assertTransition(from: ProceduralPhase, to: ProceduralPhase): void { if (!NEXT[from].includes(to)) throw new Error(`Illegal phase transition: ${from} -> ${to}`); }
