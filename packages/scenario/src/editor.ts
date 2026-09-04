import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import YAML from 'yaml';
import { TOOL_NAMES, type MotionType, type ToolName } from '../../contracts/src/index.js';
import type { Scenario } from './index.js';
import { normalizeScenarioRunDefaults, scenarioRunDefaultsToYaml, type ScenarioRunDefaults } from './run-defaults.js';
import { conferenceScheduleToYaml, draftResolutionPolicyToYaml, normalizeConferenceSchedule, normalizeDraftResolutionPolicy, type ConferenceSchedule, type DraftResolutionPolicy } from './conference-schedule.js';
import { delegationTypesToYaml, normalizeDelegationTypes, normalizeProcedureComponents, normalizeScenarioToolPolicy, procedureComponentsToYaml, toolPolicyToYaml, type DelegationTypeDefinition, type ProcedureComponentInstance, type ScenarioToolPolicy } from './extensibility.js';

export interface ScenarioResourceDraft {
  id: string;
  title: string;
  publisher: string;
  publishedDate: string;
  sourceUrl: string;
  origin: 'external' | 'harness';
  retrievedDate: string;
  knowledgeDate: string;
  documentType: string;
  text: string;
}

export interface ScenarioEditorDraft {
  schemaVersion: 1;
  id: string;
  title: string;
  committeeName: string;
  committeeShortName: string;
  agenda: string;
  knowledgeCutoff: string;
  defaultSeed: string;
  delegations: string[];
  delegateProfiles: Array<{ id: string; country: string; displayName: string; fictional: boolean; delegationTypeId: string; stance: string; behaviorProfile: string; communicationStyle: string; publicMetadata: Record<string,string> }>;
  delegationTypes: DelegationTypeDefinition[];
  procedureComponents: ProcedureComponentInstance[];
  toolPolicy: ScenarioToolPolicy;
  requiredExtensions: Array<{ id: string; version: string }>;
  prompts: {
    protocol: string;
    assignment: string;
    preparation: string;
    conference: string;
    nudges?: Record<string, string>;
  };
  allowedTools: ToolName[];
  runDefaults: ScenarioRunDefaults;
  conferenceSchedule: ConferenceSchedule;
  draftResolutionPolicy: DraftResolutionPolicy;
  procedure: {
    allowedMotions: MotionType[];
    precedence: Array<{ motionType: MotionType; priority: number; tieBreak: 'longer_duration' | 'shorter_duration' | 'submission_order' | 'deterministic_draw' }>;
    allowPointsOfInformation: boolean;
    maxSessions: number | null;
    cotwEmptyFloor: 'allow_one_retry' | 'close_immediately' | 'chair_decides';
    fallbackCaucus: { topic: string; totalDurationSeconds: number; speakerTimeSeconds: number };
    moderatedCaucus: { minTotalSeconds: number; maxTotalSeconds: number; minSpeakerSeconds: number; maxSpeakerSeconds: number; minimumCompleteSlots: number };
    unmoderatedCaucus: { minTotalSeconds: number; maxTotalSeconds: number };
    consultationOfWhole: { minTotalSeconds: number; maxTotalSeconds: number; minTurnSeconds: number; maxTurnSeconds: number };
    presentation: { presentationSeconds: number; questionSeconds: number; maxQuestions: number; answerMode: 'lead_sponsor' | 'any_sponsor' | 'round_robin' };
    rollCall: {
      attendanceTypes: Array<{ id: string; label: string; canAbstain: boolean; canVote: boolean; description?: string }>;
      defaultsByDelegationType: Record<string, string>;
    };
    gsl: {
      mode: 'percent' | 'fixed';
      percent?: number;
      fixed?: number;
      minSpeakers?: number;
      maxSpeakers?: number;
      chairCanOverride: boolean;
      speakerSeconds?: number;
    };
  };
  resources: ScenarioResourceDraft[];
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,127}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const DEFAULT_ROLL_CALL: ScenarioEditorDraft['procedure']['rollCall'] = {
  attendanceTypes: [
    { id: 'present', label: 'Present', canAbstain: true, canVote: true },
    { id: 'present_and_voting', label: 'Present and Voting', canAbstain: false, canVote: true },
  ],
  defaultsByDelegationType: {},
};

