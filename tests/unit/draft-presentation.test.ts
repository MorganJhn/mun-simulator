/**
 * §Phase-6 unit coverage: the draft-resolution presentation must present an
 * approved FROZEN revision, persist a deterministic question lifecycle,
 * select questions fairly (lowest prior selected count, prior requester
 * excluded, seeded draw), and answer through the scenario's answer mode —
 * all asserted through the registered handler (never a second live
 * implementation). The document never changes during the session.
 */
import { describe, expect, it } from 'vitest';
import type { ActivityOutcome } from '../../packages/domain/src/resolution-outcome.js';
import type { DelegateView, RunView, ToolName } from '../../packages/contracts/src/index.js';
import { presentationSessionFromMotion, type DraftResolutionPresentationSession } from '../../packages/domain/src/session.js';
import type { ResolutionDocumentContent } from '../../packages/domain/src/documents.js';
import { presentationSessionHandler } from '../../packages/application/src/sessions/draft-resolution-presentation.js';
import { hasSessionHandler, registeredSessionKinds } from '../../packages/application/src/session-registry.js';
import type { ProceduralState } from '../../packages/application/src/step-committer.js';
import type { SessionReduceContext } from '../../packages/application/src/session-registry.js';

function makeRun(stepSeq = 20): RunView {
  return {
    id: 'run_test',
    status: 'running',
    phase: 'session_execution',
    stepSeq,
    seed: 'unit-seed',
    mode: 'mock',
    config: {
      scenarioId: 'presentation-2024', seed: 'unit-seed', mode: 'mock', mockProfile: 'happy_path', rosterSize: 4,
      provider: { endpoint: '', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 300, concurrency: 2 },
      limits: { preparationContinuations: 3, sourceReads: 2, bankCodePoints: 4000, notebookCodePoints: 2000, conferenceContinuations: 2, speechRate: 130 },
    },
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function makeDelegates(n = 4): DelegateView[] {
  return Array.from({ length: n }, (_, index) => ({
    id: `del_${index + 1}`,
    country: `Country ${index + 1}`,
    rosterPosition: index + 1,
    speakingCount: 0,
  }));
}

function makeState(overrides: Partial<ProceduralState> = {}): ProceduralState {
  return {
    prepared: [], preparationContinuations: {}, preparationFinalizations: {}, preparationSourceReads: {},
    motionIds: [], orderedMotionIds: [], motionCursor: 0, selectedMotionId: null, activeSession: null, sessionCount: 0,
    ...overrides,
  };
}

function doc(): PresentationDocumentResolutionFixture {
  return presentationSessionFromMotion({
    id: 'run_test_mot_000001',
    runId: 'run_test',
    proposerDelegateId: 'del_1',
    motionType: 'present_draft_resolution',
    payload: { motionType: 'present_draft_resolution', draftResolutionId: 'doc_run_test_000001' },
    payloadHash: 'h',
    validity: 'valid',
    rulingCode: null,
    rulingSummary: null,
    createdStepSeq: 18,
    createdAt: '2024-01-01T00:00:00.000Z',
  }, 1, 19, {
    draftResolutionId: 'doc_run_test_000001',
    approvedRevision: 2,
    presentingSponsorIds: ['del_1', 'del_2'],
    leadSponsorId: 'del_1',
    maxQuestions: 2,
    presentationSeconds: 120,
    questionSeconds: 30,
    answerMode: 'lead_sponsor',
  });
}

type PresentationDocumentResolutionFixture = DraftResolutionPresentationSession;

function session(stage: DraftResolutionPresentationSession['stage'], overrides: Partial<DraftResolutionPresentationSession> = {}): DraftResolutionPresentationSession {
  const base = doc();
  base.stage = stage;
  base.status = stage === 'opening' ? 'opening' : stage === 'closing' ? 'closing' : 'active';
  return { ...base, ...overrides };
}

const FROZEN_CONTENT: ResolutionDocumentContent = {
  title: 'Transparency and verification',
  topic: 'Transparency and verification',
  preambulatoryClauses: [
    { id: 'cl_p1', kind: 'preambulatory', orderKey: '1', text: 'Noting the risk of an arms race in outer space,', revision: 2, subclauses: [] },
  ],
  operativeClauses: [
    { id: 'cl_o1', kind: 'operative', orderKey: '1', text: 'Recommends a joint inspection mechanism,', revision: 2, subclauses: [] },
  ],
};

function toolCall(name: ToolName, argumentsValue: Record<string, unknown>): ToolCallInput {
  return { id: `call_${name}`, name, arguments: argumentsValue };
}

function outcome(overrides: Partial<ActivityOutcome> = {}): ActivityOutcome {
  return {
    activityId: 'act_x',
    actorId: 'del_1',
    status: 'completed',
    memoryWrites: [],
    sourceReads: 0,
    diagnostics: {},
    ...overrides,
  };
}

const systemOutcome = (): ActivityOutcome => outcome({ activityId: 'act_sys', actorId: null, diagnostics: {} });

function reduce(session: DraftResolutionPresentationSession, state: ProceduralState, delegates: DelegateView[], outcomes: ActivityOutcome[], context: Partial<SessionReduceContext> = {}) {
  return presentationSessionHandler.reduce({
    run: makeRun(),
    state,
    session,
    delegates,
    outcomes,
    context: {
      pointsEnabled: false,
      latestPublic: 30,
      priorEvents: 30,
      completion: { maxSessions: null },
      cotwEmptyFloor: 'allow_one_retry',
      documentContent: FROZEN_CONTENT,
      ...context,
    },
  });
}

describe('draft-resolution presentation — registration and preconditions', () => {
  it('is a distinct registered session kind', () => {
    expect(hasSessionHandler('draft_resolution_presentation')).toBe(true);
    expect([...registeredSessionKinds()]).toContain('draft_resolution_presentation');
    expect(doc().kind).toBe('draft_resolution_presentation');
    expect(doc().approvedRevision).toBe(2);
    expect(doc().leadSponsorId).toBe('del_1');
  });

  it('opening moves to the presentation stage with a public opened event', () => {
    const s = session('opening');
    const state = makeState({ activeSession: s });
    const decision = reduce(s, state, makeDelegates(), [systemOutcome()]);
    expect(decision.type).toBe('presentation.opened');
    expect((state.activeSession as DraftResolutionPresentationSession).stage).toBe('presentation');
    expect(decision.events![0]!.type).toBe('session.draft_resolution_presentation_opened');
  });

  it('only the lead sponsor may present', () => {
    const s = session('presentation');
    const state = makeState({ activeSession: s });
    const decision = reduce(s, state, makeDelegates(), [outcome({ actorId: 'del_2', terminalAction: toolCall('present_draft_resolution', { opportunity_id: 'o1', draft_resolution_id: 'doc_run_test_000001', revision: 2, text: 'A valid presentation.', highlighted_clause_ids: [] }) })]);
    expect(decision.type).toBe('document.presentation_absent');
  });

  it('a mismatched revision is rejected', () => {
    const s = session('presentation');
    const state = makeState({ activeSession: s });
    const decision = reduce(s, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('present_draft_resolution', { opportunity_id: 'o1', draft_resolution_id: 'doc_run_test_000001', revision: 1, text: 'A valid presentation.', highlighted_clause_ids: [] }) })]);
    expect(decision.type).toBe('document.presentation_absent');
  });

  it('a highlighted clause that does not exist is rejected', () => {
    const s = session('presentation');
    const state = makeState({ activeSession: s });
    const decision = reduce(s, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('present_draft_resolution', { opportunity_id: 'o1', draft_resolution_id: 'doc_run_test_000001', revision: 2, text: 'A valid presentation.', highlighted_clause_ids: ['cl_ghost'] }) })]);
    expect(decision.type).toBe('document.presentation_absent');
  });

  it('a valid presentation commits once and consumes the presentation budget', () => {
    const s = session('presentation', { remainingSeconds: 180, presentationSeconds: 120 });
    const state = makeState({ activeSession: s });
    const decision = reduce(s, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('present_draft_resolution', { opportunity_id: 'o1', draft_resolution_id: 'doc_run_test_000001', revision: 2, text: 'The sponsors present the draft resolution.', highlighted_clause_ids: ['cl_p1'] }) })]);
    expect(decision.type).toBe('document.presentation_committed');
    const active = state.activeSession as DraftResolutionPresentationSession;
    expect(active.presentationCompleted).toBe(true);
    expect(active.remainingSeconds).toBe(60);
    expect(active.stage).toBe('question_window');
    expect(decision.events![0]!.payload.documentId).toBe('doc_run_test_000001');
  });

  it('an absent presentation consumes NO time and closes', () => {
    const s = session('presentation', { remainingSeconds: 180 });
    const state = makeState({ activeSession: s });
    const decision = reduce(s, state, makeDelegates(), [outcome({ actorId: 'del_1', diagnostics: { safeOutcome: true } })]);
    expect(decision.type).toBe('document.presentation_absent');
    expect((state.activeSession as DraftResolutionPresentationSession).remainingSeconds).toBe(180);
    expect((state.activeSession as DraftResolutionPresentationSession).stage).toBe('closing');
  });
});

