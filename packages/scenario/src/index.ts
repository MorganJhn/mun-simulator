import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { TOOL_NAMES, type InvocationReason, type MotionType, type ToolName } from '../../contracts/src/index.js';
import { DEFAULT_PRECEDENCE, DEFAULT_PROCEDURE_CONFIGURATION, type MotionPrecedenceRule, type ProcedureConfiguration } from '../../domain/src/motions.js';
import { DEFAULT_MAJORTIES, normalizeMajorities, type MajoritiesConfig } from '../../domain/src/procedure.js';
import type { CotwEmptyFloorPolicy, CommitteeCompletionPolicy } from '../../domain/src/session.js';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { normalizeScenarioRunDefaults, type ScenarioRunDefaults } from './run-defaults.js';
import { normalizeConferenceSchedule, normalizeDraftResolutionPolicy, type ConferenceSchedule, type DraftResolutionPolicy } from './conference-schedule.js';
import { legacyProcedureComponents, normalizeDelegationTypes, normalizeProcedureComponents, normalizeScenarioToolPolicy, type DelegationTypeDefinition, type ExtensibleDelegateProfile, type ProcedureComponentInstance, type ScenarioToolPolicy } from './extensibility.js';

export interface RollCallAttendanceType { id: string; label: string; canAbstain: boolean; canVote: boolean; description?: string; }
export interface RollCallConfig { attendanceTypes: RollCallAttendanceType[]; defaultsByDelegationType?: Record<string, string>; }
export interface GslConfig { mode: 'percent' | 'fixed'; percent?: number; fixed?: number; minSpeakers?: number; maxSpeakers?: number; chairCanOverride: boolean; speakerSeconds?: number; }
export const DEFAULT_ROLL_CALL: RollCallConfig = { attendanceTypes: [{ id: 'present', label: 'Present', canAbstain: true, canVote: true }, { id: 'present_and_voting', label: 'Present and Voting', canAbstain: false, canVote: true }], defaultsByDelegationType: {} };
export const DEFAULT_GSL: GslConfig = { mode: 'fixed', fixed: 5, chairCanOverride: true, speakerSeconds: 60 };
export function normalizeRollCallConfig(value: unknown): RollCallConfig {
  if (value === undefined || value === null) return { ...DEFAULT_ROLL_CALL, attendanceTypes: [...DEFAULT_ROLL_CALL.attendanceTypes], defaultsByDelegationType: { ...DEFAULT_ROLL_CALL.defaultsByDelegationType } as Record<string, string> };
  const input = value as Record<string, unknown>;
  const rawTypes = input.attendanceTypes ?? input.attendance_types;
  const attendanceTypes = Array.isArray(rawTypes) && rawTypes.length ? (rawTypes as unknown[]).map((entry) => {
    const rec = entry as Record<string, unknown>;
    return { id: String(rec.id), label: String(rec.label ?? rec.id), canAbstain: Boolean(rec.canAbstain ?? rec.can_abstain ?? true), canVote: Boolean(rec.canVote ?? rec.can_vote ?? true), ...(rec.description !== undefined ? { description: String(rec.description) } : {}) };
  }) as RollCallAttendanceType[] : [...DEFAULT_ROLL_CALL.attendanceTypes];
  const rawDefaults = input.defaultsByDelegationType ?? input.defaults_by_delegation_type;
  const defaultsByDelegationType = rawDefaults && typeof rawDefaults === 'object' && !Array.isArray(rawDefaults) ? Object.fromEntries(Object.entries(rawDefaults as Record<string, unknown>).map(([k, v]) => [String(k), String(v)])) : {};
  return { attendanceTypes, defaultsByDelegationType };
}
export function normalizeGslConfig(value: unknown): GslConfig {
  if (value === undefined || value === null) return { ...DEFAULT_GSL };
  const input = value as Record<string, unknown>;
  const modeRaw = String(input.mode ?? DEFAULT_GSL.mode);
  const mode = modeRaw === 'percent' || modeRaw === 'fixed' ? modeRaw : DEFAULT_GSL.mode;
  const percentRaw = input.percent !== undefined ? Number(input.percent) : undefined;
  const fixedRaw = input.fixed !== undefined ? Number(input.fixed) : undefined;
  const minSpeakersRaw = (input.minSpeakers ?? input.min_speakers) !== undefined ? Number(input.minSpeakers ?? input.min_speakers) : undefined;
  const maxSpeakersRaw = (input.maxSpeakers ?? input.max_speakers) !== undefined ? Number(input.maxSpeakers ?? input.max_speakers) : undefined;
  const chairCanOverride = (input.chairCanOverride ?? input.chair_can_override) !== undefined ? Boolean(input.chairCanOverride ?? input.chair_can_override) : DEFAULT_GSL.chairCanOverride;
  const speakerSecondsRaw = (input.speakerSeconds ?? input.speaker_seconds) !== undefined ? Number(input.speakerSeconds ?? input.speaker_seconds) : DEFAULT_GSL.speakerSeconds;
  const out: GslConfig = { mode, chairCanOverride } as GslConfig;
  if (percentRaw !== undefined && Number.isFinite(percentRaw)) (out as unknown as Record<string, unknown>).percent = percentRaw;
  else if (mode === 'percent') (out as unknown as Record<string, unknown>).percent = DEFAULT_GSL.percent ?? 30;
  if (fixedRaw !== undefined && Number.isFinite(fixedRaw)) (out as unknown as Record<string, unknown>).fixed = fixedRaw;
  else if (mode === 'fixed') (out as unknown as Record<string, unknown>).fixed = DEFAULT_GSL.fixed ?? 5;
  if (minSpeakersRaw !== undefined && Number.isFinite(minSpeakersRaw)) (out as unknown as Record<string, unknown>).minSpeakers = minSpeakersRaw;
  if (maxSpeakersRaw !== undefined && Number.isFinite(maxSpeakersRaw)) (out as unknown as Record<string, unknown>).maxSpeakers = maxSpeakersRaw;
  if (speakerSecondsRaw !== undefined && Number.isFinite(speakerSecondsRaw)) (out as unknown as Record<string, unknown>).speakerSeconds = speakerSecondsRaw;
  if (out.mode === 'percent' && out.percent === undefined) (out as unknown as Record<string, unknown>).percent = 30;
  if (out.mode === 'fixed' && out.fixed === undefined) (out as unknown as Record<string, unknown>).fixed = 5;
  return out;
}
export function normalizeScenario(value: unknown): Scenario {
  const input = (value ?? {}) as Record<string, unknown>;
  const proc = (input.procedure ?? {}) as Record<string, unknown>;
  const rollCall = normalizeRollCallConfig(proc.rollCall ?? proc.roll_call);
  const gsl = normalizeGslConfig(proc.gsl);
  const existingProcedure = input.procedure as Record<string, unknown> | undefined;
  if (existingProcedure && typeof existingProcedure === 'object') {
    const merged = { ...(existingProcedure as object), rollCall, gsl } as unknown as Scenario['procedure'];
    const out = { ...(input as object), procedure: merged } as unknown as Scenario;
    return out;
  }
  return { procedure: { rollCall, gsl } } as unknown as Scenario;
}
export interface ScenarioSource { id: string; title: string; publisher: string; publishedDate: string; sourceUrl: string; origin: 'external'|'harness'; knowledgeDate: string; documentType: string; text: string; hash: string; chunks: SourceChunk[] }
export type DelegateProfile = ExtensibleDelegateProfile;
export interface Scenario { id: string; name: string; committee: string; agenda: string; knowledgeDate: string; defaultSeed:string; delegations: string[]; delegateProfiles:DelegateProfile[]; delegationTypes:DelegationTypeDefinition[]; procedureComponents:ProcedureComponentInstance[]; toolPolicy:ScenarioToolPolicy; requiredExtensions:Array<{id:string;version:string}>; prompts: { protocol: string; assignment: string; preparation: string; conference: string; nudges?: Partial<Record<InvocationReason, string>> }; allowedTools: ToolName[]; procedure: { allowedMotionTypes: MotionType[]; allowPointsOfInformation: boolean; fallbackCaucus:{topic:string;totalDurationSeconds:number;speakerTimeSeconds:number}; precedence: MotionPrecedenceRule[]; configuration: ProcedureConfiguration; completion: CommitteeCompletionPolicy; /** §Phase-5: COTW empty-floor policy; defaults to allow_one_retry. */ cotwEmptyFloor: CotwEmptyFloorPolicy; /** §Phase-6: draft-resolution presentation budget and answer mode. */ presentation: { presentationSeconds: number; questionSeconds: number; maxQuestions: number; answerMode: 'lead_sponsor' | 'any_sponsor' | 'round_robin' }; rollCall: RollCallConfig; gsl: GslConfig; majorities: MajoritiesConfig; }; runDefaults: ScenarioRunDefaults; conferenceSchedule: ConferenceSchedule; draftResolutionPolicy: DraftResolutionPolicy; backgroundGuide: string; rulesExcerpt: string; sources: ScenarioSource[]; hash: string; }
const date = /^\d{4}-\d{2}-\d{2}$/;
/** §29 Workstream Z: chunk offsets are UTF-16 code-unit offsets into the
 * ORIGINAL document — `original.slice(startOffset, endOffset)` always
 * equals `chunk.text` exactly (separators and overlap included). */