const DEFAULT_GSL: ScenarioEditorDraft['procedure']['gsl'] = {
  mode: 'fixed',
  fixed: 5,
  chairCanOverride: true,
  speakerSeconds: 60,
};

function normalizeRollCallConfig(value: unknown): ScenarioEditorDraft['procedure']['rollCall'] {
  if (value === undefined || value === null) return { attendanceTypes: [...DEFAULT_ROLL_CALL.attendanceTypes], defaultsByDelegationType: { ...DEFAULT_ROLL_CALL.defaultsByDelegationType } };
  const input = value as Record<string, unknown>;
  const rawTypes = input.attendanceTypes ?? input.attendance_types;
  const attendanceTypes = Array.isArray(rawTypes) && rawTypes.length
    ? (rawTypes as unknown[]).map((entry) => {
        const rec = entry as Record<string, unknown>;
        return {
          id: String(rec.id),
          label: String(rec.label ?? rec.id),
          canAbstain: Boolean(rec.canAbstain ?? rec.can_abstain ?? true),
          canVote: Boolean(rec.canVote ?? rec.can_vote ?? true),
          ...(rec.description !== undefined ? { description: String(rec.description) } : {}),
        };
      })
    : [...DEFAULT_ROLL_CALL.attendanceTypes];
  const rawDefaults = input.defaultsByDelegationType ?? input.defaults_by_delegation_type;
  const defaultsByDelegationType =
    rawDefaults && typeof rawDefaults === 'object' && !Array.isArray(rawDefaults)
      ? Object.fromEntries(Object.entries(rawDefaults as Record<string, unknown>).map(([k, v]) => [String(k), String(v)]))
      : {};
  return { attendanceTypes, defaultsByDelegationType };
}

function normalizeGslConfig(value: unknown): ScenarioEditorDraft['procedure']['gsl'] {
  if (value === undefined || value === null) return { ...DEFAULT_GSL };
  const input = value as Record<string, unknown>;
  const modeRaw = String(input.mode ?? DEFAULT_GSL.mode);
  const mode = modeRaw === 'percent' || modeRaw === 'fixed' ? (modeRaw as 'percent' | 'fixed') : DEFAULT_GSL.mode;
  const percent = input.percent !== undefined ? Number(input.percent) : undefined;
  const fixed = input.fixed !== undefined ? Number(input.fixed) : undefined;
  const minSpeakers = input.minSpeakers ?? (input as Record<string, unknown>).min_speakers !== undefined ? Number(input.minSpeakers ?? (input as Record<string, unknown>).min_speakers) : undefined;
  const maxSpeakers = input.maxSpeakers ?? (input as Record<string, unknown>).max_speakers !== undefined ? Number(input.maxSpeakers ?? (input as Record<string, unknown>).max_speakers) : undefined;
  const chairCanOverride = input.chairCanOverride ?? (input as Record<string, unknown>).chair_can_override !== undefined ? Boolean(input.chairCanOverride ?? (input as Record<string, unknown>).chair_can_override) : DEFAULT_GSL.chairCanOverride;
  const speakerSeconds = input.speakerSeconds ?? (input as Record<string, unknown>).speaker_seconds !== undefined ? Number(input.speakerSeconds ?? (input as Record<string, unknown>).speaker_seconds) : DEFAULT_GSL.speakerSeconds;
  const out: ScenarioEditorDraft['procedure']['gsl'] = { mode, chairCanOverride } as ScenarioEditorDraft['procedure']['gsl'];
  if (percent !== undefined && Number.isFinite(percent)) out.percent = percent;
  else if (mode === 'percent' && out.percent === undefined && DEFAULT_GSL.percent !== undefined) out.percent = DEFAULT_GSL.percent;
  if (fixed !== undefined && Number.isFinite(fixed)) out.fixed = fixed;
  else if (mode === 'fixed' && out.fixed === undefined && DEFAULT_GSL.fixed !== undefined) out.fixed = DEFAULT_GSL.fixed;
  if (minSpeakers !== undefined && Number.isFinite(minSpeakers)) out.minSpeakers = minSpeakers;
  if (maxSpeakers !== undefined && Number.isFinite(maxSpeakers)) out.maxSpeakers = maxSpeakers;
  if (speakerSeconds !== undefined && Number.isFinite(speakerSeconds)) out.speakerSeconds = speakerSeconds;
  if (out.mode === 'percent' && out.percent === undefined) out.percent = 30;
  if (out.mode === 'fixed' && out.fixed === undefined) out.fixed = 5;
  return out;
}

