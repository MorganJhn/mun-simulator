import { describe, expect, it } from 'vitest';
import {
  calculateActiveRoomCap,
  calculateUnmoderatedCycles,
  parseDocumentOperation,
  parseRoomTurnSubmission,
  presenceAllowsEntry,
  roomCreationAllowedInCycle,
  roomIdFor,
  roomJoinAllowedInCycle,
  roomMessageIdFor,
  roomOpportunityId,
  roomVisibleTo,
  roomWakeIdFor,
  validateRoomTurnFreshness,
  workingPaperCreationAllowedInCycle,
} from '../../packages/domain/src/deliberation-room.js';
import type { CurrentRoomState, ProposedRoomTurn } from '../../packages/domain/src/deliberation-room.js';

describe('active room cap', () => {
  it('clamps ceil(delegates/4) into [2, 6]', () => {
    expect(calculateActiveRoomCap(1)).toBe(2);
    expect(calculateActiveRoomCap(4)).toBe(2);
    expect(calculateActiveRoomCap(8)).toBe(2);
    expect(calculateActiveRoomCap(12)).toBe(3);
    expect(calculateActiveRoomCap(16)).toBe(4);
    expect(calculateActiveRoomCap(20)).toBe(5);
    expect(calculateActiveRoomCap(24)).toBe(6);
    expect(calculateActiveRoomCap(100)).toBe(6);
  });
});

describe('room access policy', () => {
  const room = (access: 'open' | 'request_to_join' | 'invite_only') => ({ access });

  it('operator sees every room', () => {
    for (const access of ['open', 'request_to_join', 'invite_only'] as const) {
      expect(roomVisibleTo(room(access), { operator: true, activeMember: false })).toBe(true);
    }
  });

  it('public viewer sees discoverable rooms only', () => {
    expect(roomVisibleTo(room('open'), { operator: false, activeMember: false })).toBe(true);
    expect(roomVisibleTo(room('request_to_join'), { operator: false, activeMember: false })).toBe(true);
    expect(roomVisibleTo(room('invite_only'), { operator: false, activeMember: false })).toBe(false);
  });

  it('invite-only room is visible only to its active members', () => {
    expect(roomVisibleTo(room('invite_only'), { operator: false, activeMember: true })).toBe(true);
  });
});

describe('one active presence per delegate', () => {
  const presence = (activeRoomId: string | null) => ({ runId: 'run_x', delegateId: 'del_1', activeRoomId, enteredAtRoomSeq: null, updatedStepSeq: 1 });

  it('allows entry when idle', () => {
    expect(presenceAllowsEntry(undefined, 'room_a')).toEqual({ ok: true });
    expect(presenceAllowsEntry(presence(null), 'room_a')).toEqual({ ok: true });
  });

  it('rejects a second simultaneous room', () => {
    expect(presenceAllowsEntry(presence('room_b'), 'room_a')).toEqual({ ok: false, code: 'already_active_elsewhere' });
  });

  it('rejects re-entry into the current room', () => {
    expect(presenceAllowsEntry(presence('room_a'), 'room_a')).toEqual({ ok: false, code: 'already_in_room' });
  });
});

describe('room turn submission parsing', () => {
  const opp = 'opp_room_run_1_step_0000000001_room_run_1_0000000001_0001_del_1';
  const roomId = 'room_run_1_0000000001_0001';

  it('parses a message turn with snake_case fields', () => {
    const submission = parseRoomTurnSubmission(opp, roomId, {
      room_actions: [],
      message: {
        text: 'We support verification.',
        based_on_room_seq: 3,
        reply_to_message_id: 'rm_1',
        addressed_delegate_ids: ['del_2'],
        referenced_document_ids: ['doc_1'],
        referenced_clause_ids: ['cl_1'],
        response_requested: true,
      },
      terminal_action: 'post_room_message',
    });
    expect(submission.opportunityId).toBe(opp);
    expect(submission.roomId).toBe(roomId);
    expect(submission.message).toMatchObject({
      text: 'We support verification.',
      basedOnRoomSeq: 3,
      replyToMessageId: 'rm_1',
      addressedDelegateIds: ['del_2'],
      referencedDocumentIds: ['doc_1'],
      referencedClauseIds: ['cl_1'],
      responseRequested: true,
    });
  });

  it('converts snake_case document operations into the camelCase domain form', () => {
    const submission = parseRoomTurnSubmission(opp, roomId, {
      room_actions: [],
      document_operation_batch: {
        document_id: 'doc_1',
        expected_document_revision: 0,
        operations: [
          { type: 'add_clause', clause_id: 'cl_1', section: 'preambulatory', after_clause_id: null, text: 'Noting the record,' },
          { type: 'add_subclause', clause_id: 'cl_1', subclause_id: 'cl_1_1', after_subclause_id: null, text: 'Recommends verification,' },
          { type: 'set_title', expected_document_revision: 0, title: 'New title' },
          { type: 'comment', target_id: 'cl_1', text: 'Drafting note' },
        ],
        rationale: 'Needed for the annex.',
      },
      terminal_action: 'propose_document_operations',
    });
    expect(submission.documentOperationBatch?.operations).toEqual([
      { type: 'add_clause', clauseId: 'cl_1', section: 'preambulatory', afterClauseId: null, text: 'Noting the record,' },
      { type: 'add_subclause', clauseId: 'cl_1', subclauseId: 'cl_1_1', afterSubclauseId: null, text: 'Recommends verification,' },
      { type: 'set_title', expectedDocumentRevision: 0, title: 'New title' },
      { type: 'comment', targetId: 'cl_1', text: 'Drafting note' },
    ]);
  });

  it('rejects unknown operation types', () => {
    expect(() => parseDocumentOperation({ type: 'nonsense' })).toThrow(/Unknown document operation/);
    expect(() => parseDocumentOperation({})).toThrow(/Unknown document operation/);
  });

  it('coerces missing optional fields instead of throwing', () => {
    const operation = parseDocumentOperation({ type: 'add_clause' });
    expect(operation).toMatchObject({ type: 'add_clause', clauseId: '', section: '', afterClauseId: '', text: '' });
  });

  it('defaults terminal action to yield', () => {
    const submission = parseRoomTurnSubmission(opp, roomId, { room_actions: [] });
    expect(submission.terminalAction).toBe('yield_room_turn');
  });
});

