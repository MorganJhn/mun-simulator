/**
 * Phase-4 §"Stream projector" (Step 4A §19-§20).
 *
 * One authoritative substream runtime event maps to one typed moment delta.
 * The substream verifier folds these deltas over a completed run's committed
 * events (in stream_seq order) to rebuild the room projection; the same
 * projector is the single place where event payloads become projection
 * fields, so the rebuild is always derivable from authoritative events.
 *
 * Cycle milestones (substream.cycle_settled / substream.cycle_opened / …)
 * are committee-scope StepEvents, not runtime events, so they never reach
 * the projector and are ignored by design.
 *
 * Payload convention: the commitStep room-effects block writes camelCase
 * payload keys (roomId, senderDelegateId, …). For robustness the delta
 * readers accept the snake_case variant of every field as a fallback and
 * always emit camelCase delta fields.
 */
import type { RuntimeEvent } from '../../domain/src/runtime-event.js';

/** Typed delta produced by one substream runtime event. All fields camelCase. */
export interface SubstreamMomentDelta {
  /** The room the delta concerns. Absent for run-scoped opportunity events
   * and for presence leaves (no room). */
  roomId?: string;
  /** substream.room_opened — room identity and initial members. */
  room?: {
    roomId: string;
    kind: string;
    access: string;
    persistence: string;
    parentSessionId: string | null;
    members: string[];
  };
  /** substream.room_status_changed. */
  roomStatus?: { roomId: string; status: string; closedStepSeq: number | null };
  /** substream.message_committed — the payload carries textHash, never text. */
  message?: {
    roomId: string;
    roomSeq: number;
    senderDelegateId: string;
    textHash: string;
    responseRequested: boolean;
    addressedDelegateIds: string[];
    referencedDocumentIds: string[];
  };
  /** substream.membership_changed. */
  membership?: { roomId: string; delegateId: string; action: string; accept: boolean | null };
  /** substream.presence_changed — activeRoomId null means the delegate left. */
  presence?: { delegateId: string; activeRoomId: string | null };
  /** substream.workspace_linked. */
  workspace?: { documentId: string; roomId: string; isPrimary: boolean; unlinkedAtStepSeq: number | null };
  /** substream.scheduler_dispatch. */
  scheduler?: {
    roomId: string;
    delegateId: string;
    cycle: number;
    decisionOrdinal: number;
    score: number | null;
    reason: string;
    wakeRef: string | null;
  };
  /** substream.wake_created. */
  wake?: {
    roomId: string;
    delegateId: string;
    cycle: number;
    wakeOrdinal: number;
    reason: string;
    dueAt: string;
    disposition: string;
  };
  /** substream.opportunity_updated. */
  opportunity?: { opportunityId: string; status: string };
  /** document.operation_accepted / document.operation_rejected. */
  document?: {
    documentId: string;
    roomId: string;
    operationType: string;
    status: string;
    rejectionCode: string | null;
    committedRevision: number | null;
  };
}

/** Read a payload field preferring the camelCase key (the emission
 * convention) and falling back to the snake_case variant. */
function field(payload: Record<string, unknown>, camel: string, snake: string): unknown {
  const value = payload[camel] ?? payload[snake];
  return value === undefined ? null : value;
}

function str(payload: Record<string, unknown>, camel: string, snake: string): string | null {
  const value = field(payload, camel, snake);
  return value === null ? null : String(value);
}