function slug(value: string): string {
  return value.toLocaleLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, '');
}

function cleanText(value: string): string {
  return value.replace(/\r\n?/g, '\n').normalize('NFC');
}

function resourcePath(resource: ScenarioResourceDraft): string {
  if (resource.id === 'background-guide') return 'background-guide.md';
  if (resource.id === 'rules-excerpt') return 'rules-excerpt.md';
  return `documents/${resource.id}.md`;
}

export function scenarioToEditorDraft(scenario: Scenario): ScenarioEditorDraft {
  return {
    schemaVersion: 1,
    id: scenario.id,
    title: scenario.name,
    committeeName: scenario.committee,
    committeeShortName: scenario.committee,
    agenda: scenario.agenda,
    knowledgeCutoff: scenario.knowledgeDate,
    defaultSeed: scenario.defaultSeed,
    delegations: [...scenario.delegations],
    delegateProfiles: scenario.delegateProfiles.map((profile) => ({
      id: profile.id,
      country: profile.country,
      displayName: profile.displayName,
      fictional: profile.fictional,
      delegationTypeId: profile.delegationTypeId,
      stance: profile.stance,
      behaviorProfile: profile.behaviorProfile,
      communicationStyle: profile.communicationStyle ?? '',
      publicMetadata: { ...profile.publicMetadata },
    })),
    delegationTypes: structuredClone(scenario.delegationTypes),
    procedureComponents: structuredClone(scenario.procedureComponents),
    toolPolicy: structuredClone(scenario.toolPolicy),
    requiredExtensions: structuredClone(scenario.requiredExtensions),
    prompts: { ...scenario.prompts },
    allowedTools: [...scenario.allowedTools],
    runDefaults: normalizeScenarioRunDefaults(scenario.runDefaults),
    conferenceSchedule: normalizeConferenceSchedule(scenario.conferenceSchedule),
    draftResolutionPolicy: normalizeDraftResolutionPolicy(scenario.draftResolutionPolicy),
    procedure: {
      allowedMotions: [...scenario.procedure.allowedMotionTypes],
      precedence: scenario.procedure.precedence.map((rule) => ({ ...rule })),
      allowPointsOfInformation: scenario.procedure.allowPointsOfInformation,
      maxSessions: scenario.procedure.completion.maxSessions,
      cotwEmptyFloor: scenario.procedure.cotwEmptyFloor,
      fallbackCaucus: { ...scenario.procedure.fallbackCaucus },
      moderatedCaucus: { ...scenario.procedure.configuration.moderatedCaucus },
      unmoderatedCaucus: { ...scenario.procedure.configuration.unmoderatedCaucus },
      consultationOfWhole: { ...scenario.procedure.configuration.consultationOfWhole },
      presentation: { ...scenario.procedure.presentation },
      rollCall: structuredClone((scenario.procedure as unknown as { rollCall: ScenarioEditorDraft['procedure']['rollCall'] }).rollCall ?? DEFAULT_ROLL_CALL),
      gsl: structuredClone((scenario.procedure as unknown as { gsl: ScenarioEditorDraft['procedure']['gsl'] }).gsl ?? DEFAULT_GSL),
    },
    resources: scenario.sources.map((source) => ({
      id: source.id,
      title: source.title,
      publisher: source.publisher,
      publishedDate: source.publishedDate,
      sourceUrl: source.sourceUrl,
      origin: source.origin,
      retrievedDate: source.knowledgeDate,
      knowledgeDate: source.knowledgeDate,
      documentType: source.documentType,
      text: source.text,
    })),
  };
}

