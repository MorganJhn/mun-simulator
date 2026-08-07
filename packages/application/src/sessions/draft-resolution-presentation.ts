/**
 * Draft-resolution presentation session handler (Phase 6).
 *
 * Presents an approved FROZEN draft resolution and conducts bounded,
 * deterministic questions. The document NEVER changes during the session
 * (the backend edit-mode mapping keeps it frozen; this handler never emits
 * document effects).
 *
 * Stage machine: opening → presentation → question_window →
 * question_recognition → question_response → question_window (loop) →
 * closing.
 *
 * - presentation: the lead sponsor must deliver present_draft_resolution
 *   against the approved revision; highlighted clauses must exist in the
 *   frozen content. Time is commit-only: remainingSeconds -=
 *   presentationSeconds exactly once on commit.
 * - question_window: non-sponsors ask questions (exact-duplicate questions
 *   collapse); selection is deterministic — lowest prior selected-question
 *   count, the immediately-prior requester excluded when alternatives
 *   exist, seeded draw among ties (presentation_question_selection).
 * - question_response: the scenario's answer mode picks the answering
 *   sponsor deterministically; a valid answer links to the selected
 *   question and consumes questionSeconds.
 * - closing: returns to the motion window; the document stays approved and
 *   frozen.
 */
import type { DelegateView, RunView } from '../../../contracts/src/index.js';
import { DeterministicIdGenerator } from '../../../persistence/src/index.js';
import type { ActivityOutcome } from '../../../domain/src/resolution-outcome.js';
import { committeeCompletionReached, type CommitteeCompletionPolicy, type DraftResolutionPresentationSession } from '../../../domain/src/session.js';
import { evaluateSpeech } from '../../../domain/src/procedure.js';
import { deterministicPick } from '../../../domain/src/prng.js';
import { sha256Canonical } from '../../../domain/src/canonical-json.js';
import { findClause } from '../../../domain/src/document-operations.js';
import type { ResolutionDocumentContent } from '../../../domain/src/documents.js';
import type { PlannedActivity, ResolutionPlan } from '../../../domain/src/resolution-plan.js';
import type { CommitEffects } from '../../../persistence/src/index.js';
import { drawEffect, resetMotionWindowState, type StepDecision } from '../resolution-reducer.js';
import { sessionClosureDecision, sessionWindowExpirations, type SessionHandler } from '../session-registry.js';
import type { ProceduralState, StepEvent } from '../step-committer.js';

const ids = new DeterministicIdGenerator();

const event = (visibility: 'public' | 'delegate_private' | 'system' | 'debug', type: string, content: string, actorId: string | null = null, payload: Record<string, unknown> = {}): StepEvent => ({ visibility, type, content, actorId, payload });

/** One planned system activity (chair/system transition, no provider work). */
function systemActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, activityType: string, triggerRef?: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: null, activityType: activityType as PlannedActivity['activityType'], triggerType: 'system', ...(triggerRef ? { triggerRef } : {}), ordinal, required: true };
}

/** One planned delegate activity (provider work for the named delegate). */
function delegateActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, delegate: DelegateView, activityType: string, reason: string, opportunityId: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: delegate.id, activityType: activityType as PlannedActivity['activityType'], triggerType: 'procedural', triggerRef: opportunityId, opportunityId, ordinal, required: true };
}

function plan(run: RunView, workerEpoch: number, retryOrdinal: number, activities: PlannedActivity[]): ResolutionPlan {
  return { runId: run.id, intendedStepSeq: run.stepSeq + 1, phaseBefore: run.phase, resolutionType: 'session_execution', commitPolicy: 'all_settled', workerEpoch, retryOrdinal, activities };
}

/** One delegate activity (mirrors planOneDelegate's single-activity shape). */
function planOneDelegate(run: RunView, workerEpoch: number, delegate: DelegateView, activityType: string, reason: string, retryOrdinal = 1, opportunityId?: string): ResolutionPlan {
  return plan(run, workerEpoch, retryOrdinal, [delegateActivity(run, workerEpoch, 1, retryOrdinal, delegate, activityType, reason, opportunityId ?? `opp_${run.stepSeq + 1}_${delegate.id}`)]);
}

/** One delegate activity per delegate, ordinals in roster order. */
function planDelegateBatch(run: RunView, workerEpoch: number, delegates: DelegateView[], activityType: string, reason: string, retryOrdinal = 1): ResolutionPlan {
  const activities = delegates.map((delegate, index) => delegateActivity(run, workerEpoch, index + 1, retryOrdinal, delegate, activityType, reason, `opp_${reason}_${run.stepSeq + 1}_${delegate.id}`));
  return plan(run, workerEpoch, retryOrdinal, activities);
}