describe('turn freshness', () => {
  const current: CurrentRoomState = {
    latestRoomSeq: 10,
    documentRevisions: { doc_1: 2 },
  };

  const propose = (overrides: Partial<ProposedRoomTurn>): ProposedRoomTurn => ({
    roomId: 'room_freshness',
    delegateId: 'del_1',
    relevance: 'general_contribution',
    basedOnRoomSeq: 10,
    basedOnDocumentRevisions: {},
    submission: parseRoomTurnSubmission('opp_freshness', 'room_freshness', { room_actions: [] }),
    ...overrides,
  });

  it('accepts fresh turns', () => {
    expect(validateRoomTurnFreshness(propose({ basedOnRoomSeq: 8 }), current)).toEqual({ fresh: true });
    expect(validateRoomTurnFreshness(propose({ relevance: 'direct_reply', basedOnRoomSeq: 9 }), current)).toEqual({ fresh: true });
  });

  it('rejects a stale direct reply (more than 2 messages behind)', () => {
    expect(validateRoomTurnFreshness(propose({ relevance: 'direct_reply', basedOnRoomSeq: 7 }), current)).toEqual({ fresh: false, code: 'stale_message_base' });
  });

  it('rejects a stale general contribution (more than 4 behind)', () => {
    expect(validateRoomTurnFreshness(propose({ relevance: 'general_contribution', basedOnRoomSeq: 5 }), current)).toEqual({ fresh: false, code: 'stale_message_base' });
  });

  it('rejects a stale document base', () => {
    expect(validateRoomTurnFreshness(propose({ relevance: 'document_action', basedOnDocumentRevisions: { doc_1: 1 } }), current)).toEqual({ fresh: false, code: 'stale_document_base' });
    expect(validateRoomTurnFreshness(propose({ relevance: 'document_action', basedOnDocumentRevisions: { doc_1: 2 } }), current)).toEqual({ fresh: true });
  });
});

describe('final-cycle validation', () => {
  it('prohibits room creation and working papers in the final cycle', () => {
    expect(roomCreationAllowedInCycle(false)).toBe(true);
    expect(roomCreationAllowedInCycle(true)).toBe(false);
    expect(workingPaperCreationAllowedInCycle(false)).toBe(true);
    expect(workingPaperCreationAllowedInCycle(true)).toBe(false);
  });

  it('allows members to stay joined in the final cycle but not new joins', () => {
    expect(roomJoinAllowedInCycle(false, false)).toBe(true);
    expect(roomJoinAllowedInCycle(true, true)).toBe(true);
    expect(roomJoinAllowedInCycle(true, false)).toBe(false);
  });
});

describe('cycle calculation', () => {
  it('maps total seconds to cycle counts', () => {
    expect(calculateUnmoderatedCycles(300)).toBe(2);
    expect(calculateUnmoderatedCycles(600)).toBe(4);
    expect(calculateUnmoderatedCycles(900)).toBe(5);
    expect(calculateUnmoderatedCycles(3600)).toBe(6);
  });
});

describe('deterministic ids', () => {
  it('produces stable run-scoped ids', () => {
    expect(roomIdFor('run_1', 7, 3)).toBe('room_run_1_0000000007_000003');
    expect(roomMessageIdFor('room_1', 4)).toBe('rmsg_room_1_0000000004');
    expect(roomWakeIdFor('run_1', 2, 'room_1', 'del_1', 5)).toBe('rwake_run_1_000002_room_1_del_1_000005');
  });

  it('round-trips opportunity ids and documents that room ids exceed OpaqueId length', () => {
    const runId = 'run_0123456789abcdef0123456789abcdef';
    const roomId = `room_${runId}_0000000037_000003`;
    const delegateId = 'del_0123456789abcdef0123456789abcdef_0001';
    const opportunityId = roomOpportunityId(runId, 40, roomId, delegateId);
    expect(opportunityId.length).toBeGreaterThan(128);
    expect(opportunityId).toMatch(new RegExp(`^opp_room_${runId}_step_0000000040_room_${roomId}_${delegateId}$`));
  });
});