export function validateScenarioEditorDraft(input: ScenarioEditorDraft): ScenarioEditorDraft {
  if (input.schemaVersion !== 1) throw new Error('The scenario schema version must be 1.');
  if (!SLUG.test(input.id)) throw new Error('The scenario ID must use lowercase letters, numbers, and hyphens.');
  for (const [name, value] of [['title', input.title], ['committee name', input.committeeName], ['agenda', input.agenda], ['default seed', input.defaultSeed]] as const) {
    if (!value.trim()) throw new Error(`The ${name} is required.`);
  }
  if (!DATE.test(input.knowledgeCutoff)) throw new Error('The knowledge cutoff must use YYYY-MM-DD.');
  if (input.delegations.length < 3) throw new Error('A scenario needs at least three delegations.');
  const countries = input.delegations.map((country) => country.trim()).filter(Boolean);
  if (countries.length !== input.delegations.length || new Set(countries.map((country) => country.toLocaleLowerCase())).size !== countries.length) throw new Error('Delegation names must be unique and nonempty.');
  if (!input.resources.some((resource) => resource.id === 'background-guide')) throw new Error('Add the background-guide resource.');
  if (!input.resources.some((resource) => resource.id === 'rules-excerpt')) throw new Error('Add the rules-excerpt resource.');
  const resourceIds = new Set<string>();
  for (const resource of input.resources) {
    if (!SLUG.test(resource.id) || resourceIds.has(resource.id)) throw new Error(`Resource ID is invalid or repeated: ${resource.id}`);
    resourceIds.add(resource.id);
    if (!resource.title.trim() || !resource.publisher.trim() || !resource.documentType.trim()) throw new Error(`Resource ${resource.id} needs a title, publisher, and document type.`);
    if (!DATE.test(resource.publishedDate) || !DATE.test(resource.retrievedDate) || !DATE.test(resource.knowledgeDate)) throw new Error(`Resource ${resource.id} has an invalid date.`);
    if (resource.knowledgeDate > input.knowledgeCutoff) throw new Error(`Resource ${resource.id} exceeds the knowledge cutoff.`);
    if (resource.origin === 'external' && !resource.sourceUrl.startsWith('https://')) throw new Error(`External resource ${resource.id} needs an HTTPS URL.`);
  }
  if (!input.allowedTools.length || input.allowedTools.some((tool) => !TOOL_NAMES.includes(tool))) throw new Error('Select at least one valid tool.');
  const allowedMotions = new Set(input.procedure.allowedMotions);
  if (!allowedMotions.size) throw new Error('Select at least one motion type.');
  if (new Set(input.procedure.precedence.map((rule) => rule.motionType)).size !== input.procedure.precedence.length || input.procedure.precedence.some((rule) => !Number.isInteger(rule.priority) || rule.priority < 0 || !['longer_duration', 'shorter_duration', 'submission_order', 'deterministic_draw'].includes(rule.tieBreak))) throw new Error('Motion precedence has an invalid rule.');
  const runDefaults = normalizeScenarioRunDefaults(input.runDefaults);
  const conferenceSchedule = normalizeConferenceSchedule(input.conferenceSchedule);
  const draftResolutionPolicy = normalizeDraftResolutionPolicy(input.draftResolutionPolicy);
  const delegationTypes = normalizeDelegationTypes(input.delegationTypes);
  const delegationTypeIds = new Set(delegationTypes.map((type) => type.id));
  const procedureComponents = normalizeProcedureComponents(input.procedureComponents, []);
  if (!procedureComponents.length) throw new Error('Add at least one procedure component.');
  const toolPolicy = normalizeScenarioToolPolicy(input.toolPolicy, input.allowedTools);
  const requiredTools = new Set<ToolName>(['end_preparation', 'raise_motion', 'cast_vote', 'request_floor', 'give_speech', 'end_turn']);
  if (input.procedure.allowPointsOfInformation) { requiredTools.add('raise_point'); requiredTools.add('answer_point'); }
  if (allowedMotions.has('unmoderated_caucus')) requiredTools.add('submit_room_turn');
  if (allowedMotions.has('consultation_of_whole')) { requiredTools.add('request_cotw_floor'); requiredTools.add('give_cotw_speech'); }
  if (allowedMotions.has('present_draft_resolution')) { requiredTools.add('present_draft_resolution'); requiredTools.add('ask_draft_resolution_question'); requiredTools.add('answer_draft_resolution_question'); }
  if (runDefaults.messaging.enabled) { requiredTools.add('read_direct_notes'); requiredTools.add('send_direct_note'); }
  if (runDefaults.diplomacy.enabled) { requiredTools.add('read_diplomatic_channels'); requiredTools.add('send_channel_message'); }
  const missingTools = [...requiredTools].filter((tool) => !input.allowedTools.includes(tool));
  if (missingTools.length) throw new Error(`Enable the tools required by this procedure: ${missingTools.join(', ')}.`);
  if (input.procedure.maxSessions !== null && (!Number.isInteger(input.procedure.maxSessions) || input.procedure.maxSessions < 1)) throw new Error('Maximum sessions must be empty or a positive integer.');
  const fallback = input.procedure.fallbackCaucus;
  if (!Number.isInteger(fallback.totalDurationSeconds) || fallback.totalDurationSeconds < 60 || fallback.totalDurationSeconds > 900 || !Number.isInteger(fallback.speakerTimeSeconds) || fallback.speakerTimeSeconds < 15 || fallback.speakerTimeSeconds > 120) throw new Error('Fallback caucus timing is outside the supported range.');
  const presentation = input.procedure.presentation;
  if (!Number.isInteger(presentation.presentationSeconds) || presentation.presentationSeconds < 60 || presentation.presentationSeconds > 600 || !Number.isInteger(presentation.questionSeconds) || presentation.questionSeconds < 15 || presentation.questionSeconds > 120 || !Number.isInteger(presentation.maxQuestions) || presentation.maxQuestions < 1 || presentation.maxQuestions > 10) throw new Error('Draft presentation timing is outside the supported range.');
  const rollCallRaw = (input.procedure as unknown as Record<string, unknown>).rollCall ?? (input.procedure as unknown as Record<string, unknown>).roll_call;
  const gslRaw = (input.procedure as unknown as Record<string, unknown>).gsl;
  const rollCall = normalizeRollCallConfig(rollCallRaw);
  const gsl = normalizeGslConfig(gslRaw);
  if (!rollCall.attendanceTypes.length) throw new Error('Add at least one attendance type.');
  const attendanceIds = new Set<string>();
  for (const at of rollCall.attendanceTypes) {
    // ponytail: underscores allowed here (not bare SLUG) — the shipped default
    // 'present_and_voting' and the runtime/tests convention use them; tighten
    // to hyphens only if the runtime convention migrates.
    if (!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(at.id)) throw new Error(`Attendance type ID is invalid: ${at.id}`);
    if (attendanceIds.has(at.id)) throw new Error(`Duplicate attendance type id: ${at.id}`);
    attendanceIds.add(at.id);
    if (!at.label.trim()) throw new Error(`Attendance type ${at.id} needs a label.`);
  }
  if (rollCall.defaultsByDelegationType) {
    for (const [typeId, attId] of Object.entries(rollCall.defaultsByDelegationType)) {
      if (!delegationTypeIds.has(typeId)) throw new Error(`Default for unknown delegation type ${typeId}.`);
      if (!attendanceIds.has(attId)) throw new Error(`Default attendance type ${attId} for ${typeId} is unknown.`);
    }
  }
  if (gsl.mode === 'percent') {
    if (gsl.percent === undefined || !Number.isInteger(gsl.percent) || gsl.percent < 5 || gsl.percent > 100) throw new Error('GSL percent must be between 5 and 100.');
  } else {
    if (gsl.fixed === undefined || !Number.isInteger(gsl.fixed) || gsl.fixed < 1 || gsl.fixed > 20) throw new Error('GSL fixed count must be between 1 and 20.');
  }
  if (gsl.minSpeakers !== undefined && (!Number.isInteger(gsl.minSpeakers) || gsl.minSpeakers < 1)) throw new Error('GSL minimum speakers is invalid.');
  if (gsl.maxSpeakers !== undefined && (!Number.isInteger(gsl.maxSpeakers) || gsl.maxSpeakers < 1)) throw new Error('GSL maximum speakers is invalid.');
  if (gsl.minSpeakers !== undefined && gsl.maxSpeakers !== undefined && gsl.minSpeakers > gsl.maxSpeakers) throw new Error('GSL minimum speakers cannot exceed maximum.');
  if (gsl.speakerSeconds !== undefined && (!Number.isInteger(gsl.speakerSeconds) || gsl.speakerSeconds < 15 || gsl.speakerSeconds > 600)) throw new Error('GSL speaker seconds is invalid.');
  const profiles = countries.map((country) => {
    const id = slug(country);
    const current = input.delegateProfiles.find((profile) => profile.country === country || profile.id === id);
    const delegationTypeId = current?.delegationTypeId ?? 'member-state';
    if (!delegationTypeIds.has(delegationTypeId)) throw new Error(`Delegation ${country} references unknown type ${delegationTypeId}.`);
    return { id, country, displayName: current?.displayName.trim() || country, fictional: current?.fictional === true, delegationTypeId, stance: current?.stance.trim().slice(0, 4000) ?? '', behaviorProfile: current?.behaviorProfile.trim().slice(0, 4000) ?? '', communicationStyle: current?.communicationStyle.trim().slice(0, 240) ?? '', publicMetadata: { ...(current?.publicMetadata ?? {}) } };
  });
  return {
    ...input,
    title: input.title.trim(),
    committeeName: input.committeeName.trim(),
    committeeShortName: input.committeeShortName.trim(),
    agenda: input.agenda.trim(),
    defaultSeed: input.defaultSeed.trim(),
    delegations: countries,
    delegateProfiles: profiles,
    delegationTypes,
    procedureComponents,
    toolPolicy,
    allowedTools: [...new Set(input.allowedTools)],
    runDefaults,
    conferenceSchedule,
    draftResolutionPolicy,
    procedure: {
      ...input.procedure,
      rollCall,
      gsl,
    },
    resources: input.resources.map((resource) => ({ ...resource, text: cleanText(resource.text) })),
  };
}