/** §Phase-6: a session-stage decision — the run phase never leaves
 * `session_execution`; the mutated session is serialized into both
 * state_json and the committee_sessions row via sessionUpdates. */
function update(state: ProceduralState, session: DraftResolutionPresentationSession, type: string, summary: string, events: StepEvent[], extraEffects?: CommitEffects): StepDecision {
  const active = state.activeSession as DraftResolutionPresentationSession;
  return {
    type,
    summary,
    phase: 'session_execution',
    events,
    effects: {
      ...extraEffects,
      sessionUpdates: [{
        sessionId: session.id,
        stage: active.stage,
        remainingSeconds: active.remainingSeconds,
        stateJson: JSON.stringify(active),
        status: active.status,
      }],
    },
  };
}

/** §Phase-6: deterministic answering sponsor for the answer mode. */
function answerSponsorFor(session: DraftResolutionPresentationSession, delegates: DelegateView[]): DelegateView | undefined {
  const sponsors = session.presentingSponsorIds.map((id) => delegates.find((delegate) => delegate.id === id)).filter((item): item is DelegateView => item !== undefined);
  if (!sponsors.length) return undefined;
  switch (session.answerMode) {
    case 'any_sponsor':
      return sponsors[0]!;
    case 'round_robin':
      return sponsors[session.questionCount % sponsors.length]!;
    case 'lead_sponsor':
    default:
      return sponsors.find((sponsor) => sponsor.id === session.leadSponsorId) ?? sponsors[0]!;
  }
}

/** Normalize a question for exact-deduplication (trim + collapse space). */
function normalizeQuestionText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** §remediation 11: the single participant selector — non-sponsors only.
 * Used by BOTH the planner (who gets invoked) and the reducer (who the
 * outcomes may be attributed to), so the invocation set and the
 * attribution set can never drift. */
function eligibleQuestioners(session: DraftResolutionPresentationSession, delegates: DelegateView[]): DelegateView[] {
  return delegates.filter((delegate) => !session.presentingSponsorIds.includes(delegate.id));
}

function reducePresentation(run: RunView, state: ProceduralState, session: DraftResolutionPresentationSession, delegates: DelegateView[], outcome: ActivityOutcome, content: ResolutionDocumentContent | undefined): StepDecision {
  const active = state.activeSession as DraftResolutionPresentationSession;
  const absent = (message: string): StepDecision => {
    active.stage = 'closing';
    active.status = 'closing';
    return update(state, session, 'document.presentation_absent', 'document.presentation_absent', [event('public', 'document.presentation_absent', message)]);
  };
  const tool = outcome.terminalAction;
  if (outcome.actorId === null) {
    return absent('No sponsor was available to present.');
  }
  const delegate = delegates.find((item) => item.id === outcome.actorId)!;
  if (outcome.diagnostics.safeOutcome === true || !tool || tool.name !== 'present_draft_resolution') {
    return absent('The sponsors do not deliver a valid presentation.');
  }
  // Validation: lead sponsor only, exact document + revision, and every
  // highlighted clause must exist in the frozen content.
  if (delegate.id !== session.leadSponsorId) {
    return absent('Only the selected lead sponsor may present.');
  }
  if (String(tool.arguments.draft_resolution_id ?? '') !== session.draftResolutionId || Number(tool.arguments.revision) !== session.approvedRevision) {
    return absent('The presentation references the wrong approved revision.');
  }
  const highlighted = Array.isArray(tool.arguments.highlighted_clause_ids) ? tool.arguments.highlighted_clause_ids as string[] : [];
  if (content && highlighted.some((clauseId) => !findClause(content, clauseId))) {
    return absent('A highlighted clause does not exist.');
  }
  const text = String(tool.arguments.text ?? '');
  const evaluated = evaluateSpeech(text, session.presentationSeconds, run.config.limits.speechRate);
  // Commit-only time: only a committed presentation consumes the budget.
  if (evaluated.kind === 'reject') {
    return absent('The sponsors do not deliver a valid presentation.');
  }
  active.presentationCompleted = true;
  active.remainingSeconds -= session.presentationSeconds;
  active.stage = 'question_window';
  return update(state, session, 'document.presentation_committed', 'document.presentation_committed', [
    event('public', 'document.presentation_committed', evaluated.published, session.leadSponsorId ?? null, { documentId: session.draftResolutionId, sessionId: session.id, revision: session.approvedRevision, highlightedClauseIds: highlighted }),
    ...(evaluated.kind === 'cutoff' ? [event('public', 'chair.speech_cutoff', 'The Chair calls the sponsors to order at the time limit.', session.leadSponsorId ?? null)] : []),
  ]);
}