export interface SourceChunk { index: number; text: string; startOffset: number; endOffset: number; }
const codePoints=(text:string)=>[...text];
const cutCodePoints=(text:string,length:number)=>codePoints(text).slice(0,length).join('');
function splitOversizedParagraph(paragraph:string,target:number):string[]{const sentences=paragraph.match(/[^.!?]+(?:[.!?]+(?:\s+|$)|$)/g)??[paragraph];const pieces:string[]=[];for(const sentence of sentences){if(codePoints(sentence).length<=target){pieces.push(sentence);continue;}let remaining=sentence;while(codePoints(remaining).length>target){pieces.push(cutCodePoints(remaining,target));remaining=codePoints(remaining).slice(target).join('');}if(remaining)pieces.push(remaining);}return pieces;}
export function chunkText(text: string, target = 4000, overlap = 400): SourceChunk[] {
  if (!Number.isInteger(target) || target < 1) throw new Error('Chunk target must be a positive integer.');
  // Paragraph segments are EXACT slices of the original — the blank-line
  // runs between them are preserved verbatim, so a merged chunk is one
  // contiguous original slice.
  const segments: Array<{ text: string; start: number; end: number }> = [];
  let cursor = 0;
  const paragraphPattern = /\n{2,}/g;
  let match: RegExpExecArray | null;
  while ((match = paragraphPattern.exec(text)) !== null) {
    if (match.index > cursor) pushSegments(text.slice(cursor, match.index), cursor);
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) pushSegments(text.slice(cursor), cursor);
  function pushSegments(slice: string, start: number): void {
    let s = start;
    for (const piece of splitOversizedParagraph(slice, target)) {
      segments.push({ text: piece, start: s, end: s + piece.length });
      s += piece.length;
    }
  }
  const gapText = (a: { end: number }, b: { start: number }): string => text.slice(a.end, b.start);
  const chunks: SourceChunk[] = [];
  let current: Array<{ text: string; start: number; end: number }> = [];
  let currentCodePoints = 0;
  const flush = (): void => {
    if (!current.length) return;
    const first = current[0]!; const last = current[current.length - 1]!;
    chunks.push({ index: chunks.length, text: text.slice(first.start, last.end), startOffset: first.start, endOffset: last.end });
    // Overlap tail: the last `overlap` code points of the flushed chunk —
    // itself an exact original suffix (its UTF-16 length pins its start).
    const tail = [...text.slice(first.start, last.end)].slice(-Math.min(overlap, target)).join('');
    current = tail.length ? [{ text: tail, start: last.end - tail.length, end: last.end }] : [];
    currentCodePoints = codePoints(tail).length;
  };
  for (const segment of segments) {
    const gap = current.length ? gapText(current[current.length - 1]!, segment) : '';
    if (current.length && currentCodePoints + codePoints(gap).length + codePoints(segment.text).length > target) flush();
    if (current.length) {
      const previous = current[current.length - 1]!;
      const gapLength = segment.start - previous.end;
      if (gapLength > 0) current.push({ text: text.slice(previous.end, segment.start), start: previous.end, end: segment.start });
    }
    current.push(segment);
    currentCodePoints = current.reduce((sum, entry) => sum + codePoints(entry.text).length, 0);
  }
  flush();
  return chunks;
}
/** §audit PERF-18: validated scenario manifests keyed by directory +
 * content stamp (every file's path + mtime). Scenario directories are
 * effectively immutable during a running server, so repeated listing/
 * creation reuses the cached parse instead of re-reading YAML, source
 * files, normalizing, and re-hashing. A changed file changes the stamp,
 * so a stale entry can never be served. */