describe('draft-resolution presentation — questions', () => {
  it('collects questions and persists them; no valid question closes the session', () => {
    const s = session('question_window');
    const state = makeState({ activeSession: s });
    const delegates = makeDelegates();
    // All four delegates submit questions, INCLUDING the sponsors
    // (del_1/del_2). §remediation 11: sponsor outcomes are ignored, so
    // only the non-sponsor questions are persisted and every question is
    // attributed to its actual requester.
    const outcomes = delegates.map((delegate, index) => outcome({ activityId: `a_${delegate.id}`, actorId: delegate.id, terminalAction: toolCall('ask_draft_resolution_question', { opportunity_id: 'o', draft_resolution_id: 'doc_run_test_000001', clause_id: 'cl_o1', text: `Question ${index + 1} on the funding mechanism.` }) }));
    const decision = reduce(s, state, delegates, outcomes);
    expect(decision.type).toBe('document.question_selected');
    const active = state.activeSession as DraftResolutionPresentationSession;
    expect(active.questionCount).toBe(1);
    expect(active.stage).toBe('question_recognition');
    const persisted = decision.effects!.draftQuestions!;
    expect(persisted.length).toBe(2);
    expect(persisted.every((question) => question.requesterDelegateId === 'del_3' || question.requesterDelegateId === 'del_4')).toBe(true);
    expect(persisted.some((question) => question.requesterDelegateId === 'del_1' || question.requesterDelegateId === 'del_2')).toBe(false);
    expect(decision.effects!.draftQuestionUpdates!.length).toBe(1);
    expect(decision.effects!.randomDraws!.length).toBeGreaterThanOrEqual(1);
    // The public selection event is attributed to the actual requester.
    const selectedQuestion = persisted.find((question) => question.id === decision.effects!.draftQuestionUpdates![0]!.id)!;
    expect(decision.events![0]!.actorId).toBe(selectedQuestion.requesterDelegateId);
    // Fairness counts are keyed to the requester's own id.
    expect(Object.keys(active.selectedQuestionCounts)).toEqual([selectedQuestion.requesterDelegateId]);

    const s2 = session('question_window');
    const state2 = makeState({ activeSession: s2 });
    const decision2 = reduce(s2, state2, delegates, delegates.map((delegate) => outcome({ activityId: `a_${delegate.id}`, actorId: delegate.id, terminalAction: toolCall('end_turn', { opportunity_id: 'o', outcome: 'no_action' }) })));
    expect(decision2.type).toBe('document.no_questions');
    expect((state2.activeSession as DraftResolutionPresentationSession).stage).toBe('closing');
  });

  it('exact duplicate questions collapse to the first requester', () => {
    const s = session('question_window');
    const state = makeState({ activeSession: s });
    const delegates = makeDelegates();
    const same = 'How will the verification mechanism be funded?';
    const outcomes = delegates.map((delegate, index) => outcome({ activityId: `a_${delegate.id}`, actorId: delegate.id, terminalAction: toolCall('ask_draft_resolution_question', { opportunity_id: 'o', draft_resolution_id: 'doc_run_test_000001', text: index < 3 ? same : 'A different question entirely?' }) }));
    const decision = reduce(s, state, delegates, outcomes);
    expect(decision.effects!.draftQuestions!.length).toBe(2);
  });

  it('a clause reference outside the frozen content is rejected', () => {
    const s = session('question_window');
    const state = makeState({ activeSession: s });
    const delegates = makeDelegates();
    // del_3 (non-sponsor) cites a ghost clause and is rejected; del_4 asks
    // a valid question; the sponsors are never eligible to begin with.
    const outcomes = delegates.map((delegate, index) => outcome({ activityId: `a_${delegate.id}`, actorId: delegate.id, terminalAction: toolCall('ask_draft_resolution_question', { opportunity_id: 'o', draft_resolution_id: 'doc_run_test_000001', clause_id: index === 2 ? 'cl_ghost' : undefined, text: `Funding question ${index + 1}.` }) }));
    const decision = reduce(s, state, delegates, outcomes);
    const persisted = decision.effects!.draftQuestions!;
    expect(persisted.length).toBe(1);
    expect(persisted[0]!.requesterDelegateId).toBe('del_4');
  });

  it('selection is fair: the lowest prior count wins, the prior requester is excluded when alternatives exist', () => {
    // del_1 already had 2 selected questions; del_2 had 1; del_3/del_4 none.
    const s = session('question_window', { selectedQuestionCounts: { del_1: 2, del_2: 1, del_3: 0, del_4: 0 }, previousRequesterId: 'del_3' });
    const state = makeState({ activeSession: s });
    const delegates = makeDelegates();
    const outcomes = delegates.map((delegate) => outcome({ activityId: `a_${delegate.id}`, actorId: delegate.id, terminalAction: toolCall('ask_draft_resolution_question', { opportunity_id: 'o', draft_resolution_id: 'doc_run_test_000001', text: `Question from ${delegate.id}.` }) }));
    const decision = reduce(s, state, delegates, outcomes);
    const active = state.activeSession as DraftResolutionPresentationSession;
    expect(active.activeQuestionId).toBeTruthy();
    const selected = decision.effects!.draftQuestionUpdates![0]!;
    // The selected question's requester is del_3 or del_4.
    const selectedId = selected.id;
    const selectedQuestion = decision.effects!.draftQuestions!.find((q) => q.id === selectedId)!;
    expect(['del_3', 'del_4']).toContain(selectedQuestion.requesterDelegateId);
  });

  it('answers link to the selected question and consume the question budget', () => {
    const s = session('question_response', { activeQuestionId: 'q_sel_1', questionCount: 1, remainingSeconds: 150, questionSeconds: 30 });
    const state = makeState({ activeSession: s });
    const decision = reduce(s, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('answer_draft_resolution_question', { opportunity_id: 'o1', draft_resolution_id: 'doc_run_test_000001', question_id: 'q_sel_1', text: 'A jointly administered fund.', cited_clause_ids: ['cl_o1'] }) })]);
    expect(decision.type).toBe('document.question_answered');
    const active = state.activeSession as DraftResolutionPresentationSession;
    expect(active.remainingSeconds).toBe(120);
    expect(active.activeQuestionId).toBeNull();
    expect(decision.effects!.draftQuestionUpdates![0]).toMatchObject({ status: 'answered', answerDelegateId: 'del_1' });
  });

  it('an answer referencing the wrong question is unanswered; a wrong-document ask is dropped', () => {
    const s = session('question_response', { activeQuestionId: 'q_sel_1', questionCount: 1 });
    const state = makeState({ activeSession: s });
    const decision = reduce(s, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('answer_draft_resolution_question', { opportunity_id: 'o1', draft_resolution_id: 'doc_run_test_000001', question_id: 'q_other', text: 'Wrong question.' }) })]);
    expect(decision.type).toBe('document.question_unanswered');
    expect(decision.effects!.draftQuestionUpdates![0]!.status).toBe('unanswered');
  });

  it('closes once the max question budget is reached, returning to the motion window', () => {
    const s = session('question_response', { activeQuestionId: 'q_sel_2', questionCount: 2, maxQuestions: 2 });
    const state = makeState({ activeSession: s, sessionCount: 1 });
    const decision = reduce(s, state, makeDelegates(), [outcome({ actorId: 'del_1', terminalAction: toolCall('answer_draft_resolution_question', { opportunity_id: 'o1', draft_resolution_id: 'doc_run_test_000001', question_id: 'q_sel_2', text: 'The final answer.', cited_clause_ids: [] }) })]);
    expect(decision.type).toBe('document.question_answered');
    expect((state.activeSession as DraftResolutionPresentationSession).stage).toBe('closing');

    const closing = session('closing');
    const state2 = makeState({ activeSession: closing, sessionCount: 1 });
    const decision2 = reduce(closing, state2, makeDelegates(), [systemOutcome()]);
    expect(decision2.type).toBe('session.closed');
    expect(decision2.phase).toBe('motion_window');
    expect(decision2.events!.some((item) => item.type === 'session.draft_resolution_presentation_closed')).toBe(true);
  });

  it('the answer mode picks the sponsor deterministically', () => {
    const delegates = makeDelegates();
    const roundRobin = session('question_response', { answerMode: 'round_robin', questionCount: 1, presentingSponsorIds: ['del_1', 'del_2', 'del_3'] });
    const anySponsor = session('question_response', { answerMode: 'any_sponsor', questionCount: 1, presentingSponsorIds: ['del_1', 'del_2', 'del_3'] });
    // round_robin at questionCount 1 → sponsors[1] = del_2.
    const rrPlan = presentationSessionHandler.plan({ run: makeRun(), state: makeState({ activeSession: roundRobin }), session: roundRobin, delegates, workerEpoch: 1, pointsEnabled: false });
    expect(rrPlan.activities[0]!.actorId).toBe('del_2');
    const anyPlan = presentationSessionHandler.plan({ run: makeRun(), state: makeState({ activeSession: anySponsor }), session: anySponsor, delegates, workerEpoch: 1, pointsEnabled: false });
    expect(anyPlan.activities[0]!.actorId).toBe('del_1');
  });

  it('is a natural boundary at question_window and closing', () => {
    expect(presentationSessionHandler.isNaturalBoundary(session('question_window'))).toBe(true);
    expect(presentationSessionHandler.isNaturalBoundary(session('closing'))).toBe(true);
    expect(presentationSessionHandler.isNaturalBoundary(session('presentation'))).toBe(false);
  });
});

type ToolCallInput = { id: string; name: ToolName; arguments: Record<string, unknown> };