/** §Phase-6: one collected presentation question, pending persistence. */
export interface PendingDraftQuestion {
  id: string;
  runId: string;
  sessionId: string;
  documentId: string;
  requesterDelegateId: string;
  questionText: string;
  questionHash: string;
  clauseId: string | null;
  status: 'submitted';
  createdStepSeq: number;
}

/** One outcome → a pending question (null when the delegate asked nothing
 * valid). Validation: the ask references THIS document; clause_id must
 * exist in the frozen content. */
function questionFromOutcome(session: DraftResolutionPresentationSession, delegate: DelegateView, outcome: ActivityOutcome, content: ResolutionDocumentContent | undefined, runId: string, stepSeq: number): PendingDraftQuestion | null {
  const tool = outcome.terminalAction;
  if (outcome.diagnostics.safeOutcome === true || !tool || tool.name !== 'ask_draft_resolution_question') return null;
  if (String(tool.arguments.draft_resolution_id ?? '') !== session.draftResolutionId) return null;
  const clauseId = tool.arguments.clause_id === undefined || tool.arguments.clause_id === null ? null : String(tool.arguments.clause_id);
  if (clauseId !== null && content && !findClause(content, clauseId)) return null;
  const text = String(tool.arguments.text ?? '').trim();
  if (!text) return null;
  const requesterOrdinal = delegate.rosterPosition;
  const id = `q_${runId}_ses_${String(session.questionCount + 1).padStart(3, '0')}_r${String(requesterOrdinal).padStart(2, '0')}_s${String(stepSeq).padStart(8, '0')}`;
  return {
    id,
    runId,
    sessionId: session.id,
    documentId: session.draftResolutionId,
    requesterDelegateId: delegate.id,
    questionText: text,
    questionHash: sha256Canonical(text.trim().replace(/\s+/g, ' ')),
    clauseId,
    status: 'submitted',
    createdStepSeq: stepSeq,
  };
}

