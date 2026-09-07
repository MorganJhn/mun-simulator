/**
 * Unmoderated-caucus session handler (Phase 4 — substreams).
 *
 * Stage machine: opening → cycle_open → rooms_active ⇄ cycle_settlement →
 * final_consolidation → closing. The parent clock (remainingSeconds)
 * decrements by secondsPerCycle exactly once per committed cycle
 * settlement; the final cycle routes through final_consolidation, which
 * applies the final-cycle validators (no creation, no working papers, no
 * unrelated joins) before closing.
 *
 * Determinism: planning and reduction are pure functions of the committed
 * room context (RoomPlanContext) — the scheduler clock is synthetic, tie
 * breaks are seeded draws, and every dispatched turn is recorded as a
 * scheduler decision + wake + opportunity inside the same commit.
 */
import type { DelegateView, RunView } from '../../../contracts/src/index.js';
import type { CommitEffects, ActivityOutcome } from '../../../domain/src/resolution-outcome.js';
import type { PlannedActivity, ResolutionPlan } from '../../../domain/src/resolution-plan.js';
import { sessionClosureDecision, sessionWindowExpirations, type SessionHandler } from '../session-registry.js';
import type { CommitteeCompletionPolicy, UnmoderatedCaucusSession } from '../../../domain/src/session.js';
import { budgetKey, runtimeKey, type RoomPlanContext, type RoomCycleBudgetRow } from '../deliberation-room-context.js';
import type { ProceduralState, StepEvent } from '../step-committer.js';
import type { StepDecision } from '../resolution-reducer.js';
import { DeterministicIdGenerator } from '../../../persistence/src/index.js';
import { sha256Canonical } from '../../../domain/src/canonical-json.js';
import {
  parseRoomOpportunityId,
  parseRoomTurnSubmission,
  roomCycleBudgetIdFor,
  roomIdFor,
  roomMessageIdFor,
  roomOpportunityId,
  roomSchedulerDecisionIdFor,
  roomWakeIdFor,
  validateRoomTurnFreshness,
  roomCreationAllowedInCycle,
  workingPaperCreationAllowedInCycle,
  roomJoinAllowedInCycle,
  presenceAllowsEntry,
  type DeliberationRoom,
  type RoomTurnSubmission,
} from '../../../domain/src/deliberation-room.js';
import {
  nextWakeAt,
  rankRoomCandidates,
  scoreRoomCandidate,
  selectRoomTurns,
  deterministicJitter,
  type RunnableRoomParticipant,
  type RoomWakeReason,
} from '../../../domain/src/room-scheduler.js';
import { settleDocumentOperations, operationIdFor } from '../document-settlement.js';
import { DEFAULT_DOCUMENT_POLICY } from '../../../domain/src/document-operations.js';

const ids = new DeterministicIdGenerator();

import {
  sessionEvent as event,
  sessionPlan as plan,
  sessionSystemActivity as systemActivity,
} from '../session-builders.js';

/** Sentinel room id for delegates with no active room (creation/join turns). */
const ROOMLESS_ROOM_ID = '_none_';

/** One planned room-turn activity; the trigger carries the full dispatch
 * record (deterministic JSON) so the reducer can reproduce scheduler
 * decisions, wakes, and opportunities without any engine-side state. */
function roomActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, delegate: DelegateView, opportunityId: string, dispatchJson: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: delegate.id, activityType: 'deliberation_room_turn', triggerType: 'procedural', triggerRef: dispatchJson, opportunityId, ordinal, required: true };
}

export interface DispatchEntry {
  roomId: string;
  delegateId: string;
  cycle: number;
  reason: RoomWakeReason;
  score: number;
  wakeOrdinal: number;
  decisionOrdinal: number;
  dueAt: number;
}

function wakeReasonFor(candidate: RunnableRoomParticipant, context: RoomPlanContext): RoomWakeReason {
  if (candidate.roomId === ROOMLESS_ROOM_ID) return 'periodic_check';
  const runtime = context.runtime.get(runtimeKey(candidate.roomId, candidate.delegateId));
  if (runtime && runtime.wakeReasons.length > 0) return runtime.wakeReasons[0]!;
  if (candidate.directlyAddressed) return 'directly_addressed';
  if (candidate.responseRequested) return 'new_room_message';
  return 'periodic_check';
}

/** All dispatchable room-turn candidates from committed state: active-room
 * members with unseen events (budget- and cooldown-gated) plus, in cycle 1,
 * the roomless pool (bounded by the delegate count). */
export function collectRoomCandidates(
  context: RoomPlanContext,
  session: UnmoderatedCaucusSession,
): RunnableRoomParticipant[] {
  const candidates: RunnableRoomParticipant[] = [];
  for (const roomId of session.activeRoomIds) {
    const room = context.rooms.get(roomId);
    if (!room || room.status === 'closed' || room.status === 'dormant' || room.status === 'closing') continue;
    const budget = context.budgets.get(budgetKey(roomId, context.cycle));
    if (budget && budget.turnsConsumed >= budget.turnBudget) continue;
    const members = (context.memberships.get(roomId) ?? []).filter((membership) => membership.status === 'active');
    for (const membership of members) {
      const presence = context.presence.get(membership.delegateId);
      if (!presence || presence.activeRoomId !== roomId) continue;
      const runtime = context.runtime.get(runtimeKey(roomId, membership.delegateId));
      const latestRoomSeq = room.latestRoomSeq;
      const lastSeenRoomSeq = runtime?.lastSeenRoomSeq ?? 0;
      const lastMessage = context.latestMessages.get(roomId);
      const nowMs = context.nowMs;
      const nextEligible = runtime?.nextEligibleAt ? Number(runtime.nextEligibleAt) : null;
      if (nextEligible !== null && nowMs < nextEligible) continue;
      const cooldown = runtime?.cooldownUntil ? Number(runtime.cooldownUntil) : null;
      if (cooldown !== null && nowMs < cooldown) continue;
      candidates.push({
        roomId,
        delegateId: membership.delegateId,
        activePresence: true,
        // A delegate without a runtime row has never taken a turn here:
        // the invitation itself is the unseen event.
        hasUnseenRelevantEvents: !runtime || runtime.wakeReasons.length > 0 || latestRoomSeq > lastSeenRoomSeq,
        directlyAddressed: lastMessage?.addressedDelegateIds.includes(membership.delegateId) ?? false,
        responseRequested: lastMessage !== undefined && (lastMessage.responseRequested ?? false) && lastMessage.senderDelegateId !== membership.delegateId,
        assignedConflict: false,
        turnsSinceLastSpoke: Math.max(0, latestRoomSeq - (runtime?.lastSpokeRoomSeq ?? 0)),
        consecutiveTurns: runtime?.consecutiveTurns ?? 0,
        turnsUsed: runtime?.turnsUsed ?? 0,
        turnLimit: Math.max(1, budget ? budget.turnBudget : room.totalTurnLimit),
        nowMs,
        nextEligibleAtMs: nextEligible,
      });
    }
  }
  if (context.cycle === 1 && session.roomlessTurnsUsedThisCycle < context.delegates.length) {
    // Delegates that already took a roomless turn this cycle are excluded —
    // roomless turns write no runtime rows, so the opportunity is the gate.
    const roomlessTaken = new Set(context.opportunities.filter((opportunity) => opportunity.roomId === null && opportunity.cycle === context.cycle).map((opportunity) => opportunity.delegateId));
    for (const delegate of context.delegates) {
      if (roomlessTaken.has(delegate.id)) continue;
      const presence = context.presence.get(delegate.id);
      if (presence && presence.activeRoomId !== null) continue;
      const inActiveRoom = session.activeRoomIds.some((roomId) => (context.memberships.get(roomId) ?? []).some((membership) => membership.delegateId === delegate.id && membership.status === 'active'));
      if (inActiveRoom) continue;
      candidates.push({
        roomId: ROOMLESS_ROOM_ID,
        delegateId: delegate.id,
        activePresence: true,
        hasUnseenRelevantEvents: true,
        directlyAddressed: false,
        responseRequested: false,
        assignedConflict: false,
        turnsSinceLastSpoke: 0,
        consecutiveTurns: 0,
        turnsUsed: 0,
        turnLimit: context.delegates.length,
        nowMs: context.nowMs,
        nextEligibleAtMs: null,
      });
    }
  }
  return candidates;
}

