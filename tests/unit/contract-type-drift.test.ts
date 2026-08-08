/**
 * Phase 5 §10.5: contract drift guards.
 *
 * Wire types are schema-first: one canonical TypeBox definition, one derived
 * type, no manual mirrors. The runtime half validates the canonical
 * participation schemas (accept every legitimate variant, reject contract
 * violations); the compile-time half pins the wire shapes the operator UI
 * consumes to the schema-derived types.
 */
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  ParticipationTerminalContractSchema,
  ParticipationWindowContextSchema,
  type ParticipationWindowContext,
} from '../../packages/contracts/src/delegates.js';
import {
  StreamMomentSchema,
  StreamSnapshotResponseSchema,
  RuntimeEventSchema,
  StreamUpdatesResponseSchema,
  ParticipationWindowViewSchema,
  type StreamSnapshotResponse,
  type StreamUpdatesResponse,
  type RunControlView,
} from '../../packages/contracts/src/responses.js';

// ---------------------------------------------------------------------------
// Compile-time: the derived wire types are exactly the shapes the UI reads.
// ---------------------------------------------------------------------------

// The operator console consumes these; they must stay the schema-derived
// types (a hand-mirrored duplicate would compile here AND drift silently).
// Each fixture is typed as its derived wire type and must ALSO satisfy the
// exact shape the UI reads — a shape regression breaks the compile.
const _snapshotFixture: StreamSnapshotResponse = { runId: 'run_x', total: 1, latestStreamSeq: 2, moments: [], olderCursor: null, newerCursor: null, hasEarlier: false };
const _snapshotShape: { runId: string; total: number; latestStreamSeq: number; moments: unknown[]; olderCursor: string | null; newerCursor: string | null; hasEarlier: boolean } = _snapshotFixture;
const _updatesFixture: StreamUpdatesResponse = { runId: 'run_x', after: 0, latestStreamSeq: 1, nextAfter: 1, hasMore: false, updates: [] };
const _updatesShape: { runId: string; after: number; latestStreamSeq: number; nextAfter: number; hasMore: boolean; updates: unknown[] } = _updatesFixture;
const _controlFixture: RunControlView = { runId: 'run_x', desiredState: 'paused', executionMode: 'manual', remainingStepBudget: null, pauseAfterStep: false, stopRequested: false, controlRevision: 0, workerOwner: null, workerEpoch: 0, leaseExpiresAt: null, heartbeatAt: null, activeAttemptId: null, updatedAt: '2026-01-01T00:00:00.000Z', blockingReason: null, blockingState: { kind: 'none' } };
const _controlShape: { runId: string; desiredState: 'paused' | 'running'; executionMode: 'manual' | 'continuous' | 'boundary'; remainingStepBudget: number | null; pauseAfterStep: boolean; stopRequested: boolean; controlRevision: number; workerOwner: string | null; workerEpoch: number; leaseExpiresAt: string | null; heartbeatAt: string | null; activeAttemptId: string | null; updatedAt: string; blockingReason?: 'awaiting_delegate_input' | null; blockingState?: { kind: 'none' } | { kind: 'awaiting_delegate_input'; attemptId: string | null; windowId: string; delegateIds: string[]; actionKind: string } } = _controlFixture;

// The participation context type is derived from the canonical schema — pin
// the §corrective S5 invariant: every variant carries terminalContract.
const _contextCarriesTerminalContract: ParticipationWindowContext extends { terminalContract: { type: 'tool'; primaryTool: string; allowNoAction: boolean } | { type: 'document_operation_batch' } } ? true : false = true;

// ---------------------------------------------------------------------------
// Runtime: the canonical schemas enforce the wire contract.
// ---------------------------------------------------------------------------

const toolContract = {
  type: 'tool',
  primaryTool: 'request_floor',
  allowNoAction: true,
} as const;

