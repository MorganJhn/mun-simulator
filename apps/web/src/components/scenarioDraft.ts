import { DEFAULT_SCENARIO_RUN_DEFAULTS, normalizeScenarioRunDefaults } from '../../../../packages/scenario/src/run-defaults.js';
import { DEFAULT_CONFERENCE_SCHEDULE, DEFAULT_DRAFT_RESOLUTION_POLICY, normalizeConferenceSchedule, normalizeDraftResolutionPolicy } from '../../../../packages/scenario/src/conference-schedule.js';
import { DEFAULT_DELEGATION_TYPES, legacyProcedureComponents, normalizeDelegationTypes, normalizeProcedureComponents, normalizeScenarioToolPolicy } from '../../../../packages/scenario/src/extensibility.js';
import type { ScenarioEditorDraft, ScenarioToolName } from '../types.js';

/** Lightweight draft factories (no React/lucide deps) so App can lazy-load
 * the heavy ScenarioEditor component without pulling it into the main
 * bundle for these synchronous helpers. */

export const ALL_TOOLS: ScenarioToolName[] = [
  'search_sources', 'read_source', 'read_research_bank', 'write_research_bank', 'write_position_paper', 'end_preparation',
  'read_conference_notes', 'write_conference_notes', 'read_transcript', 'inspect_current_state',
  'set_draft_resolution_role',
  'read_direct_notes', 'send_direct_note',
  'read_diplomatic_channels', 'send_channel_message', 'read_room_messages', 'read_crisis_updates', 'submit_crisis_response',
  'raise_motion', 'request_floor', 'give_speech', 'raise_point', 'answer_point', 'cast_vote', 'end_turn',
  'submit_room_turn', 'request_cotw_floor', 'give_cotw_speech', 'present_draft_resolution',
  'ask_draft_resolution_question', 'answer_draft_resolution_question',
];

export const DEFAULT_TOOLS = ALL_TOOLS.filter((tool) => !['request_cotw_floor', 'give_cotw_speech', 'read_crisis_updates', 'submit_crisis_response'].includes(tool));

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

function defaultRunSettings(): ScenarioEditorDraft['runDefaults'] {
  return {
    documentTemplateIds: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.documentTemplateIds },
    messaging: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.messaging },
    diplomacy: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.diplomacy },
    limits: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.limits },
    providerResilience: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.providerResilience },
  };
}

export function slug(value: string): string {
  return value.toLocaleLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, '');
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function newScenarioDraft(): ScenarioEditorDraft {
  const date = today();
  const profile = (country: string): ScenarioEditorDraft['delegateProfiles'][number] => ({ id: slug(country), country, displayName: country, fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', communicationStyle: '', publicMetadata: {} });
  const allowedMotions = ['moderated_caucus', 'unmoderated_caucus', 'present_draft_resolution'] as const;
  const precedence: ScenarioEditorDraft['procedure']['precedence'] = [
    { motionType: 'present_draft_resolution', priority: 400, tieBreak: 'submission_order' },
    { motionType: 'consultation_of_whole', priority: 300, tieBreak: 'longer_duration' },
    { motionType: 'moderated_caucus', priority: 200, tieBreak: 'longer_duration' },
    { motionType: 'unmoderated_caucus', priority: 100, tieBreak: 'longer_duration' },
  ];
  const procedureConfiguration = {
    moderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1200, minSpeakerSeconds: 15, maxSpeakerSeconds: 180, minimumCompleteSlots: 1 },
    unmoderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1500 },
    consultationOfWhole: { minTotalSeconds: 60, maxTotalSeconds: 1800, minTurnSeconds: 15, maxTurnSeconds: 180 },
  };
  const presentation = { presentationSeconds: 180, questionSeconds: 30, maxQuestions: 3, answerMode: 'lead_sponsor' as const };
  return {
    schemaVersion: 1,
    id: 'new-committee',
    title: 'New committee scenario',
    committeeName: 'United Nations Committee',
    committeeShortName: 'UN Committee',
    agenda: '',
    knowledgeCutoff: date,
    defaultSeed: 'committee-v1',
    delegations: ['China', 'France', 'United States'],
    delegateProfiles: ['China', 'France', 'United States'].map(profile),
    delegationTypes: structuredClone(DEFAULT_DELEGATION_TYPES),
    procedureComponents: legacyProcedureComponents([...allowedMotions], precedence, procedureConfiguration, presentation),
    toolPolicy: normalizeScenarioToolPolicy(undefined, [...DEFAULT_TOOLS]),
    requiredExtensions: [],
    prompts: { protocol: '', assignment: '', preparation: '', conference: '' },
    allowedTools: [...DEFAULT_TOOLS],
    runDefaults: defaultRunSettings(),
    conferenceSchedule: normalizeConferenceSchedule(DEFAULT_CONFERENCE_SCHEDULE),
    draftResolutionPolicy: normalizeDraftResolutionPolicy(DEFAULT_DRAFT_RESOLUTION_POLICY),
    procedure: {
      allowedMotions: [...allowedMotions],
      precedence,
      allowPointsOfInformation: true,
      maxSessions: 2,
      cotwEmptyFloor: 'allow_one_retry',
      fallbackCaucus: { topic: '', totalDurationSeconds: 300, speakerTimeSeconds: 60 },
      ...procedureConfiguration,
      presentation,
      rollCall: structuredClone(DEFAULT_ROLL_CALL),
      gsl: structuredClone(DEFAULT_GSL),
    },
    resources: [
      { id: 'background-guide', title: 'Background guide', publisher: 'Scenario author', publishedDate: date, sourceUrl: 'local:harness/background-guide', origin: 'harness', retrievedDate: date, knowledgeDate: date, documentType: 'guide', text: '# Background guide\n\nDefine the issue, key terms, history, and questions that delegates must research.' },
      { id: 'rules-excerpt', title: 'Rules of procedure', publisher: 'Scenario author', publishedDate: date, sourceUrl: 'local:harness/rules', origin: 'harness', retrievedDate: date, knowledgeDate: date, documentType: 'rules', text: '# Rules of procedure\n\nDefine the committee procedure available to delegates.' },
    ],
  };
}