/** Plan one dispatch round. An empty selection plans a single system
 * settle activity, which the reducer reads as the cycle-boundary signal. */
function planRoomTurns(run: RunView, workerEpoch: number, retryOrdinal: number, context: RoomPlanContext, session: UnmoderatedCaucusSession): ResolutionPlan {
  const candidates = collectRoomCandidates(context, session);
  const ranked = rankRoomCandidates(candidates, { runSeed: run.seed, cycle: session.cycle, stepSeq: run.stepSeq + 1 });
  const selected = selectRoomTurns(ranked.ordered, { maxConcurrentCalls: context.maxConcurrentCalls, maxPerRoom: context.limits.activeInvocationsPerRoom });
  if (!selected.length) {
    return plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'settle_deliberation_cycle', 'cycle.settle')]);
  }
  const activities = selected.map((candidate, index) => {
    const delegate = context.delegates.find((item) => item.id === candidate.delegateId)!;
    const reason = wakeReasonFor(candidate, context);
    const wakeOrdinal = (context.wakesThisCycle.get(runtimeKey(candidate.roomId, candidate.delegateId)) ?? 0) + 1;
    const decisionOrdinal = context.decisionsThisCycle + index + 1;
    const dueAt = nextWakeAt({ nowMs: context.nowMs, reason, runSeed: run.seed, roomId: candidate.roomId, delegateId: candidate.delegateId, wakeOrdinal });
    const dispatch: DispatchEntry = { roomId: candidate.roomId, delegateId: candidate.delegateId, cycle: session.cycle, reason, score: scoreRoomCandidate(candidate), wakeOrdinal, decisionOrdinal, dueAt };
    const opportunityId = roomOpportunityId(run.id, run.stepSeq + 1, candidate.roomId, candidate.delegateId);
    return roomActivity(run, workerEpoch, index + 1, retryOrdinal, delegate, opportunityId, JSON.stringify(dispatch));
  });
  return plan(run, workerEpoch, retryOrdinal, activities);
}

/** §Phase-4: a session-stage decision — the mutated session is serialized
 * into both state_json and the committee_sessions row via sessionUpdates. */