describe('contract drift guards (§10.5)', () => {
  it('every participation context variant validates with its terminal contract', () => {
    const variants = [
      { kind: 'motion_intent', toolOpportunityId: 'opp_1', terminalContract: toolContract, allowedMotionTypes: ['moderated_caucus'], approvedDraftResolutions: [{ id: 'doc_1', title: 'Draft', revision: 2 }] },
      { kind: 'procedural_vote', toolOpportunityId: 'opp_1', terminalContract: toolContract, ballotId: 'b_1', motionId: 'm_1' },
      { kind: 'floor_request', toolOpportunityId: 'opp_1', terminalContract: toolContract, sessionId: 's_1' },
      { kind: 'recognized_speech', toolOpportunityId: 'opp_1', terminalContract: toolContract, sessionId: 's_1' },
      { kind: 'substream_room_turn', toolOpportunityId: 'opp_1', terminalContract: toolContract, roomId: 'r_1', parentSessionId: 's_1', cycle: 1, latestRoomSeq: 3, allowedTerminalActions: ['submit_room_turn'], primaryDocument: { id: 'doc_1', currentRevision: 1, clauseIds: ['c_1'] } },
      { kind: 'substream_room_turn', toolOpportunityId: 'opp_1', terminalContract: toolContract, roomId: 'r_1', parentSessionId: 's_1', cycle: 1, latestRoomSeq: 3, allowedTerminalActions: ['submit_room_turn'], primaryDocument: null },
      { kind: 'presentation_question', toolOpportunityId: 'opp_1', terminalContract: toolContract, draftResolutionId: 'doc_1', revision: 1, clauseOptions: [{ id: 'c_1', label: 'Clause 1' }] },
      { kind: 'presentation_answer', toolOpportunityId: 'opp_1', terminalContract: toolContract, draftResolutionId: 'doc_1', revision: 1, questionId: 'q_1', clauseOptions: [{ id: 'c_1', label: 'Clause 1' }] },
      { kind: 'document_action', toolOpportunityId: 'opp_1', terminalContract: { type: 'document_operation_batch' }, documentId: 'doc_1', currentRevision: 1, clauses: [{ id: 'c_1', section: 'operative', revision: 1, subclauses: [] }] },
    ] as const;
    for (const variant of variants) {
      expect(Value.Check(ParticipationWindowContextSchema, variant), `variant ${variant.kind}`).toBe(true);
    }
  });

  it('rejects a variant without the authoritative terminalContract (§corrective S5)', () => {
    const broken = { kind: 'floor_request', toolOpportunityId: 'opp_1', sessionId: 's_1' };
    expect(Value.Check(ParticipationWindowContextSchema, broken)).toBe(false);
    // The terminal tool must be a real tool name, never a free string.
    const forged = { kind: 'floor_request', toolOpportunityId: 'opp_1', terminalContract: { type: 'tool', primaryTool: 'totally_fake_tool', allowNoAction: false }, sessionId: 's_1' };
    expect(Value.Check(ParticipationWindowContextSchema, forged)).toBe(false);
  });

  it('the terminal contract schema accepts exactly tool and document_operation_batch', () => {
    expect(Value.Check(ParticipationTerminalContractSchema, { type: 'tool', primaryTool: 'give_speech', allowNoAction: false })).toBe(true);
    expect(Value.Check(ParticipationTerminalContractSchema, { type: 'document_operation_batch' })).toBe(true);
    expect(Value.Check(ParticipationTerminalContractSchema, { type: 'tool', primaryTool: 'give_speech' })).toBe(false);
    expect(Value.Check(ParticipationTerminalContractSchema, { type: 'unknown_terminal' })).toBe(false);
  });

  it('priority wire schemas validate a canonical instance (serialization suite covers live JSON)', () => {
    const moment = {
      id: 'smo_x', runId: 'run_x', firstStreamSeq: 1, lastStreamSeq: 2, revision: 3, projectionVersion: 4,
      kind: 'activity', hierarchyLevel: 'primary', visibility: 'omniscient', status: 'running', title: 't',
      metadata: {}, startedAt: new Date().toISOString(),
    };
    expect(Value.Check(StreamMomentSchema, moment)).toBe(true);
    expect(Value.Check(StreamSnapshotResponseSchema, { runId: 'run_x', total: 1, latestStreamSeq: 2, moments: [moment], olderCursor: null, newerCursor: 'c', hasEarlier: false })).toBe(true);
    expect(Value.Check(RuntimeEventSchema, { id: 'rte_x', runId: 'run_x', streamSeq: 1, eventType: 'run.status_changed', authority: 'observational', visibility: 'system', channel: 'control', occurredAt: new Date().toISOString(), payload: {} })).toBe(true);
    expect(Value.Check(StreamUpdatesResponseSchema, { runId: 'run_x', after: 0, latestStreamSeq: 1, nextAfter: 1, hasMore: false, updates: [] })).toBe(true);
    expect(Value.Check(ParticipationWindowViewSchema, {
      id: 'pw_x', runId: 'run_x', kind: 'floor_request', phase: 'conference', sessionId: null, settlementPolicy: 'chair_closes', status: 'open', revision: 0,
      requiredDelegateIds: [], receivedDelegateIds: [], openedStepId: 'st_x', openedStepSeq: 1, closedStepId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      toolOpportunityId: 'opp_1', contextVersion: 1, context: null,
    })).toBe(true);
  });
});