/** Exact-duplicate questions collapse to the first in roster order. */
function deduplicateQuestions(questions: PendingDraftQuestion[]): PendingDraftQuestion[] {
  const seen = new Set<string>();
  const out: Array<NonNullable<ReturnType<typeof questionFromOutcome>>> = [];
  for (const question of questions) {
    const key = `${question.clauseId ?? ''}|${question.questionHash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(question);
  }
  return out;
}

function reduceQuestionWindow(run: RunView, state: ProceduralState, session: DraftResolutionPresentationSession, delegates: DelegateView[], outcomes: ActivityOutcome[], content: ResolutionDocumentContent | undefined): StepDecision {
  const active = state.activeSession as DraftResolutionPresentationSession;
  // §remediation 11: outcomes resolve through the ACTOR, not the array
  // index — the planner invokes only non-sponsors, so index mapping would
  // attribute the first non-sponsor question to the first roster position
  // (a sponsor). Outcomes from absent or ineligible actors are ignored.
  const questioners = eligibleQuestioners(session, delegates);
  const questions = deduplicateQuestions(outcomes.flatMap((outcome) => {
    const delegate = delegates.find((item) => item.id === outcome.actorId);
    if (!delegate || !questioners.some((item) => item.id === delegate.id)) return [];
    const question = questionFromOutcome(session, delegate, outcome, content, run.id, run.stepSeq + 1);
    return question ? [question] : [];
  }));
  const createEffects: CommitEffects = questions.length ? { draftQuestions: questions } : {};
  if (!questions.length) {
    active.stage = 'closing';
    active.status = 'closing';
    return update(state, session, 'document.no_questions', 'document.no_questions', [event('public', 'document.no_questions', 'No delegation submits a question.')], createEffects);
  }
  // Fairness: lowest prior selected count; prior requester excluded when
  // alternatives exist; seeded draw among ties.
  const selected = active.selectedQuestionCounts;
  const low = Math.min(...questions.map((question) => selected[question.requesterDelegateId] ?? 0));
  let candidates = questions.filter((question) => (selected[question.requesterDelegateId] ?? 0) === low);
  if (active.previousRequesterId && candidates.length > 1 && candidates.some((question) => question.requesterDelegateId === active.previousRequesterId)) {
    const without = candidates.filter((question) => question.requesterDelegateId !== active.previousRequesterId);
    if (without.length > 0) candidates = without;
  }
  const picked = deterministicPick(run.seed, 'presentation_question_selection', run.stepSeq + 1, candidates.map((question) => question.id));
  const drawEffects = [drawEffect(run.id, run.stepSeq + 1, 'presentation_question_selection', candidates.map((question) => question.id), picked.seed, picked.result)];
  const selectedQuestion = candidates.find((question) => question.id === picked.result) ?? candidates[0]!;
  active.activeQuestionId = selectedQuestion.id;
  active.pendingQuestionIds = questions.map((question) => question.id);
  active.previousRequesterId = selectedQuestion.requesterDelegateId;
  active.selectedQuestionCounts[selectedQuestion.requesterDelegateId] = (selectedQuestion.requesterDelegateId === undefined ? 0 : (selected[selectedQuestion.requesterDelegateId] ?? 0)) + 1;
  active.questionCount += 1;
  active.stage = 'question_recognition';
  return update(state, session, 'document.question_selected', 'document.question_selected', [
    event('public', 'document.question_selected', selectedQuestion.questionText, selectedQuestion.requesterDelegateId, { questionId: selectedQuestion.id, documentId: session.draftResolutionId, clauseId: selectedQuestion.clauseId, seed: picked.seed }),
  ], {
    ...createEffects,
    draftQuestionUpdates: [{ id: selectedQuestion.id, runId: run.id, status: 'selected', stepSeq: run.stepSeq + 1 }],
    randomDraws: drawEffects,
  });
}

function reduceQuestionResponse(run: RunView, state: ProceduralState, session: DraftResolutionPresentationSession, delegates: DelegateView[], outcome: ActivityOutcome): StepDecision {
  const active = state.activeSession as DraftResolutionPresentationSession;
  const questionId = active.activeQuestionId;
  const unanswered = (message: string): StepDecision => {
    const updates: CommitEffects['draftQuestionUpdates'] = questionId ? [{ id: questionId, runId: run.id, status: 'unanswered', stepSeq: run.stepSeq + 1 }] : [];
    active.activeQuestionId = null;
    active.stage = active.questionCount >= active.maxQuestions ? 'closing' : 'question_window';
    if (active.stage === 'closing') active.status = 'closing';
    return update(state, session, 'document.question_unanswered', 'document.question_unanswered', [event('public', 'document.question_unanswered', message, null, { questionId } )], updates.length ? { draftQuestionUpdates: updates } : undefined);
  };
  const tool = outcome.terminalAction;
  if (outcome.actorId === null || outcome.diagnostics.safeOutcome === true || !tool || tool.name !== 'answer_draft_resolution_question') {
    return unanswered('The sponsors do not answer the question.');
  }
  if (String(tool.arguments.question_id ?? '') !== questionId || String(tool.arguments.draft_resolution_id ?? '') !== session.draftResolutionId) {
    return unanswered('The answer references the wrong question.');
  }
  const answer = String(tool.arguments.text ?? '').trim();
  if (!answer) return unanswered('The sponsors do not answer the question.');
  // Commit-only time: each answered question consumes the question budget.
  active.remainingSeconds -= session.questionSeconds;
  const cited = Array.isArray(tool.arguments.cited_clause_ids) ? tool.arguments.cited_clause_ids as string[] : [];
  const updates: CommitEffects['draftQuestionUpdates'] = questionId ? [{ id: questionId, runId: run.id, status: 'answered', stepSeq: run.stepSeq + 1, answerDelegateId: outcome.actorId ?? undefined, answerText: answer, answerHash: sha256Canonical(answer) }] : [];
  active.activeQuestionId = null;
  active.stage = active.questionCount >= active.maxQuestions ? 'closing' : 'question_window';
  if (active.stage === 'closing') active.status = 'closing';
  return update(state, session, 'document.question_answered', 'document.question_answered', [
    event('public', 'document.question_answered', answer, outcome.actorId ?? null, { questionId, documentId: session.draftResolutionId, citedClauseIds: cited }),
  ], updates.length > 0 ? { draftQuestionUpdates: updates } : undefined);
}

/** Close the session row and route back into the run flow; the document
 * stays approved and frozen (nothing here touches document state). */
function reduceClosing(run: RunView, state: ProceduralState, session: DraftResolutionPresentationSession, completion: CommitteeCompletionPolicy): StepDecision {
  const finalStateJson = JSON.stringify({ ...state.activeSession!, status: 'closed' });
  state.activeSession = null;
  const closeEffect: CommitEffects = { sessionCloses: [{ sessionId: session.id, reason: 'session.closed', finalStateJson }] };
  const events: StepEvent[] = [event('public', 'session.draft_resolution_presentation_closed', 'The draft-resolution presentation closed; the document remains approved and frozen.', null, { documentId: session.draftResolutionId })];
  if (committeeCompletionReached(state.sessionCount, completion)) {
    return { type: 'run.completed', summary: 'run.completed', phase: 'run_complete', status: 'completed', events: [...events, event('system', 'run.completed', 'The run is complete.')], effects: closeEffect };
  }
  resetMotionWindowState(state);
  return { type: 'session.closed', summary: 'session.closed', phase: 'motion_window', events: [...events, event('system', 'session.closed', 'The presentation closed; the committee returns to the motion window.')], effects: closeEffect };
}

export const presentationSessionHandler: SessionHandler<DraftResolutionPresentationSession> = {
  kind: 'draft_resolution_presentation',

  plan({ run, session, delegates, workerEpoch, retryOrdinal = 1 }) {
    switch (session.stage) {
      case 'opening':
      case 'question_recognition':
      case 'closing':
        return plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', `${session.stage}.transition`)]);
      case 'presentation': {
        const lead = delegates.find((delegate) => delegate.id === session.leadSponsorId);
        return lead
          ? planOneDelegate(run, workerEpoch, lead, 'present_draft_resolution', 'draft_resolution_presentation', retryOrdinal)
          : plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'presentation.sponsor_absent')]);
      }
      case 'question_window':
        return planDelegateBatch(run, workerEpoch, eligibleQuestioners(session, delegates), 'ask_draft_resolution_question', 'draft_resolution_question', retryOrdinal);
      case 'question_response': {
        const answering = answerSponsorFor(session, delegates);
        return answering
          ? planOneDelegate(run, workerEpoch, answering, 'answer_draft_resolution_question', 'draft_resolution_answer', retryOrdinal)
          : plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'question.answer_unavailable')]);
      }
    }
  },

  reduce({ run, state, session, delegates: roster, outcomes, context }) {
    switch (session.stage) {
      case 'opening': {
        const active = state.activeSession as DraftResolutionPresentationSession;
        active.stage = 'presentation';
        active.status = 'active';
        return update(state, session, 'presentation.opened', 'presentation.opened', [event('public', 'session.draft_resolution_presentation_opened', `The Chair opens the presentation of draft resolution ${session.draftResolutionId} (approved revision ${session.approvedRevision}).`, null, { documentId: session.draftResolutionId, revision: session.approvedRevision, sponsors: session.presentingSponsorIds })]);
      }
      case 'presentation':
        return reducePresentation(run, state, session, roster, outcomes[0]!, context.documentContent);
      case 'question_window':
        return reduceQuestionWindow(run, state, session, roster, outcomes, context.documentContent);
      case 'question_recognition': {
        state.activeSession!.stage = 'question_response';
        return update(state, session, 'presentation.question_ready', 'presentation.question_ready', []);
      }
      case 'question_response':
        return reduceQuestionResponse(run, state, session, roster, outcomes[0]!);
      case 'closing':
        return reduceClosing(run, state, session, context.completion);
    }
  },

  // §remediation 9.5: a Chair-forced close marks an active unanswered
  // question under an explicit policy (unanswered), expires the session's
  // participation windows, closes the presentation session row, and leaves
  // the draft resolution approved and frozen. Committed presentation and
  // answer history is preserved.
  forceClose({ run, state, session, context, sessionWindows }) {
    const active = state.activeSession as DraftResolutionPresentationSession;
    const effects: CommitEffects = { participationWindowSettlements: sessionWindowExpirations(sessionWindows) };
    if (active.activeQuestionId !== null) {
      effects.draftQuestionUpdates = [{ id: active.activeQuestionId, runId: run.id, status: 'unanswered', stepSeq: run.stepSeq + 1 }];
    }
    const events: StepEvent[] = [event('public', 'session.draft_resolution_presentation_closed', 'The Chair closes the draft-resolution presentation; the document remains approved and frozen.', null, { documentId: session.draftResolutionId, forced: true })];
    return sessionClosureDecision(run, state, session, events, effects, context.completion);
  },

  isNaturalBoundary(session) {
    return session.stage === 'question_window' || session.stage === 'closing';
  },
};