function num(payload: Record<string, unknown>, camel: string, snake: string): number | null {
  const value = field(payload, camel, snake);
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function bool(payload: Record<string, unknown>, camel: string, snake: string): boolean {
  const value = field(payload, camel, snake);
  return value === true || value === 1 || value === '1' || value === 'true';
}

function strList(payload: Record<string, unknown>, camel: string, snake: string): string[] {
  const value = field(payload, camel, snake);
  return Array.isArray(value) ? value.map(String) : [];
}

function nullableStr(value: string | null): string | null {
  return value === null || value === '' ? null : value;
}

export class SubstreamProjector {
  apply(event: RuntimeEvent): SubstreamMomentDelta {
    // The projector only consumes substream-scoped events of a room (or, for
    // opportunity updates, of the run). Committee-scope events are ignored.
    if (event.scope !== 'substream' || !event.scopeId) return {};
    const payload = event.payload;
    switch (event.eventType) {
      case 'substream.room_opened': {
        const roomId = roomIdOf(event, payload);
        return {
          roomId,
          room: {
            roomId,
            kind: str(payload, 'kind', 'kind') ?? 'unknown',
            access: str(payload, 'access', 'access') ?? 'open',
            persistence: str(payload, 'persistence', 'persistence') ?? 'ephemeral',
            parentSessionId: nullableStr(str(payload, 'parentSessionId', 'parent_session_id')),
            members: strList(payload, 'members', 'members'),
          },
        };
      }
      case 'substream.room_status_changed': {
        const roomId = roomIdOf(event, payload);
        return {
          roomId,
          roomStatus: {
            roomId,
            status: str(payload, 'status', 'status') ?? 'unknown',
            closedStepSeq: num(payload, 'closedStepSeq', 'closed_step_seq'),
          },
        };
      }
      case 'substream.message_committed': {
        const roomId = roomIdOf(event, payload);
        return {
          roomId,
          message: {
            roomId,
            roomSeq: num(payload, 'roomSeq', 'room_seq') ?? 0,
            senderDelegateId: str(payload, 'senderDelegateId', 'sender_delegate_id') ?? '',
            textHash: str(payload, 'textHash', 'text_hash') ?? '',
            responseRequested: bool(payload, 'responseRequested', 'response_requested'),
            addressedDelegateIds: strList(payload, 'addressedDelegateIds', 'addressed_delegate_ids'),
            referencedDocumentIds: strList(payload, 'referencedDocumentIds', 'referenced_document_ids'),
          },
        };
      }
      case 'substream.membership_changed': {
        const roomId = roomIdOf(event, payload);
        const accept = field(payload, 'accept', 'accept');
        return {
          roomId,
          membership: {
            roomId,
            delegateId: str(payload, 'delegateId', 'delegate_id') ?? '',
            action: str(payload, 'action', 'action') ?? 'unknown',
            accept: accept === null ? null : Boolean(accept),
          },
        };
      }
      case 'substream.presence_changed': {
        const activeRoomId = nullableStr(str(payload, 'activeRoomId', 'active_room_id'));
        const roomId = activeRoomId ?? (event.scopeId === 'none' ? undefined : event.scopeId);
        return {
          ...(roomId === undefined ? {} : { roomId }),
          presence: {
            delegateId: str(payload, 'delegateId', 'delegate_id') ?? '',
            activeRoomId,
          },
        };
      }
      case 'substream.workspace_linked': {
        const roomId = roomIdOf(event, payload);
        return {
          roomId,
          workspace: {
            documentId: str(payload, 'documentId', 'document_id') ?? '',
            roomId,
            isPrimary: bool(payload, 'isPrimary', 'is_primary'),
            unlinkedAtStepSeq: num(payload, 'unlinkedAtStepSeq', 'unlinked_at_step_seq'),
          },
        };
      }
      case 'substream.scheduler_dispatch': {
        const roomId = roomIdOf(event, payload);
        return {
          roomId,
          scheduler: {
            roomId,
            delegateId: str(payload, 'delegateId', 'delegate_id') ?? '',
            cycle: num(payload, 'cycle', 'cycle') ?? 0,
            decisionOrdinal: num(payload, 'decisionOrdinal', 'decision_ordinal') ?? 0,
            score: num(payload, 'score', 'score'),
            reason: str(payload, 'reason', 'reason') ?? '',
            wakeRef: nullableStr(str(payload, 'wakeRef', 'wake_ref')),
          },
        };
      }
      case 'substream.wake_created': {
        const roomId = roomIdOf(event, payload);
        return {
          roomId,
          wake: {
            roomId,
            delegateId: str(payload, 'delegateId', 'delegate_id') ?? '',
            cycle: num(payload, 'cycle', 'cycle') ?? 0,
            wakeOrdinal: num(payload, 'wakeOrdinal', 'wake_ordinal') ?? 0,
            reason: str(payload, 'reason', 'reason') ?? '',
            dueAt: str(payload, 'dueAt', 'due_at') ?? '',
            disposition: str(payload, 'disposition', 'disposition') ?? '',
          },
        };
      }
      case 'substream.opportunity_updated': {
        return {
          opportunity: {
            opportunityId: str(payload, 'opportunityId', 'opportunity_id') ?? '',
            status: str(payload, 'status', 'status') ?? '',
          },
        };
      }
      case 'document.operation_accepted':
      case 'document.operation_rejected': {
        const roomId = roomIdOf(event, payload);
        return {
          roomId,
          document: {
            documentId: str(payload, 'documentId', 'document_id') ?? '',
            roomId,
            operationType: str(payload, 'operationType', 'operation_type') ?? '',
            status: str(payload, 'status', 'status') ?? '',
            rejectionCode: nullableStr(str(payload, 'rejectionCode', 'rejection_code')),
            committedRevision: num(payload, 'committedRevision', 'committed_revision'),
          },
        };
      }
      default:
        // Cycle milestones and any other committee-scope StepEvents never
        // reach the projector; unknown substream event types are ignored.
        return {};
    }
  }
}

/** The room id of a room-scoped event: payload first (it is authoritative),
 * falling back to the event's scope_id. */
function roomIdOf(event: RuntimeEvent, payload: Record<string, unknown>): string {
  const fromPayload = str(payload, 'roomId', 'room_id');
  return fromPayload ?? event.scopeId!;
}