/** Keep older imported drafts and hot-reloaded editor state safe as the editor schema grows. */
export function normalizeScenarioDraft(value: ScenarioEditorDraft): ScenarioEditorDraft {
  const blank = newScenarioDraft();
  const procedure = value.procedure ?? blank.procedure;
  return {
    ...blank,
    ...value,
    delegations: Array.isArray(value.delegations) ? value.delegations : blank.delegations,
    delegateProfiles: Array.isArray(value.delegateProfiles) ? value.delegateProfiles : blank.delegateProfiles,
    delegationTypes: normalizeDelegationTypes(value.delegationTypes),
    procedureComponents: normalizeProcedureComponents(value.procedureComponents, blank.procedureComponents),
    toolPolicy: normalizeScenarioToolPolicy(value.toolPolicy, Array.isArray(value.allowedTools) ? value.allowedTools : blank.allowedTools),
    requiredExtensions: Array.isArray(value.requiredExtensions) ? value.requiredExtensions : [],
    prompts: { ...blank.prompts, ...(value.prompts ?? {}) },
    allowedTools: Array.isArray(value.allowedTools) ? value.allowedTools : blank.allowedTools,
    resources: Array.isArray(value.resources) ? value.resources : blank.resources,
    runDefaults: normalizeScenarioRunDefaults(value.runDefaults),
    conferenceSchedule: normalizeConferenceSchedule(value.conferenceSchedule),
    draftResolutionPolicy: normalizeDraftResolutionPolicy(value.draftResolutionPolicy),
    procedure: {
      ...blank.procedure,
      ...procedure,
      allowedMotions: Array.isArray(procedure.allowedMotions) ? procedure.allowedMotions : blank.procedure.allowedMotions,
      precedence: Array.isArray(procedure.precedence) ? procedure.precedence : blank.procedure.precedence,
      fallbackCaucus: { ...blank.procedure.fallbackCaucus, ...(procedure.fallbackCaucus ?? {}) },
      moderatedCaucus: { ...blank.procedure.moderatedCaucus, ...(procedure.moderatedCaucus ?? {}) },
      unmoderatedCaucus: { ...blank.procedure.unmoderatedCaucus, ...(procedure.unmoderatedCaucus ?? {}) },
      consultationOfWhole: { ...blank.procedure.consultationOfWhole, ...(procedure.consultationOfWhole ?? {}) },
      presentation: { ...blank.procedure.presentation, ...(procedure.presentation ?? {}) },
      rollCall: (procedure as unknown as { rollCall?: ScenarioEditorDraft['procedure']['rollCall']; roll_call?: ScenarioEditorDraft['procedure']['rollCall'] }).rollCall
        ?? (procedure as unknown as { roll_call?: ScenarioEditorDraft['procedure']['rollCall'] }).roll_call
        ?? structuredClone(DEFAULT_ROLL_CALL),
      gsl: (procedure as unknown as { gsl?: ScenarioEditorDraft['procedure']['gsl'] }).gsl ?? structuredClone(DEFAULT_GSL),
    },
  };
}
