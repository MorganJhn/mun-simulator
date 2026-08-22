import { describe, expect, it } from 'vitest';
import { validateScenarioEditorDraft } from '../../packages/scenario/src/editor.js';
import { DEFAULT_DELEGATION_TYPES, legacyProcedureComponents } from '../../packages/scenario/src/extensibility.js';
import { DEFAULT_DRAFT_RESOLUTION_POLICY, DEFAULT_CONFERENCE_SCHEDULE } from '../../packages/scenario/src/conference-schedule.js';
import { DEFAULT_SCENARIO_RUN_DEFAULTS } from '../../packages/scenario/src/run-defaults.js';
import type { ScenarioEditorDraft } from '../../packages/scenario/src/editor.js';

function makeValidDraft(): ScenarioEditorDraft {
  const date = '2025-01-01';
  const allowedMotions = ['moderated_caucus', 'unmoderated_caucus', 'present_draft_resolution'] as const;
  const precedence = [
    { motionType: 'present_draft_resolution' as const, priority: 400, tieBreak: 'submission_order' as const },
    { motionType: 'consultation_of_whole' as const, priority: 300, tieBreak: 'longer_duration' as const },
    { motionType: 'moderated_caucus' as const, priority: 200, tieBreak: 'longer_duration' as const },
    { motionType: 'unmoderated_caucus' as const, priority: 100, tieBreak: 'longer_duration' as const },
  ];
  const procedureConfiguration = {
    moderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1200, minSpeakerSeconds: 15, maxSpeakerSeconds: 180, minimumCompleteSlots: 1 },
    unmoderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1500 },
    consultationOfWhole: { minTotalSeconds: 60, maxTotalSeconds: 1800, minTurnSeconds: 15, maxTurnSeconds: 180 },
  };
  const presentation = { presentationSeconds: 180, questionSeconds: 30, maxQuestions: 3, answerMode: 'lead_sponsor' as const };
  const procedureComponents = legacyProcedureComponents([...allowedMotions], precedence, procedureConfiguration, presentation);
  const allowedTools = [
    'search_sources', 'read_source', 'read_research_bank', 'write_research_bank', 'write_position_paper', 'end_preparation',
    'read_conference_notes', 'write_conference_notes', 'read_transcript', 'inspect_current_state',
    'set_draft_resolution_role',
    'read_direct_notes', 'send_direct_note',
    'read_diplomatic_channels', 'send_channel_message',
    'raise_motion', 'request_floor', 'give_speech', 'raise_point', 'answer_point', 'cast_vote', 'end_turn',
    'submit_room_turn', 'present_draft_resolution',
    'ask_draft_resolution_question', 'answer_draft_resolution_question',
  ] as unknown as ScenarioEditorDraft['allowedTools'];
  return {
    schemaVersion: 1,
    id: 'test-scenario',
    title: 'Test Scenario',
    committeeName: 'Test Committee',
    committeeShortName: 'TC',
    agenda: 'Test agenda',
    knowledgeCutoff: date,
    defaultSeed: 'seed-1',
    delegations: ['Alpha', 'Beta', 'Gamma'],
    delegateProfiles: [
      { id: 'alpha', country: 'Alpha', displayName: 'Alpha', fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', communicationStyle: '', publicMetadata: {} },
      { id: 'beta', country: 'Beta', displayName: 'Beta', fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', communicationStyle: '', publicMetadata: {} },
      { id: 'gamma', country: 'Gamma', displayName: 'Gamma', fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', communicationStyle: '', publicMetadata: {} },
    ],
    delegationTypes: structuredClone(DEFAULT_DELEGATION_TYPES),
    procedureComponents,
    toolPolicy: { enabledToolIds: allowedTools.map((t) => `core.tool.${String(t).replaceAll('_','-')}`), budgets: {}, configurations: {} },
    requiredExtensions: [],
    prompts: { protocol: '', assignment: '', preparation: '', conference: '' },
    allowedTools,
    runDefaults: structuredClone(DEFAULT_SCENARIO_RUN_DEFAULTS),
    conferenceSchedule: structuredClone(DEFAULT_CONFERENCE_SCHEDULE),
    draftResolutionPolicy: structuredClone(DEFAULT_DRAFT_RESOLUTION_POLICY),
    procedure: {
      allowedMotions: [...allowedMotions],
      precedence,
      allowPointsOfInformation: true,
      maxSessions: 2,
      cotwEmptyFloor: 'allow_one_retry' as const,
      fallbackCaucus: { topic: '', totalDurationSeconds: 300, speakerTimeSeconds: 60 },
      ...procedureConfiguration,
      presentation,
      rollCall: {
        attendanceTypes: [
          { id: 'present', label: 'Present', canAbstain: true, canVote: true },
          { id: 'present_and_voting', label: 'Present and Voting', canAbstain: false, canVote: true },
        ],
        defaultsByDelegationType: {},
      },
      gsl: { mode: 'fixed' as const, fixed: 5, chairCanOverride: true, speakerSeconds: 60 },
    },
    resources: [
      { id: 'background-guide', title: 'Background guide', publisher: 'Scenario author', publishedDate: date, sourceUrl: 'local:harness/background-guide', origin: 'harness' as const, retrievedDate: date, knowledgeDate: date, documentType: 'guide', text: '# Background guide\n\nDefine issue.' },
      { id: 'rules-excerpt', title: 'Rules of procedure', publisher: 'Scenario author', publishedDate: date, sourceUrl: 'local:harness/rules', origin: 'harness' as const, retrievedDate: date, knowledgeDate: date, documentType: 'rules', text: '# Rules\n\nDefine procedure.' },
    ],
  };
}

describe('scenario editor roll call', () => {
  it('rejects duplicate attendance type ids', () => {
    const draft = makeValidDraft();
    draft.procedure.rollCall.attendanceTypes = [
      { id: 'present', label: 'Present', canAbstain: true, canVote: true },
      { id: 'present', label: 'Dup', canAbstain: true, canVote: true },
    ];
    expect(() => validateScenarioEditorDraft(draft)).toThrow(/duplicate attendance/i);
  });
});