function update(state: ProceduralState, session: UnmoderatedCaucusSession, type: string, summary: string, events: StepEvent[], extraEffects?: CommitEffects): StepDecision {
  const active = state.activeSession as UnmoderatedCaucusSession;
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

/** Current per-room budget (or a fresh budget row when none exists yet). */
function budgetFor(context: RoomPlanContext, roomId: string): RoomCycleBudgetRow {
  return context.budgets.get(budgetKey(roomId, context.cycle)) ?? {
    id: roomCycleBudgetIdFor(roomId, context.cycle),
    runId: context.runId,
    roomId,
    cycle: context.cycle,
    turnBudget: context.limits.turnBudgetPerRoomPerCycle,
    turnsConsumed: 0,
    staleRetriesUsed: 0,
    createdStepSeq: context.stepSeq,
  };
}

interface SettleTurnInput {
  run: RunView;
  session: UnmoderatedCaucusSession;
  context: RoomPlanContext;
  dispatch: DispatchEntry;
  delegate: DelegateView;
  /** Settled agent outcome; undefined for human API submissions. */
  outcome?: ActivityOutcome;
  /** Pre-parsed submission (human path); the agent path parses from the tool. */
  submission?: RoomTurnSubmission;
  controllerType: 'agent' | 'human' | 'assisted';
  stepSeq: number;
  events: StepEvent[];
  effects: CommitEffects;
  /** Messages appended by earlier turns of THIS settle (sequence allocator). */
  pendingMessages: Map<string, number>;
  /** Ids of messages appended by earlier turns of THIS settle (reply-to
   * targets that are valid without reading the full thread). */
  pendingMessageIds: Set<string>;
}

/** Recompute the tie-break draws for a dispatch round (pure — same inputs
 * as plan, so the persisted draws always match the planned selection). */
function drawsForRound(run: RunView, context: RoomPlanContext, session: UnmoderatedCaucusSession): NonNullable<CommitEffects['randomDraws']> {
  const candidates = collectRoomCandidates(context, session);
  const ranked = rankRoomCandidates(candidates, { runSeed: run.seed, cycle: session.cycle, stepSeq: run.stepSeq + 1 });
  return ranked.draws.map((draw) => ({ id: `${run.id}_draw_${String(run.stepSeq + 1).padStart(6, '0')}_${draw.purpose}_${draw.seed.slice(0, 12)}`, purpose: draw.purpose, algorithm: 'xoshiro128**-v1', seed: draw.seed, candidates: draw.candidates, result: draw.result }));
}

/** Settle ONE room turn: validity gate → freshness → room actions → message
 * append → document operations → runtime/budget/decision/wake/opportunity
 * effects. Pure: everything lands in `effects`; nothing is written here. */
function settleOneTurn(input: SettleTurnInput): void {
  const { run, session, context, dispatch, delegate, outcome, submission, controllerType, stepSeq, events, effects } = input;
  const room = context.rooms.get(dispatch.roomId);
  const roomless = dispatch.roomId === ROOMLESS_ROOM_ID || !room;
  const opportunityId = dispatch.roomId === ROOMLESS_ROOM_ID ? roomOpportunityId(run.id, stepSeq, ROOMLESS_ROOM_ID, delegate.id) : roomOpportunityId(run.id, stepSeq, dispatch.roomId, delegate.id);
  const windowId = `win_${run.id}_${String(session.cycle).padStart(6, '0')}_${String(stepSeq).padStart(10, '0')}`;
  const contextHash = sha256Canonical({
    roomId: dispatch.roomId,
    delegateId: delegate.id,
    cycle: session.cycle,
    latestRoomSeq: room?.latestRoomSeq ?? 0,
    // §corrective S11 (§13.4): context freshness keys on the LATEST message
    // (id + hash) — hashing every historical message forced full-thread
    // reads on every plan.
    latestMessageId: context.latestMessages.get(dispatch.roomId)?.id ?? null,
    latestMessageHash: context.latestMessages.get(dispatch.roomId)?.textHash ?? null,
  });

  if (controllerType !== 'human') {
    // Agent dispatches open a human window; valid submissions consume it in
    // the same commit; yields stay open and expire at the cycle boundary.
    effects.opportunityCreates = [...(effects.opportunityCreates ?? []), {
      id: opportunityId,
      runId: run.id,
      windowId,
      delegateId: delegate.id,
      actionKind: 'substream_room_turn',
      contextSnapshotId: `snap_${run.id}_${String(stepSeq).padStart(10, '0')}`,
      contextHash,
      status: 'open',
      cycle: session.cycle,
      roomId: roomless ? null : dispatch.roomId,
      createdStepSeq: stepSeq,
    }];
  }

  const consume = (status: 'consumed' | 'declined', recordedSubmission: unknown): void => {
    effects.opportunityUpdates = [...(effects.opportunityUpdates ?? []), {
      id: opportunityId,
      runId: run.id,
      status,
      ...(controllerType !== 'human' && status === 'consumed' ? { submissionJson: recordedSubmission === null ? null : JSON.stringify(recordedSubmission) } : {}),
      stepSeq,
    }];
  };

  if (roomless) {
    // Roomless turn: cycle-1 only. Valid create_room actions create a room;
    // anything else is a yield (the window stays open until the boundary).
    session.roomlessTurnsUsedThisCycle += 1;
    let parsed: RoomTurnSubmission;
    try {
      const tool = outcome?.terminalAction;
      if (!tool || tool.name !== 'submit_room_turn' || outcome?.diagnostics.safeOutcome === true) { consume('declined', null); return; }
      parsed = parseRoomTurnSubmission(opportunityId, ROOMLESS_ROOM_ID, tool.arguments);
    } catch {
      consume('declined', null);
      return;
    }
    const createAction = parsed.roomActions.find((action): action is Extract<typeof action, { action: 'create_room' }> => action.action === 'create_room');
    if (!createAction || !roomCreationAllowedInCycle(session.finalCycle)) { consume('declined', null); return; }
    // Cap enforcement: active rooms of this session + per-delegate creation.
    // Counts include rooms already created earlier in THIS step (the effects
    // accumulator) so parallel roomless creates cannot collide on ids.
    const activeRooms = session.activeRoomIds.map((id) => context.rooms.get(id)).filter((item): item is DeliberationRoom => item !== undefined && item.status !== 'closed' && item.status !== 'dormant' && item.status !== 'closing');
    const createdThisStep = effects.roomCreates?.length ?? 0;
    if (activeRooms.length + createdThisStep >= context.cap) { consume('declined', null); return; }
    const createdByThisDelegate = [...context.rooms.values()].filter((item) => item.createdByDelegateId === delegate.id && item.parentSessionId === session.id).length
      + (effects.roomCreates ?? []).filter((item) => item.createdByDelegateId === delegate.id).length;
    if (createdByThisDelegate >= context.limits.roomsPerDelegatePerSession) { consume('declined', null); return; }
    const memberIds = [...new Set(createAction.members.filter((id) => id !== delegate.id && context.delegates.some((item) => item.id === id)))];
    if (memberIds.length + 1 < context.limits.minimumRoomMembers) { consume('declined', null); return; }
    const presence = context.presence.get(delegate.id);
    if (presence && presence.activeRoomId !== null) { consume('declined', null); return; }
    // §9: durable identity — the engine injects a reservation; the
    // count fallback exists only for pure unit contexts. Rollback→fork
    // must not re-derive the same ordinal from replay state.
    const roomOrdinal = context.reserveRoomOrdinal ? context.reserveRoomOrdinal() : activeRooms.length + createdThisStep + 1;
    const roomId = roomIdFor(run.id, stepSeq, roomOrdinal);
    const paper = createAction.kind === 'document_workspace' && workingPaperCreationAllowedInCycle(session.finalCycle)
      ? {
          // §9: durable identity — the engine injects a reservation; the
          // count fallback exists only for pure unit contexts.
          id: `doc_${run.id}_${String(context.reserveDocumentOrdinal ? context.reserveDocumentOrdinal() : context.documentCount + createdThisStep + 1).padStart(6, '0')}`,
          title: createAction.title,
          topic: createAction.purpose,
          content: { title: createAction.title, topic: createAction.purpose, preambulatoryClauses: [], operativeClauses: [] },
        }
      : undefined;
    if (createAction.kind === 'document_workspace' && !paper) { consume('declined', null); return; }
    effects.roomCreates = [...(effects.roomCreates ?? []), {
      id: roomId,
      runId: run.id,
      kind: createAction.kind,
      title: createAction.title,
      purpose: createAction.purpose,
      access: createAction.access,
      persistence: createAction.persistence,
      status: 'active',
      createdByDelegateId: delegate.id,
      hostDelegateId: delegate.id,
      parentSessionId: session.id,
      primaryDocumentId: paper?.id ?? null,
      maxMembers: context.delegates.length,
      totalTurnLimit: context.limits.turnBudgetPerRoomPerCycle,
      createdStepSeq: stepSeq,
      members: memberIds,
      ...(paper ? { workingPaper: paper } : {}),
    }];
    for (const memberId of [delegate.id, ...memberIds]) {
      effects.roomRuntimeUpdates = [...(effects.roomRuntimeUpdates ?? []), { roomId, delegateId: memberId, lastSeenRoomSeq: 0, lastSpokeRoomSeq: null, nextEligibleAt: null, cooldownUntil: null, consecutiveTurns: 0, turnsUsed: 0, wakeReasons: ['invited'], status: 'idle', stepSeq }];
    }
    if (paper) session.workingPaperIds.push(paper.id);
    session.activeRoomIds.push(roomId);
    if (createAction.access !== 'invite_only') {
      events.push(event('public', 'substream.room_opened', `${delegate.country} opens a ${createAction.kind} room “${createAction.title}”.`, delegate.id, { roomId, kind: createAction.kind, access: createAction.access }));
    }
    consume('consumed', parsed);
    return;
  }

  // Real-room turn: validity gate.
  if (room.status !== 'active' && room.status !== 'forming' && room.status !== 'idle_for_cycle') { consume('declined', null); return; }
  const membership = (context.memberships.get(dispatch.roomId) ?? []).find((item) => item.delegateId === delegate.id);
  if (!membership || membership.status !== 'active') { consume('declined', null); return; }
  const presence = context.presence.get(delegate.id);
  if (!presence || presence.activeRoomId !== dispatch.roomId) { consume('declined', null); return; }

  session.dispatchedTurnsThisCycle += 1;
  const budget = budgetFor(context, dispatch.roomId);
  const runtime = context.runtime.get(runtimeKey(dispatch.roomId, delegate.id));
  const latestRoomSeq = room.latestRoomSeq;

  if (controllerType === 'agent') {
    // Scheduler decision + wake: recorded for every agent room dispatch.
    effects.roomSchedulerDecisions = [...(effects.roomSchedulerDecisions ?? []), { id: roomSchedulerDecisionIdFor(run.id, session.cycle, dispatch.decisionOrdinal), runId: run.id, parentSessionId: session.id, cycle: session.cycle, stepSeq, decisionOrdinal: dispatch.decisionOrdinal, roomId: dispatch.roomId, delegateId: delegate.id, score: dispatch.score, reason: dispatch.reason, wakeRef: roomWakeIdFor(run.id, session.cycle, dispatch.roomId, delegate.id, dispatch.wakeOrdinal) }];
    effects.roomWakes = [...(effects.roomWakes ?? []), { id: roomWakeIdFor(run.id, session.cycle, dispatch.roomId, delegate.id, dispatch.wakeOrdinal), runId: run.id, roomId: dispatch.roomId, delegateId: delegate.id, cycle: session.cycle, wakeOrdinal: dispatch.wakeOrdinal, reason: dispatch.reason, dueAt: String(dispatch.dueAt), disposition: 'dispatched', stepSeq }];
  }

  let parsed: RoomTurnSubmission;
  try {
    if (controllerType === 'human') {
      if (!submission) { consume('declined', null); return; }
      parsed = submission;
    } else {
      const tool = outcome?.terminalAction;
      if (!tool || tool.name !== 'submit_room_turn' || outcome?.diagnostics.safeOutcome === true) {
                // Yield: consume the dispatch slot, keep the window open (expired at
        // the boundary), record the runtime as idle.
        effects.roomRuntimeUpdates = [...(effects.roomRuntimeUpdates ?? []), { roomId: dispatch.roomId, delegateId: delegate.id, lastSeenRoomSeq: latestRoomSeq, lastSpokeRoomSeq: runtime?.lastSpokeRoomSeq ?? null, nextEligibleAt: String(nextWakeAt({ nowMs: context.nowMs, reason: 'periodic_check', runSeed: run.seed, roomId: dispatch.roomId, delegateId: delegate.id, wakeOrdinal: dispatch.wakeOrdinal + 1 })), cooldownUntil: null, consecutiveTurns: runtime?.lastSeenRoomSeq === latestRoomSeq ? (runtime?.consecutiveTurns ?? 0) + 1 : 1, turnsUsed: (runtime?.turnsUsed ?? 0) + 1, wakeReasons: [], status: 'idle', stepSeq }];
        effects.roomCycleBudgets = [...(effects.roomCycleBudgets ?? []), { ...budget, turnsConsumed: budget.turnsConsumed + 1 }];
        return;
      }
      parsed = parseRoomTurnSubmission(opportunityId, dispatch.roomId, tool.arguments);
    }
  } catch {
    consume('declined', null);
    return;
  }

  // Freshness: bounded staleness → at most one retry per delegate per cycle.
  const basedOnRoomSeq = parsed.message?.basedOnRoomSeq ?? latestRoomSeq;
  const basedOnDocumentRevisions: Record<string, number> = {};
  if (parsed.documentOperationBatch) basedOnDocumentRevisions[parsed.documentOperationBatch.documentId] = parsed.documentOperationBatch.expectedDocumentRevision;
  for (const action of parsed.roomActions) {
    if (action.action === 'propose_document_operations') basedOnDocumentRevisions[action.document_id] = action.expected_document_revision;
  }
  const hasDocumentWork = parsed.documentOperationBatch !== undefined || parsed.roomActions.some((action) => action.action === 'propose_document_operations');
  const relevance = hasDocumentWork ? 'document_action' : parsed.message?.replyToMessageId ? 'direct_reply' : parsed.message?.text ? 'general_contribution' : 'room_administration';
  const freshness = validateRoomTurnFreshness(
    { roomId: dispatch.roomId, delegateId: delegate.id, basedOnRoomSeq, basedOnDocumentRevisions, relevance, submission: parsed },
    { latestRoomSeq, documentRevisions: Object.fromEntries(context.documentRevisions) },
  );
  if (!freshness.fresh) {
    const retryAllowed = budget.staleRetriesUsed < context.limits.staleRetriesPerDelegatePerCycle;
    effects.roomRuntimeUpdates = [...(effects.roomRuntimeUpdates ?? []), { roomId: dispatch.roomId, delegateId: delegate.id, lastSeenRoomSeq: latestRoomSeq, lastSpokeRoomSeq: runtime?.lastSpokeRoomSeq ?? null, nextEligibleAt: String(nextWakeAt({ nowMs: context.nowMs, reason: 'periodic_check', runSeed: run.seed, roomId: dispatch.roomId, delegateId: delegate.id, wakeOrdinal: dispatch.wakeOrdinal + 1 })), cooldownUntil: null, consecutiveTurns: runtime?.lastSeenRoomSeq === latestRoomSeq ? (runtime?.consecutiveTurns ?? 0) + 1 : 1, turnsUsed: (runtime?.turnsUsed ?? 0) + 1, wakeReasons: retryAllowed ? ['periodic_check'] : [], status: 'idle', stepSeq }];
    effects.roomCycleBudgets = [...(effects.roomCycleBudgets ?? []), { ...budget, turnsConsumed: budget.turnsConsumed + 1, staleRetriesUsed: budget.staleRetriesUsed + 1 }];
    consume('consumed', parsed);
    events.push(event('system', 'substream.turn_stale', `The turn from ${delegate.country} in ${dispatch.roomId} was stale (${freshness.code}) and was not applied.`, delegate.id, { roomId: dispatch.roomId, code: freshness.code }));
    return;
  }

  // Room actions (administer_room path).
  for (const action of parsed.roomActions) {
    switch (action.action) {
      case 'create_room':
        // Creation from a room turn is not allowed (roomless only).
        break;
      case 'invite_delegate': {
        const host = (context.memberships.get(dispatch.roomId) ?? []).find((item) => item.delegateId === delegate.id);
        if (!host || host.role !== 'host') break;
        if (!context.delegates.some((item) => item.id === action.delegate_id)) break;
        if (action.delegate_id === delegate.id) break;
        if ((context.memberships.get(dispatch.roomId) ?? []).some((item) => item.delegateId === action.delegate_id && item.status === 'active')) break;
        effects.roomMembershipChanges = [...(effects.roomMembershipChanges ?? []), { roomId: dispatch.roomId, delegateId: action.delegate_id, action: 'invite', invitedByDelegateId: delegate.id, stepSeq }];
        break;
      }
      case 'request_to_join': {
        if (!roomJoinAllowedInCycle(session.finalCycle, false)) break;
        effects.roomMembershipChanges = [...(effects.roomMembershipChanges ?? []), { roomId: dispatch.roomId, delegateId: delegate.id, action: 'join_request', stepSeq }];
        break;
      }
      case 'respond_to_join_request': {
        const host = (context.memberships.get(dispatch.roomId) ?? []).find((item) => item.delegateId === delegate.id);
        if (!host || host.role !== 'host') break;
        if (!context.delegates.some((item) => item.id === action.delegate_id)) break;
        const pending = (context.memberships.get(dispatch.roomId) ?? []).find((item) => item.delegateId === action.delegate_id && item.status === 'pending');
        if (!pending) break;
        if (action.accept) {
          const entry = presenceAllowsEntry(context.presence.get(action.delegate_id), dispatch.roomId);
          if (entry.ok) {
            effects.roomMembershipChanges = [...(effects.roomMembershipChanges ?? []), { roomId: dispatch.roomId, delegateId: action.delegate_id, action: 'respond_join_request', accept: true, stepSeq }];
            effects.roomPresenceChanges = [...(effects.roomPresenceChanges ?? []), { runId: run.id, delegateId: action.delegate_id, activeRoomId: dispatch.roomId, enteredAtRoomSeq: latestRoomSeq, stepSeq }];
          }
        } else {
          effects.roomMembershipChanges = [...(effects.roomMembershipChanges ?? []), { roomId: dispatch.roomId, delegateId: action.delegate_id, action: 'respond_join_request', accept: false, stepSeq }];
        }
        break;
      }
      case 'enter_room': {
        const targetRoom = context.rooms.get(action.room_id);
        if (!targetRoom || targetRoom.status !== 'active') break;
        const targetMembership = (context.memberships.get(action.room_id) ?? []).find((item) => item.delegateId === delegate.id);
        if (!targetMembership || targetMembership.status !== 'active') break;
        const entry = presenceAllowsEntry(context.presence.get(delegate.id), action.room_id);
        if (!entry.ok) break;
        effects.roomPresenceChanges = [...(effects.roomPresenceChanges ?? []), { runId: run.id, delegateId: delegate.id, activeRoomId: action.room_id, enteredAtRoomSeq: targetRoom.latestRoomSeq, stepSeq }];
        break;
      }
      case 'leave_room': {
        effects.roomMembershipChanges = [...(effects.roomMembershipChanges ?? []), { roomId: dispatch.roomId, delegateId: delegate.id, action: 'leave', stepSeq }];
        effects.roomPresenceChanges = [...(effects.roomPresenceChanges ?? []), { runId: run.id, delegateId: delegate.id, activeRoomId: null, enteredAtRoomSeq: null, stepSeq }];
        break;
      }
      case 'close_room': {
        const host = (context.memberships.get(dispatch.roomId) ?? []).find((item) => item.delegateId === delegate.id);
        if (host && host.role === 'host' && !session.finalCycle) {
          effects.roomStatusChanges = [...(effects.roomStatusChanges ?? []), { roomId: dispatch.roomId, status: 'idle_for_cycle', closedStepSeq: null, idleCycles: 1 }];
        }
        break;
      }
      case 'propose_document_operations': {
        settleDocumentBatch({ run, session, context, effects, events, delegate, roomId: dispatch.roomId, documentId: action.document_id, expectedRevision: action.expected_document_revision, operations: action.operations, rationale: action.rationale, stepSeq, controllerType, ...(outcome ? { outcome } : {}), batchId: `${run.id}_dbatch_${String(stepSeq).padStart(10, '0')}_${delegate.id}_${action.document_id}` });
        break;
      }
    }
  }

  // Message append (fresh). Same-step turns serialize on the pending
  // counter: the commitStep CAS validates the order inside the transaction.
  let appendedRoomSeq: number | null = null;
  const message = parsed.message;
  if (message && message.text.length > 0) {
    const pending = input.pendingMessages.get(dispatch.roomId) ?? 0;
    const roomSeq = latestRoomSeq + pending + 1;
    input.pendingMessages.set(dispatch.roomId, pending + 1);
    const appendedMessageId = roomMessageIdFor(dispatch.roomId, roomSeq);
    input.pendingMessageIds.add(appendedMessageId);
    // §corrective S11 (§13.4): reply-to targets are validated against the
    // messages the context actually holds — the latest committed message
    // and this step's own appends. Validating against the full thread
    // would force a full-history load on every plan.
    const latestMessage = context.latestMessages.get(dispatch.roomId);
    const replyTo = message.replyToMessageId !== undefined && message.replyToMessageId !== null
      && (latestMessage?.id === message.replyToMessageId || input.pendingMessageIds.has(message.replyToMessageId))
      ? message.replyToMessageId
      : null;
    const memberIds = (context.memberships.get(dispatch.roomId) ?? []).filter((item) => item.status === 'active').map((item) => item.delegateId);
    const addressed = (message.addressedDelegateIds ?? []).filter((id) => memberIds.includes(id));
    effects.roomMessages = [...(effects.roomMessages ?? []), {
      id: roomMessageIdFor(dispatch.roomId, roomSeq),
      runId: run.id,
      roomId: dispatch.roomId,
      roomSeq,
      senderDelegateId: delegate.id,
      basedOnRoomSeq,
      replyToMessageId: replyTo,
      addressedDelegateIds: addressed,
      referencedDocumentIds: message.referencedDocumentIds ?? [],
      referencedClauseIds: message.referencedClauseIds ?? [],
      responseRequested: message.responseRequested ?? false,
      text: message.text,
      textHash: sha256Canonical(message.text),
      controllerType,
      invocationId: null,
      userCommandId: null,
    }];
    appendedRoomSeq = roomSeq;
    session.messagesThisCycle += 1;
  }

  // Submission-level document batch.
  if (parsed.documentOperationBatch) {
    settleDocumentBatch({ run, session, context, effects, events, delegate, roomId: dispatch.roomId, documentId: parsed.documentOperationBatch.documentId, expectedRevision: parsed.documentOperationBatch.expectedDocumentRevision, operations: parsed.documentOperationBatch.operations, rationale: parsed.documentOperationBatch.rationale, stepSeq, controllerType, ...(outcome ? { outcome } : {}), batchId: `${run.id}_dbatch_${String(stepSeq).padStart(10, '0')}_${delegate.id}_${parsed.documentOperationBatch.documentId}` });
  }

  const lastSeen = appendedRoomSeq ?? latestRoomSeq;
  const consecutiveTurns = runtime?.lastSeenRoomSeq === latestRoomSeq ? (runtime?.consecutiveTurns ?? 0) + 1 : 1;
  const cooldownUntil = consecutiveTurns >= context.limits.consecutiveTurns ? String(context.nowMs + 4000 + deterministicJitter(run.seed, `${dispatch.roomId}:${delegate.id}:cooldown`)) : null;
  effects.roomRuntimeUpdates = [...(effects.roomRuntimeUpdates ?? []), {
    roomId: dispatch.roomId,
    delegateId: delegate.id,
    lastSeenRoomSeq: lastSeen,
    lastSpokeRoomSeq: appendedRoomSeq ?? runtime?.lastSpokeRoomSeq ?? null,
    nextEligibleAt: String(nextWakeAt({ nowMs: context.nowMs, reason: dispatch.reason, runSeed: run.seed, roomId: dispatch.roomId, delegateId: delegate.id, wakeOrdinal: dispatch.wakeOrdinal + 1 })),
    cooldownUntil,
    consecutiveTurns,
    turnsUsed: (runtime?.turnsUsed ?? 0) + 1,
    wakeReasons: [],
    status: 'idle',
    stepSeq,
  }];
  effects.roomCycleBudgets = [...(effects.roomCycleBudgets ?? []), { ...budget, turnsConsumed: budget.turnsConsumed + 1 }];
  consume('consumed', parsed);
}

/** Settle one document-operation batch through the pure settlement core
 * (write authority: active member of the room holding the primary link). */
function settleDocumentBatch(input: {
  run: RunView;
  session: UnmoderatedCaucusSession;
  context: RoomPlanContext;
  effects: CommitEffects;
  events: StepEvent[];
  delegate: DelegateView;
  roomId: string;
  documentId: string;
  expectedRevision: number;
  operations: import('../../../domain/src/document-operations.js').DocumentOperation[];
  rationale: string;
  stepSeq: number;
  controllerType: 'agent' | 'human' | 'assisted';
  outcome?: ActivityOutcome;
  batchId: string;
}): void {
  const { run, session, context, effects, events, delegate, roomId, documentId, expectedRevision, operations, stepSeq, outcome, batchId } = input;
  // Room-turn document control is always delegate-controlled (the CHECK
  // constraint on controller_type only accepts 'delegate' | 'chair').
  const rowControllerType: 'delegate' | 'chair' = 'delegate';
  const document = context.documents.get(documentId);
  if (!document || operations.length === 0) return;
  const primaryLink = context.workspaceLinks.find((link) => link.documentId === documentId && link.roomId === roomId && link.isPrimary && link.unlinkedAtStepSeq === null);
  if (!primaryLink) return;
  const baseRevision = context.documentRevisions.get(documentId) ?? 0;
  const settlement = settleDocumentOperations({
    document,
    content: context.documentContents.get(documentId)!,
    batches: [{ id: batchId, opportunityId: roomOpportunityId(run.id, stepSeq, roomId, delegate.id), documentId, primaryRoomId: roomId, delegateId: delegate.id, expectedDocumentRevision: expectedRevision, operations, rationale: input.rationale, canonicalHash: sha256Canonical({ documentId, expectedDocumentRevision: expectedRevision, operations }) }],
    existingConflicts: context.openConflicts.get(documentId) ?? [],
    policy: DEFAULT_DOCUMENT_POLICY,
  });
  const committedRevision = settlement.createsRevision ? baseRevision + 1 : baseRevision;
  for (const [index, operation] of settlement.accepted.entries()) {
    effects.documentOperationResults = [...(effects.documentOperationResults ?? []), {
      id: operationIdFor(batchId, index),
      runId: run.id,
      documentId,
      roomId,
      batchId,
      authorDelegateId: delegate.id,
      controllerType: rowControllerType,
      baseDocumentRevision: expectedRevision,
      operation,
      operationHash: sha256Canonical(operation),
      status: 'committed',
      rejectionCode: null,
      stepAttemptId: null,
      activityId: outcome?.activityId ?? null,
      invocationId: null,
      committedRevision: settlement.createsRevision ? committedRevision : null,
      committedStepId: null,
      recordState: 'committed',
    }];
  }
  for (const [index, rejected] of settlement.rejected.entries()) {
    effects.documentOperationResults = [...(effects.documentOperationResults ?? []), {
      id: operationIdFor(`${batchId}_rej`, index),
      runId: run.id,
      documentId,
      roomId,
      batchId,
      authorDelegateId: delegate.id,
      controllerType: rowControllerType,
      baseDocumentRevision: expectedRevision,
      operation: rejected.operation,
      operationHash: sha256Canonical(rejected.operation),
      status: 'rejected',
      rejectionCode: rejected.code,
      stepAttemptId: null,
      activityId: outcome?.activityId ?? null,
      invocationId: null,
      committedRevision: null,
      committedStepId: null,
      recordState: 'committed',
    }];
  }
  if (settlement.createsRevision) {
    effects.documentRevisionCreates = [...(effects.documentRevisionCreates ?? []), {
      id: `${documentId}_r${String(committedRevision).padStart(8, '0')}`,
      documentId,
      revision: committedRevision,
      parentRevision: baseRevision,
      content: settlement.nextContent,
      contentHash: sha256Canonical(settlement.nextContent),
      settlementCycle: session.cycle,
    }];
  }
  for (const change of settlement.conflictChanges) {
    effects.documentConflictChanges = [...(effects.documentConflictChanges ?? []), change];
  }
  if (settlement.accepted.length > 0) {
    const roomAccess = context.rooms.get(roomId)?.access;
    events.push(event(roomAccess === 'invite_only' ? 'delegate_private' : 'public', 'substream.document_revision_committed', `${delegate.country} commits document operations in ${roomId}.`, delegate.id, { roomId, documentId, revision: settlement.createsRevision ? committedRevision : baseRevision, accepted: settlement.accepted.length, rejected: settlement.rejected.length }));
  }
}

/** Reduce the settled outcomes of one turn round (agent path). */
function settleRoomTurns(input: {
  run: RunView;
  session: UnmoderatedCaucusSession;
  context: RoomPlanContext;
  roster: DelegateView[];
  outcomes: ActivityOutcome[];
  activities: PlannedActivity[];
  events: StepEvent[];
  effects: CommitEffects;
}): void {
  const { run, session, context, roster, outcomes, activities, events, effects } = input;
  const pendingMessages = new Map<string, number>();
  const pendingMessageIds = new Set<string>();
  for (const outcome of outcomes) {
    if (outcome.actorId === null) continue;
    const activity = activities.find((item) => item.id === outcome.activityId);
    let dispatch: DispatchEntry | null = null;
    if (activity?.triggerRef) {
      try { dispatch = JSON.parse(activity.triggerRef) as DispatchEntry; } catch { dispatch = null; }
    }
    if (!dispatch || !dispatch.roomId || !dispatch.delegateId) continue;
    const delegate = roster.find((item) => item.id === outcome.actorId);
    if (!delegate) continue;
    settleOneTurn({ run, session, context, dispatch, delegate, outcome, controllerType: 'agent', stepSeq: run.stepSeq + 1, events, effects, pendingMessages, pendingMessageIds });
  }
}

/** §C4 backroom convergence (user spec §5): auto-kick the stuck solo
 * occupant of any active/forming room. A guest-only room (all memberships
 * left) is not solo — nothing to kick. Returns effect rows; the caller
 * spreads them into its effects accumulator. */
export function sweepSoloRooms(input: {
  runId: string;
  stepSeq: number;
  memberships: Map<string, Array<{ delegateId: string; status: string }>>;
  roomStatuses: Map<string, string>;
}): Pick<CommitEffects, 'roomMembershipChanges' | 'roomPresenceChanges' | 'roomStatusChanges'> {
  const { runId, stepSeq, memberships, roomStatuses } = input;
  const roomMembershipChanges: NonNullable<CommitEffects['roomMembershipChanges']> = [];
  const roomPresenceChanges: NonNullable<CommitEffects['roomPresenceChanges']> = [];
  const roomStatusChanges: NonNullable<CommitEffects['roomStatusChanges']> = [];
  for (const [roomId, members] of memberships) {
    if (roomStatuses.get(roomId) !== 'active' && roomStatuses.get(roomId) !== 'forming') continue;
    const activeMembers = members.filter((membership) => membership.status === 'active');
    if (activeMembers.length !== 1 || members.length > 1) continue;
    const solo = activeMembers[0]!;
    roomMembershipChanges.push({ roomId, delegateId: solo.delegateId, action: 'leave', stepSeq });
    roomPresenceChanges.push({ runId, delegateId: solo.delegateId, activeRoomId: null, enteredAtRoomSeq: null, stepSeq });
    roomStatusChanges.push({ roomId, status: 'idle_for_cycle', closedStepSeq: null, idleCycles: 1 });
  }
  return { roomMembershipChanges, roomPresenceChanges, roomStatusChanges };
}

/** Cycle-boundary settlement: human submissions, opportunity expiry, the
 * parent clock decrement (exactly once per settlement), and routing. */
function reduceCycleSettlement(run: RunView, state: ProceduralState, session: UnmoderatedCaucusSession, context: RoomPlanContext, roster: DelegateView[]): StepDecision {
  const active = state.activeSession as UnmoderatedCaucusSession;
  const events: StepEvent[] = [];
  const effects: CommitEffects = {};
  // Human submissions settle at the boundary (validated like agent turns).
  for (const opportunity of context.opportunities) {
    if (opportunity.status !== 'submitted') continue;
    const parsedId = parseRoomOpportunityId(opportunity.id);
    const delegate = roster.find((item) => item.id === opportunity.delegateId);
    if (!parsedId || !delegate) {
      effects.opportunityUpdates = [...(effects.opportunityUpdates ?? []), { id: opportunity.id, runId: run.id, status: 'declined', stepSeq: run.stepSeq + 1 }];
      continue;
    }
    let submission: RoomTurnSubmission | null = null;
    if (opportunity.submissionJson) {
      try { submission = parseRoomTurnSubmission(opportunity.id, parsedId.roomId, JSON.parse(opportunity.submissionJson) as Record<string, unknown>); } catch { submission = null; }
    }
    if (!submission) {
      effects.opportunityUpdates = [...(effects.opportunityUpdates ?? []), { id: opportunity.id, runId: run.id, status: 'declined', stepSeq: run.stepSeq + 1 }];
      continue;
    }
    settleOneTurn({
      run,
      session,
      context,
      dispatch: { roomId: parsedId.roomId, delegateId: opportunity.delegateId, cycle: opportunity.cycle ?? session.cycle, reason: 'periodic_check', score: 0, wakeOrdinal: 0, decisionOrdinal: 0, dueAt: context.nowMs },
      delegate,
      submission,
      controllerType: 'human',
      stepSeq: run.stepSeq + 1,
      events,
      effects,
      pendingMessages: new Map<string, number>(),
      pendingMessageIds: new Set<string>(),
    });
  }
  // Open windows close at the boundary (expired).
  for (const opportunity of context.opportunities) {
    if (opportunity.status === 'open') {
      effects.opportunityUpdates = [...(effects.opportunityUpdates ?? []), { id: opportunity.id, runId: run.id, status: 'expired', stepSeq: run.stepSeq + 1 }];
    }
  }
  // §C4: auto-kick solo occupants and idle their rooms before the idle-closure check.
  const sweep = sweepSoloRooms({ runId: run.id, stepSeq: run.stepSeq + 1, memberships: context.memberships, roomStatuses: new Map([...context.rooms.values()].map((room) => [room.id, room.status])) });
  for (const change of sweep.roomMembershipChanges ?? []) effects.roomMembershipChanges = [...(effects.roomMembershipChanges ?? []), change];
  for (const change of sweep.roomPresenceChanges ?? []) effects.roomPresenceChanges = [...(effects.roomPresenceChanges ?? []), change];
  for (const change of sweep.roomStatusChanges ?? []) effects.roomStatusChanges = [...(effects.roomStatusChanges ?? []), change];
  // Early idle closure: a settled cycle with no dispatches and no messages
  // (from the second cycle on) ends the session.
  if (active.cycle >= 2 && active.dispatchedTurnsThisCycle === 0 && active.messagesThisCycle === 0) {
    active.stage = 'closing';
    active.status = 'closing';
    return update(state, session, 'substream.cycle_idle_closed', 'substream.cycle_idle_closed', [...events, event('public', 'substream.unmoderated_caucus_closing', 'The unmoderated caucus has no active rooms and closes.')], effects);
  }
  active.remainingSeconds -= session.secondsPerCycle;
  events.push(event('public', 'substream.cycle_settled', `Cycle ${active.cycle} of the unmoderated caucus settled; ${active.remainingSeconds} seconds remain.`, null, { cycle: active.cycle, remainingSeconds: active.remainingSeconds, finalCycle: active.cycle >= active.maxCycles }));
  if (active.cycle >= active.maxCycles) {
    active.finalCycle = true;
    active.stage = 'final_consolidation';
  } else {
    active.cycle += 1;
    // The final cycle's constraints apply DURING the cycle, so the flag
    // flips when the last cycle opens (validators + mock scripting read it).
    if (active.cycle >= active.maxCycles) active.finalCycle = true;
    active.stage = 'cycle_open';
  }
  return update(state, session, 'substream.cycle_settled', 'substream.cycle_settled', events, effects);
}

/** §remediation 9.3: the deterministic unmoderated-caucus teardown shared
 * by natural and Chair-forced closure — rooms settled (persistent →
 * dormant, ephemeral → closed), presence cleared, open room opportunities
 * expired, session row closed, then a clean motion window or completion. */
function forceCloseCaucus(run: RunView, state: ProceduralState, session: UnmoderatedCaucusSession, rooms: RoomPlanContext | undefined, completion: CommitteeCompletionPolicy, extraEvents: StepEvent[] = [], extraEffects: CommitEffects = {}): StepDecision {
  const active = state.activeSession as UnmoderatedCaucusSession;
  const events: StepEvent[] = [...extraEvents];
  const effects: CommitEffects = { ...extraEffects };
  const stepSeq = run.stepSeq + 1;
  for (const roomId of active.activeRoomIds) {
    const room = rooms?.rooms.get(roomId);
    if (!room || room.status === 'closed' || room.status === 'dormant') continue;
    if (room.persistence === 'persistent') {
      effects.roomStatusChanges = [...(effects.roomStatusChanges ?? []), { roomId, status: 'dormant', closedStepSeq: null, idleCycles: 1 }];
      active.dormantRoomIds.push(roomId);
    } else {
      effects.roomStatusChanges = [...(effects.roomStatusChanges ?? []), { roomId, status: 'closed', closedStepSeq: stepSeq }];
    }
    if (room.access !== 'invite_only') {
      events.push(event('public', 'substream.room_closed', `The room “${room.title}” closed with the caucus.`, null, { roomId, kind: room.kind }));
    }
  }
  for (const presence of rooms?.presence.values() ?? []) {
    if (presence.activeRoomId !== null) {
      effects.roomPresenceChanges = [...(effects.roomPresenceChanges ?? []), { runId: run.id, delegateId: presence.delegateId, activeRoomId: null, enteredAtRoomSeq: null, stepSeq }];
    }
  }
  for (const opportunity of rooms?.opportunities ?? []) {
    if (opportunity.status === 'open') {
      effects.opportunityUpdates = [...(effects.opportunityUpdates ?? []), { id: opportunity.id, runId: run.id, status: 'expired', stepSeq }];
    }
  }
  events.push(event('public', 'substream.unmoderated_caucus_closed', `The unmoderated caucus on “${session.purpose}” closed.`, null, { cycles: active.cycle }));
  return sessionClosureDecision(run, state, session, events, effects, completion);
}

export const unmoderatedCaucusHandler: SessionHandler<UnmoderatedCaucusSession> = {
  kind: 'unmoderated_caucus',

  plan({ run, session, workerEpoch, retryOrdinal = 1, rooms }) {
    switch (session.stage) {
      case 'opening':
      case 'cycle_open':
      case 'cycle_settlement':
      case 'closing':
        return plan(run, workerEpoch, retryOrdinal, [systemActivity(run, workerEpoch, 1, retryOrdinal, 'settle_deliberation_cycle', `${session.stage}.transition`)]);
      case 'rooms_active':
      case 'final_consolidation':
        if (!rooms) throw new Error('Unmoderated-caucus planning requires the room context.');
        return planRoomTurns(run, workerEpoch, retryOrdinal, rooms, session);
    }
  },

  reduce({ run, state, session, delegates: roster, outcomes, context: reduceContext }) {
    const rooms = reduceContext.rooms;
    const planned = reduceContext.plan;
    const active = state.activeSession as UnmoderatedCaucusSession;
    switch (session.stage) {
      case 'opening': {
        active.cycle = 1;
        active.finalCycle = session.maxCycles === 1;
        active.stage = 'cycle_open';
        active.status = 'active';
        return update(state, session, 'substream.unmoderated_caucus_opened', 'substream.unmoderated_caucus_opened', [event('public', 'substream.unmoderated_caucus_opened', `An unmoderated caucus on “${session.purpose}” is opened for ${session.totalSeconds} seconds.`, null, { purpose: session.purpose, cycles: session.maxCycles, totalSeconds: session.totalSeconds })]);
      }
      case 'cycle_open': {
        if (!rooms) throw new Error('Unmoderated-caucus reduction requires the room context.');
        const effects: CommitEffects = {};
        for (const roomId of active.activeRoomIds) {
          const room = rooms.rooms.get(roomId);
          if (!room || room.status === 'closed' || room.status === 'dormant') continue;
          effects.roomCycleBudgets = [...(effects.roomCycleBudgets ?? []), { id: roomCycleBudgetIdFor(roomId, active.cycle), runId: run.id, roomId, cycle: active.cycle, turnBudget: rooms.limits.turnBudgetPerRoomPerCycle, turnsConsumed: 0, staleRetriesUsed: 0, createdStepSeq: run.stepSeq + 1 }];
          const members = (rooms.memberships.get(roomId) ?? []).filter((membership) => membership.status === 'active');
          for (const membership of members) {
            const runtime = rooms.runtime.get(runtimeKey(roomId, membership.delegateId));
            if (!runtime) continue;
            effects.roomRuntimeUpdates = [...(effects.roomRuntimeUpdates ?? []), { ...runtime, nextEligibleAt: null, cooldownUntil: null, status: 'idle', stepSeq: run.stepSeq + 1 }];
          }
        }
        active.dispatchedTurnsThisCycle = 0;
        active.messagesThisCycle = 0;
        active.roomlessTurnsUsedThisCycle = 0;
        active.stage = 'rooms_active';
        return update(state, session, 'substream.cycle_opened', 'substream.cycle_opened', [event('public', 'substream.cycle_opened', `Cycle ${active.cycle} of the unmoderated caucus is open.`, null, { cycle: active.cycle, finalCycle: active.finalCycle })], effects);
      }
      case 'rooms_active': {
        if (outcomes[0]?.actorId === null) {
          active.stage = 'cycle_settlement';
          return update(state, session, 'substream.rooms_idle', 'substream.rooms_idle', []);
        }
        const events: StepEvent[] = [];
        const effects: CommitEffects = { randomDraws: drawsForRound(run, rooms!, session) };
        settleRoomTurns({ run, session, context: rooms!, roster, outcomes, activities: planned?.activities ?? [], events, effects });
        return update(state, session, 'substream.turns_settled', 'substream.turns_settled', events, effects);
      }
      case 'cycle_settlement':
        return reduceCycleSettlement(run, state, session, rooms!, roster);
      case 'final_consolidation': {
        if (outcomes[0]?.actorId === null) {
          active.stage = 'closing';
          active.status = 'closing';
          return update(state, session, 'substream.consolidation_complete', 'substream.consolidation_complete', []);
        }
        const events: StepEvent[] = [];
        const effects: CommitEffects = { randomDraws: drawsForRound(run, rooms!, session) };
        settleRoomTurns({ run, session, context: rooms!, roster, outcomes, activities: planned?.activities ?? [], events, effects });
        return update(state, session, 'substream.turns_settled', 'substream.turns_settled', events, effects);
      }
      case 'closing': {
        return forceCloseCaucus(run, state, session, rooms, reduceContext.completion);
      }
    }
  },

  // §remediation 9.3: a Chair-forced close of an unmoderated caucus runs
  // the SAME deterministic teardown as the natural close — rooms settled
  // (persistent → dormant, ephemeral → closed), presence cleared, open room
  // opportunities expired, plus this session's participation windows
  // expired — atomically in the one fenced resolution, then a clean motion
  // window or run completion.
  forceClose({ run, state, session, context, sessionWindows }) {
    return forceCloseCaucus(run, state, session, context.rooms, context.completion, [event('public', 'substream.unmoderated_caucus_closed', `The Chair closes the unmoderated caucus on “${session.purpose}”.`, null, { cycles: (state.activeSession as UnmoderatedCaucusSession).cycle, forced: true })], { participationWindowSettlements: sessionWindowExpirations(sessionWindows) });
  },

  isNaturalBoundary(session) {
    return session.stage === 'cycle_settlement' || session.stage === 'closing';
  },
};