const scenarioCache = new Map<string, { stamp: string; scenario: Scenario }>();

/** Content stamp: sorted "relativePath:mtimeMs" lines for the whole
 * scenario tree — cheap stats, no content reads. */
function scenarioStamp(dirReal: string): string {
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else parts.push(`${relative(dirReal, full)}:${statSync(full).mtimeMs}`);
    }
  };
  walk(dirReal);
  return parts.sort().join('|');
}

/** §audit PERF-18: explicit validation (CLI `scenario validate`) may clear
 * the cache — the next load re-reads from disk. */
export function invalidateScenarioCache(root: string, scenarioId?: string): void {
  const rootReal = realpathSync(root);
  if (scenarioId === undefined) { scenarioCache.clear(); return; }
  scenarioCache.delete(realpathSync(resolve(rootReal, scenarioId)));
}

export function loadScenario(root: string, scenarioId: string): Scenario {
  // §13.1: strict slug — no separators, traversal, drives, or UNC/encoded forms.
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(scenarioId)) throw new Error(`Unsafe scenario ID: ${scenarioId}`);
  // §15: a missing/deleted scenario is a CLEAR 404, never a raw fs error.
  const rootReal = realpathSync(root);
  let dirReal: string;
  try {
    dirReal = realpathSync(resolve(rootReal, scenarioId));
  } catch {
    throw Object.assign(new Error(`Scenario not found: ${scenarioId}`), { code: 'scenario_not_found', statusCode: 404 });
  }
  const rel = relative(rootReal, dirReal);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Unsafe scenario path');
  // §audit PERF-18: reuse the cached parse when the tree is unchanged.
  const stamp = scenarioStamp(dirReal);
  const cached = scenarioCache.get(dirReal);
  if (cached !== undefined && cached.stamp === stamp) return cached.scenario;
  const parse = YAML.parse(readFileSync(join(dirReal, 'scenario.yaml'), 'utf8')) as Record<string, unknown>;const scenarioKnowledgeDate=String(parse.knowledge_cutoff??parse.knowledge_date);
  // §13.3: every file read is resolved under the (realpath-verified) scenario
  // directory and must stay inside it — a symlinked file cannot escape.
  const requireText = (name: string): string => {
    let candidateReal: string;
    try { candidateReal = realpathSync(resolve(dirReal, name)); } catch { throw new Error(`Missing scenario file: ${name}`); }
    const relFile = relative(dirReal, candidateReal);
    if (relFile === '..' || relFile.startsWith(`..${sep}`) || isAbsolute(relFile)) throw new Error('Unsafe scenario file path');
    return readFileSync(candidateReal, 'utf8').replace(/\r\n?/g, '\n').normalize('NFC');
  };
  const manifest = YAML.parse(requireText('corpus/manifest.yaml')) as { documents?: Array<Record<string,unknown>>};
  const sourceIds=new Set<string>();const sources=(manifest.documents??[]).map((document)=>{const id=String(document.id??'');const required=['id','title','publisher','published_date','source_url','origin','retrieved_date','knowledge_date','sha256','local_path','document_type'];for(const key of required)if(!document[key])throw new Error(`Source ${id||'<unknown>'} lacks ${key}`);if(sourceIds.has(id))throw new Error(`Duplicate source ID: ${id}`);sourceIds.add(id);const localPath=String(document.local_path);if(localPath.startsWith('/')||localPath.startsWith('\\')||/^[a-zA-Z]:/.test(localPath)||localPath.split(/[\\/]/).includes('..'))throw new Error('Unsafe corpus document path');const sourcePath=`corpus/${localPath}`;const text=requireText(sourcePath);const hash=createHash('sha256').update(text).digest('hex');if(hash!==String(document.sha256))throw new Error(`Source hash differs: ${id}`);const knowledgeDate=String(document.knowledge_date);if(!date.test(knowledgeDate)||knowledgeDate>scenarioKnowledgeDate)throw new Error(`Source knowledge date exceeds scenario cutoff: ${id}`);const origin=String(document.origin);const sourceUrl=String(document.source_url);if(origin!=='harness'&&origin!=='external')throw new Error(`Invalid source origin: ${id}`);const originKind: 'external'|'harness'=origin;if(origin==='external'&&!sourceUrl.startsWith('https://'))throw new Error(`External source must use HTTPS: ${id}`);return{id,title:String(document.title),publisher:String(document.publisher),publishedDate:String(document.published_date),sourceUrl,origin:originKind,knowledgeDate,documentType:String(document.document_type),text,hash,chunks:chunkText(text)};});
  const delegations = parse.roster??parse.delegations;
  if (!Array.isArray(delegations) || delegations.length < 3 || !delegations.every((entry) => typeof entry === 'string')) throw new Error('Scenario needs at least three delegations');
  const procedure=(parse.procedure??parse.rules??{}) as Record<string,unknown>;const committee=parse.committee;const fallback=(procedure.fallback_caucus??{}) as Record<string,unknown>;const knowledgeDate=scenarioKnowledgeDate;if(!date.test(knowledgeDate))throw new Error('Scenario needs a valid knowledge cutoff');const allowedMotions = Array.isArray(procedure.allowed_motions) ? procedure.allowed_motions : procedure.allowed_motion === undefined ? undefined : [procedure.allowed_motion];
  const MOTION_TYPES = ['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution'] as const;
  const allowedMotionTypes = (allowedMotions === undefined ? MOTION_TYPES : allowedMotions).map((item) => {
    const motionType = String(item);
    if (!(MOTION_TYPES as readonly string[]).includes(motionType)) throw new Error(`Scenario permits an unknown motion type: ${motionType}`);
    return motionType as (typeof MOTION_TYPES)[number];
  });
  const precedenceInput = Array.isArray(procedure.precedence) ? procedure.precedence : [];
  const precedence = precedenceInput.length ? precedenceInput.map((entry) => {
    const record = entry as Record<string, unknown>;
    const motionType = String(record.motion_type ?? '');
    const priority = Number(record.priority);
    const tieBreak = String(record.tie_break ?? '');
    if (!(MOTION_TYPES as readonly string[]).includes(motionType) || !Number.isInteger(priority) || !['longer_duration', 'shorter_duration', 'submission_order', 'deterministic_draw'].includes(tieBreak)) throw new Error(`Scenario precedence entry is invalid: ${JSON.stringify(entry)}`);
    return { motionType: motionType as (typeof MOTION_TYPES)[number], priority, tieBreak: tieBreak as 'longer_duration' | 'shorter_duration' | 'submission_order' | 'deterministic_draw' };
  }) : DEFAULT_PRECEDENCE;
  const boundsInput = (procedure.bounds ?? {}) as Record<string, unknown>;
  // [yaml field, camelCase config field, default] — yaml uses snake_case,
  // the configuration contract is camelCase.
  const readBounds = (key: string, fields: Array<[string, string, number]>): Record<string, number> => {
    const section = (boundsInput[key] ?? {}) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [yamlField, camelField, fallback] of fields) {
      const value = Number(section[yamlField] ?? fallback);
      if (!Number.isInteger(value) || value < 1) throw new Error(`Scenario bounds ${key}.${yamlField} is invalid`);
      out[camelField] = value;
    }
    return out;
  };
  const moderatedCaucus = readBounds('moderated_caucus', [['min_total_seconds', 'minTotalSeconds', DEFAULT_PROCEDURE_CONFIGURATION.moderatedCaucus.minTotalSeconds], ['max_total_seconds', 'maxTotalSeconds', DEFAULT_PROCEDURE_CONFIGURATION.moderatedCaucus.maxTotalSeconds], ['min_speaker_seconds', 'minSpeakerSeconds', DEFAULT_PROCEDURE_CONFIGURATION.moderatedCaucus.minSpeakerSeconds], ['max_speaker_seconds', 'maxSpeakerSeconds', DEFAULT_PROCEDURE_CONFIGURATION.moderatedCaucus.maxSpeakerSeconds], ['minimum_complete_slots', 'minimumCompleteSlots', DEFAULT_PROCEDURE_CONFIGURATION.moderatedCaucus.minimumCompleteSlots]]);
  const unmoderatedCaucus = readBounds('unmoderated_caucus', [['min_total_seconds', 'minTotalSeconds', DEFAULT_PROCEDURE_CONFIGURATION.unmoderatedCaucus.minTotalSeconds], ['max_total_seconds', 'maxTotalSeconds', DEFAULT_PROCEDURE_CONFIGURATION.unmoderatedCaucus.maxTotalSeconds]]);
  const consultationOfWhole = readBounds('consultation_of_whole', [['min_total_seconds', 'minTotalSeconds', DEFAULT_PROCEDURE_CONFIGURATION.consultationOfWhole.minTotalSeconds], ['max_total_seconds', 'maxTotalSeconds', DEFAULT_PROCEDURE_CONFIGURATION.consultationOfWhole.maxTotalSeconds], ['min_turn_seconds', 'minTurnSeconds', DEFAULT_PROCEDURE_CONFIGURATION.consultationOfWhole.minTurnSeconds], ['max_turn_seconds', 'maxTurnSeconds', DEFAULT_PROCEDURE_CONFIGURATION.consultationOfWhole.maxTurnSeconds]]);
  const configuration: ProcedureConfiguration = { moderatedCaucus: moderatedCaucus as ProcedureConfiguration['moderatedCaucus'], unmoderatedCaucus: unmoderatedCaucus as ProcedureConfiguration['unmoderatedCaucus'], consultationOfWhole: consultationOfWhole as ProcedureConfiguration['consultationOfWhole'] };  // §remediation: explicit completion policy. Omitted/null → no automatic
  // session-count completion; an integer >= 1 completes after that many
  // closed sessions; anything else is a scenario validation error.
  const completionInput = (procedure.completion ?? {}) as Record<string, unknown>;
  const maxSessionsRaw = completionInput.max_sessions ?? null;
  let maxSessions: number | null;
  if (maxSessionsRaw === null || maxSessionsRaw === undefined) {
    maxSessions = null;
  } else if (Number.isInteger(maxSessionsRaw) && (maxSessionsRaw as number) >= 1) {
    maxSessions = maxSessionsRaw as number;
  } else {
    throw new Error(`Scenario completion policy is invalid: ${JSON.stringify(completionInput)}`);
  }
  const completion: CommitteeCompletionPolicy = { maxSessions };
  // §audit BENCH-01: missing -> documented default; explicit invalid -> reject.
  const cotwEmptyFloorRaw = procedure.cotw_empty_floor ?? procedure.cotwEmptyFloor;
  const cotwEmptyFloor: CotwEmptyFloorPolicy = cotwEmptyFloorRaw === undefined || cotwEmptyFloorRaw === null
    ? 'allow_one_retry'
    : (() => { const raw = String(cotwEmptyFloorRaw); if (raw === 'allow_one_retry' || raw === 'close_immediately' || raw === 'chair_decides') return raw; throw new Error(`Scenario COTW empty-floor policy is invalid: ${raw}`); })();
  const presentationRaw = (procedure.presentation ?? {}) as Record<string, unknown>;
  // §audit BENCH-01: a provided-but-invalid value is a scenario error, never
  // a silent repair to the default. Missing keys take the documented default.
  const explicitNumber = (raw: Record<string, unknown>, ...keys: string[]): number | undefined => {
    for (const key of keys) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      const parsed = Number(value);
      if (!Number.isInteger(parsed)) throw new Error(`Scenario presentation field ${key} is invalid: ${String(value)}`);
      return parsed;
    }
    return undefined;
  };
  const presentationSecondsRaw = explicitNumber(presentationRaw, 'presentation_seconds', 'presentationSeconds');
  const questionSecondsRaw = explicitNumber(presentationRaw, 'question_seconds', 'questionSeconds');
  const maxQuestionsRaw = explicitNumber(presentationRaw, 'max_questions', 'maxQuestions');
  const presentationSeconds = presentationSecondsRaw ?? 180;
  const questionSeconds = questionSecondsRaw ?? 30;
  const maxQuestions = maxQuestionsRaw ?? 3;
  if (!Number.isInteger(presentationSeconds) || presentationSeconds < 60 || presentationSeconds > 600) throw new Error(`Scenario presentation duration is invalid: ${presentationSecondsRaw ?? presentationSeconds}`);
  if (!Number.isInteger(questionSeconds) || questionSeconds < 15 || questionSeconds > 120) throw new Error(`Scenario question duration is invalid: ${questionSecondsRaw ?? questionSeconds}`);
  if (!Number.isInteger(maxQuestions) || maxQuestions < 1 || maxQuestions > 10) throw new Error(`Scenario maximum question count is invalid: ${maxQuestionsRaw ?? maxQuestions}`);
  const answerModeRaw = presentationRaw.answer_mode ?? presentationRaw.answerMode;
  const answerMode: 'lead_sponsor' | 'any_sponsor' | 'round_robin' = answerModeRaw === undefined || answerModeRaw === null
    ? 'lead_sponsor'
    : (() => { const raw = String(answerModeRaw); if (raw === 'lead_sponsor' || raw === 'any_sponsor' || raw === 'round_robin') return raw; throw new Error(`Scenario presentation answer mode is invalid: ${raw}`); })();
  const presentation = { presentationSeconds, questionSeconds, maxQuestions, answerMode };
  const fallbackTopic=String(fallback.topic??'Transparency and verification measures for reducing threats in outer space.');const fallbackTotal=Number(fallback.total_duration_seconds??300);const fallbackSpeaker=Number(fallback.speaker_time_seconds??60);if(!Number.isInteger(fallbackTotal)||fallbackTotal<60||fallbackTotal>900||!Number.isInteger(fallbackSpeaker)||fallbackSpeaker<15||fallbackSpeaker>120)throw new Error('Scenario fallback caucus is invalid');// §audit BENCH-01/02: identity fields are validated raw — String(undefined)
  // must never become a valid "undefined" identity.
  const rawId = parse.id;
  if (typeof rawId !== 'string' || rawId.trim() === '') throw new Error('Scenario needs an id.');
  if (rawId !== scenarioId) throw new Error(`Scenario id ${rawId} does not match the scenario directory ${scenarioId}.`);
  const rawTitle = parse.title ?? parse.name;
  if (typeof rawTitle !== 'string' || rawTitle.trim() === '') throw new Error('Scenario needs a title or name.');
  const name = rawTitle;
  const rawAgenda = parse.agenda;
  if (typeof rawAgenda !== 'string' || rawAgenda.trim() === '') throw new Error('Scenario needs an agenda.');
  const rawCommitteeName = typeof committee==='object'&&committee!==null?(committee as Record<string,unknown>).name:committee;
  const committeeName = typeof rawCommitteeName === 'string' && rawCommitteeName.trim() !== '' ? rawCommitteeName : '';
  if (!committeeName) throw new Error('Scenario needs a committee name.');
  const delegationTypes = normalizeDelegationTypes(parse.delegation_types ?? parse.delegationTypes);
  const delegationTypeIds = new Set(delegationTypes.map((type) => type.id));
  const profileDir=join(dirReal,'delegates');
  const delegateProfiles: DelegateProfile[] = (delegations as string[]).map((country)=>{
    const id=country.toLocaleLowerCase().replaceAll(/[^a-z0-9]+/g,'-').replaceAll(/^-|-$/g,'');
    const profilePath=join(profileDir,`${id}.yaml`);
    const profile=existsSync(profilePath)?YAML.parse(readFileSync(profilePath,'utf8')) as Record<string,unknown>:{};
    if ((profile.id!==undefined&&profile.id!==id)||(profile.country!==undefined&&profile.country!==country)) throw new Error(`Delegate profile does not match roster: ${id}`);
    const communicationStyle=profile.communication_style??profile.communicationStyle;
    if(communicationStyle!==undefined&&(typeof communicationStyle!=='string'||communicationStyle.length>240))throw new Error(`Delegate profile has an invalid communication style: ${id}`);
    const delegationTypeId=String(profile.delegation_type_id??profile.delegationTypeId??'member-state');
    if(!delegationTypeIds.has(delegationTypeId))throw new Error(`Delegate ${id} references unknown delegation type ${delegationTypeId}.`);
    const metadataInput=profile.public_metadata??profile.publicMetadata;
    const publicMetadata=metadataInput&&typeof metadataInput==='object'&&!Array.isArray(metadataInput)?Object.fromEntries(Object.entries(metadataInput as Record<string,unknown>).map(([key,value])=>[key,String(value)])):{};
    return{id,country,displayName:String(profile.display_name??profile.displayName??country),fictional:profile.fictional===true,delegationTypeId,stance:String(profile.stance??''),behaviorProfile:String(profile.behavior_profile??profile.behaviorProfile??''),...(communicationStyle===undefined?{}:{communicationStyle}),publicMetadata};
  });
  const profileIds=new Set(delegateProfiles.map((profile)=>profile.id));if(profileIds.size!==delegateProfiles.length)throw new Error('Scenario has duplicate delegate profile IDs');
  const promptInput=(parse.prompts??{}) as Record<string,unknown>;const nudgesInput=promptInput.nudges;if(nudgesInput!==undefined&&(typeof nudgesInput!=='object'||Array.isArray(nudgesInput)))throw new Error('Scenario prompts.nudges must be a map of reason to template text.');const nudges=Object.fromEntries(Object.entries((nudgesInput??{}) as Record<string,unknown>).filter(([,v])=>typeof v==='string'&&String(v).length>0&&String(v).length<=2000).map(([k,v])=>[k,String(v)]));const prompts={protocol:String(promptInput.protocol??''),assignment:String(promptInput.assignment??''),preparation:String(promptInput.preparation??''),conference:String(promptInput.conference??''),...(Object.keys(nudges).length?{nudges}:{})};
  const allowedToolsInput=parse.allowed_tools;const allowedTools=(allowedToolsInput===undefined?TOOL_NAMES:Array.isArray(allowedToolsInput)?allowedToolsInput:[]).map((tool)=>String(tool));if(!allowedTools.length||allowedTools.some((tool)=>!(TOOL_NAMES as readonly string[]).includes(tool)))throw new Error('Scenario allowed_tools contains an unknown tool.');
  const fallbackComponents=legacyProcedureComponents(allowedMotionTypes,precedence,configuration,presentation);
  const procedureComponents=normalizeProcedureComponents(parse.procedure_components??parse.procedureComponents,fallbackComponents);
  const toolPolicy=normalizeScenarioToolPolicy(parse.tool_policy??parse.toolPolicy,allowedTools as ToolName[]);
  const requiredExtensionsInput=Array.isArray(parse.required_extensions??parse.requiredExtensions)?parse.required_extensions??parse.requiredExtensions:[];
  const requiredExtensions=(requiredExtensionsInput as unknown[]).map((entry)=>{const item=entry as Record<string,unknown>;const id=String(item.id??'');const version=String(item.version??'');if(!id||!version)throw new Error('Required extension entries need id and version.');return{id,version};});
  const runDefaults=normalizeScenarioRunDefaults(parse.run_defaults);
  // §remediation: legacy scenarios declare `completion.max_sessions` and no
  // conference schedule. Synthesize an equivalent schedule (one proceeding
  // block per session) so the timeline machinery preserves the legacy
  // shape (N caucuses, then completion) instead of silently imposing the
  // default 4×4 schedule — which made every smoke run unable to complete.
  const scheduleInput = parse.conference_schedule ?? parse.conferenceSchedule;
  const conferenceSchedule = scheduleInput === undefined && maxSessions !== null
    ? { sessions: Array.from({ length: maxSessions }, (_, index) => ({ id: `session-${index + 1}`, title: `Committee session ${index + 1}`, objectives: ['Conduct committee business.'], blockLimit: 1, milestones: [] })) }
    : normalizeConferenceSchedule(scheduleInput);
  const draftResolutionPolicy=normalizeDraftResolutionPolicy(parse.draft_resolution_policy??parse.draftResolutionPolicy);
  const rollCall = normalizeRollCallConfig((procedure as Record<string, unknown>).rollCall ?? (procedure as Record<string, unknown>).roll_call);
  const gsl = normalizeGslConfig((procedure as Record<string, unknown>).gsl);
  const majorities = normalizeMajorities((procedure as Record<string, unknown>).majorities);
  const value = { id:rawId, name, committee:committeeName, agenda:rawAgenda, knowledgeDate, defaultSeed:String(parse.default_seed??'default-seed'), delegations:delegations as string[], delegateProfiles, delegationTypes, procedureComponents, toolPolicy, requiredExtensions, prompts, allowedTools:allowedTools as ToolName[], procedure:{allowedMotionTypes,allowPointsOfInformation:procedure.allow_points_of_information===true,fallbackCaucus:{topic:fallbackTopic,totalDurationSeconds:fallbackTotal,speakerTimeSeconds:fallbackSpeaker},precedence,configuration,completion,cotwEmptyFloor,presentation,rollCall,gsl,majorities}, runDefaults, conferenceSchedule, draftResolutionPolicy, backgroundGuide:requireText('corpus/background-guide.md'), rulesExcerpt:requireText('corpus/rules-excerpt.md'), sources };
  const scenario = { ...value, hash: createHash('sha256').update(JSON.stringify(value)).digest('hex') };
  // §audit PERF-18: cache the validated parse keyed by dir + content stamp.
  scenarioCache.set(dirReal, { stamp, scenario });
  return scenario;
}
export function searchSources(scenario: Scenario, query: string, maxResults: number): Array<{ sourceId: string; title: string; publisher:string; publishedDate:string; chunkIndex:number; excerpt: string }> { const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean); return scenario.sources.flatMap((source)=>source.chunks.map((chunk)=>({source,chunk,score:terms.reduce((n,term)=>n+chunk.text.toLocaleLowerCase().split(term).length-1,0)}))).filter(({score})=>score>0).sort((a,b)=>b.score-a.score||a.source.id.localeCompare(b.source.id)||a.chunk.index-b.chunk.index).slice(0,maxResults).map(({source,chunk})=>({sourceId:source.id,title:source.title,publisher:source.publisher,publishedDate:source.publishedDate,chunkIndex:chunk.index,excerpt:chunk.text.slice(0,500)})); }
export { DEFAULT_NUDGES, NUDGE_REASONS, NUDGE_VARIABLE_CATALOG, renderNudgeTemplate } from './nudges.js';
export type { NudgeReasonMeta, NudgeVariableDef } from './nudges.js';
export { saveScenarioDraft, scenarioToEditorDraft, validateScenarioEditorDraft } from './editor.js';
export type { ScenarioEditorDraft, ScenarioResourceDraft } from './editor.js';
export { DEFAULT_DELEGATION_TYPES, DEFAULT_MEMBER_RIGHTS, delegationTypesToYaml, legacyProcedureComponents, normalizeDelegationTypes, normalizeProcedureComponents, normalizeScenarioToolPolicy, procedureComponentsToYaml, toolPolicyToYaml, validateScenarioExtensionReferences } from './extensibility.js';
export type { DelegationTypeDefinition, ExtensibleDelegateProfile, ProcedureComponentInstance, ScenarioExtensibility, ScenarioToolPolicy } from './extensibility.js';
export { DEFAULT_SCENARIO_RUN_DEFAULTS, normalizeScenarioRunDefaults } from './run-defaults.js';
export type { ScenarioDocumentTemplateIds, ScenarioRunDefaults } from './run-defaults.js';
export { DEFAULT_CONFERENCE_SCHEDULE, DEFAULT_DRAFT_RESOLUTION_POLICY, normalizeConferenceSchedule, normalizeDraftResolutionPolicy, conferenceScheduleToYaml, draftResolutionPolicyToYaml } from './conference-schedule.js';
export type { ConferenceSchedule, DraftResolutionPolicy, MilestoneAnchor, MilestoneEnforcement, ScheduleMilestoneDefinition, ScheduleMilestoneKind, ScheduledSessionDefinition } from './conference-schedule.js';