function writeDraftDirectory(directory: string, draft: ScenarioEditorDraft): void {
  mkdirSync(join(directory, 'corpus', 'documents'), { recursive: true });
  mkdirSync(join(directory, 'delegates'), { recursive: true });
  const manifest = draft.resources.map((resource) => {
    const text = cleanText(resource.text);
    const localPath = resourcePath(resource);
    writeFileSync(join(directory, 'corpus', localPath), text, 'utf8');
    return {
      id: resource.id,
      title: resource.title,
      publisher: resource.publisher,
      published_date: resource.publishedDate,
      source_url: resource.sourceUrl,
      origin: resource.origin,
      retrieved_date: resource.retrievedDate,
      knowledge_date: resource.knowledgeDate,
      sha256: createHash('sha256').update(text).digest('hex'),
      local_path: localPath,
      document_type: resource.documentType,
    };
  });
  const scenarioYaml = {
    schema_version: 1,
    id: draft.id,
    title: draft.title,
    committee: { name: draft.committeeName, short_name: draft.committeeShortName || draft.committeeName },
    agenda: draft.agenda,
    knowledge_cutoff: draft.knowledgeCutoff,
    default_seed: draft.defaultSeed,
    roster: draft.delegations,
    delegation_types: delegationTypesToYaml(draft.delegationTypes),
    procedure_components: procedureComponentsToYaml(draft.procedureComponents),
    tool_policy: toolPolicyToYaml(draft.toolPolicy),
    required_extensions: draft.requiredExtensions,
    prompts: draft.prompts,
    allowed_tools: draft.allowedTools,
    run_defaults: scenarioRunDefaultsToYaml(draft.runDefaults),
    conference_schedule: conferenceScheduleToYaml(draft.conferenceSchedule),
    draft_resolution_policy: draftResolutionPolicyToYaml(draft.draftResolutionPolicy),
    procedure: {
      allowed_motions: draft.procedure.allowedMotions,
      precedence: draft.procedure.precedence.map((rule) => ({ motion_type: rule.motionType, priority: rule.priority, tie_break: rule.tieBreak })),
      allow_points_of_information: draft.procedure.allowPointsOfInformation,
      completion: { max_sessions: draft.procedure.maxSessions },
      cotw_empty_floor: draft.procedure.cotwEmptyFloor,
      fallback_caucus: {
        topic: draft.procedure.fallbackCaucus.topic,
        total_duration_seconds: draft.procedure.fallbackCaucus.totalDurationSeconds,
        speaker_time_seconds: draft.procedure.fallbackCaucus.speakerTimeSeconds,
      },
      bounds: {
        moderated_caucus: {
          min_total_seconds: draft.procedure.moderatedCaucus.minTotalSeconds,
          max_total_seconds: draft.procedure.moderatedCaucus.maxTotalSeconds,
          min_speaker_seconds: draft.procedure.moderatedCaucus.minSpeakerSeconds,
          max_speaker_seconds: draft.procedure.moderatedCaucus.maxSpeakerSeconds,
          minimum_complete_slots: draft.procedure.moderatedCaucus.minimumCompleteSlots,
        },
        unmoderated_caucus: {
          min_total_seconds: draft.procedure.unmoderatedCaucus.minTotalSeconds,
          max_total_seconds: draft.procedure.unmoderatedCaucus.maxTotalSeconds,
        },
        consultation_of_whole: {
          min_total_seconds: draft.procedure.consultationOfWhole.minTotalSeconds,
          max_total_seconds: draft.procedure.consultationOfWhole.maxTotalSeconds,
          min_turn_seconds: draft.procedure.consultationOfWhole.minTurnSeconds,
          max_turn_seconds: draft.procedure.consultationOfWhole.maxTurnSeconds,
        },
      },
      presentation: {
        presentation_seconds: draft.procedure.presentation.presentationSeconds,
        question_seconds: draft.procedure.presentation.questionSeconds,
        max_questions: draft.procedure.presentation.maxQuestions,
        answer_mode: draft.procedure.presentation.answerMode,
      },
      roll_call: {
        attendance_types: draft.procedure.rollCall.attendanceTypes.map((t) => ({
          id: t.id,
          label: t.label,
          can_abstain: t.canAbstain,
          can_vote: t.canVote,
          ...(t.description ? { description: t.description } : {}),
        })),
        defaults_by_delegation_type: draft.procedure.rollCall.defaultsByDelegationType,
      },
      gsl: {
        mode: draft.procedure.gsl.mode,
        ...(draft.procedure.gsl.percent !== undefined ? { percent: draft.procedure.gsl.percent } : {}),
        ...(draft.procedure.gsl.fixed !== undefined ? { fixed: draft.procedure.gsl.fixed } : {}),
        ...(draft.procedure.gsl.minSpeakers !== undefined ? { min_speakers: draft.procedure.gsl.minSpeakers } : {}),
        ...(draft.procedure.gsl.maxSpeakers !== undefined ? { max_speakers: draft.procedure.gsl.maxSpeakers } : {}),
        chair_can_override: draft.procedure.gsl.chairCanOverride,
        ...(draft.procedure.gsl.speakerSeconds !== undefined ? { speaker_seconds: draft.procedure.gsl.speakerSeconds } : {}),
      },
    },
  };
  writeFileSync(join(directory, 'scenario.yaml'), YAML.stringify(scenarioYaml), 'utf8');
  writeFileSync(join(directory, 'corpus', 'manifest.yaml'), YAML.stringify({ documents: manifest }), 'utf8');
  for (const profile of draft.delegateProfiles) {
    writeFileSync(join(directory, 'delegates', `${profile.id}.yaml`), YAML.stringify({ id: profile.id, country: profile.country, display_name: profile.displayName, fictional: profile.fictional, delegation_type_id: profile.delegationTypeId, ...(profile.stance ? { stance: profile.stance } : {}), ...(profile.behaviorProfile ? { behavior_profile: profile.behaviorProfile } : {}), ...(profile.communicationStyle ? { communication_style: profile.communicationStyle } : {}), ...(Object.keys(profile.publicMetadata).length ? { public_metadata: profile.publicMetadata } : {}) }), 'utf8');
  }
}

export function saveScenarioDraft(root: string, input: ScenarioEditorDraft, mode: 'create' | 'update'): ScenarioEditorDraft {
  const draft = validateScenarioEditorDraft(input);
  const rootPath = resolve(root);
  mkdirSync(rootPath, { recursive: true });
  const target = join(rootPath, draft.id);
  if (mode === 'create' && existsSync(target)) throw Object.assign(new Error('A scenario with this ID already exists.'), { code: 'scenario_conflict' });
  if (mode === 'update' && !existsSync(target)) throw Object.assign(new Error('The scenario does not exist.'), { code: 'scenario_not_found' });
  const staging = join(rootPath, `.draft-${draft.id}-${randomUUID()}`);
  let backup: string | undefined;
  try {
    writeDraftDirectory(staging, draft);
    if (existsSync(target)) {
      const backupRoot = join(rootPath, '.backups');
      mkdirSync(backupRoot, { recursive: true });
      backup = join(backupRoot, `${draft.id}-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`);
      renameSync(target, backup);
    }
    renameSync(staging, target);
  } catch (error) {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
    if (backup && !existsSync(target) && existsSync(backup)) renameSync(backup, target);
    throw error;
  }
  return draft;
}
