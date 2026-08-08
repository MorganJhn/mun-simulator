import type { ProceduralPhase } from './run.js';

export type DelegateControllerType = 'agent' | 'human' | 'assisted';
export type ParticipationWindowKind = 'motion_intent' | 'procedural_vote' | 'floor_request' | 'recognized_speech' | 'substream_room_turn' | 'document_action' | 'presentation_question' | 'presentation_answer';
export type ParticipationWindowSettlementPolicy = 'all_required' | 'deadline' | 'chair_closes';
export type ParticipationWindowStatus = 'open' | 'ready_to_settle' | 'settling' | 'settled' | 'cancelled' | 'expired';
export type DelegateActionSubmissionStatus = 'received' | 'validated' | 'rejected' | 'consumed';
export type DelegateChannelKind = 'direct_note' | 'group_note' | 'deliberation_room';

export interface DelegateControlAssignment {
  id: string;
  runId: string;
  delegateId: string;
  controllerType: DelegateControllerType;
  principalId: string | null;
  agentProfileId: string | null;
  activeFromStepSeq: number;
  activeThroughStepSeq: number | null;
  status: 'scheduled' | 'active' | 'ended';
}

export interface ParticipationWindow {
  id: string;
  runId: string;
  kind: ParticipationWindowKind;
  phase: ProceduralPhase;
  sessionId: string | null;
  settlementPolicy: ParticipationWindowSettlementPolicy;
  status: ParticipationWindowStatus;
}

export interface DelegateActionSubmission {
  id: string;
  runId: string;
  opportunityId: string;
  delegateId: string;
  actionType: string;
  payloadJson: string;
  payloadHash: string;
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;
  expectedSessionId: string | null;
  expectedOpportunityRevision: number;
  /** §corrective S5: the window context_version the client echoed — real
   * OCC; a stale echo is rejected. */
  expectedContextVersion: number;
  principalId: string;
  commandId: string;
  status: DelegateActionSubmissionStatus;
}

/**
 * §corrective S5: the AUTHORITATIVE execution context of a participation
 * window — the discriminated shape a client needs to build the terminal
 * tool call. All non-user-authored values (opportunity id, ballot id, room
 * id, document head, clause ids, revisions) come from here, NEVER from
 * free-text fields. `toolOpportunityId` is the terminal tool's
 * `opportunity_id`, distinct from the durable window id. Stored on the
 * window as `context_json`; operator-only — never exported publicly and
 * never included in public event payloads (§7.4).
 */
export type ParticipationWindowContext =
  | {
      kind: 'motion_intent';
      toolOpportunityId: string;
      allowedMotionTypes: string[];
      approvedDraftResolutions: Array<{ id: string; title: string; revision: number }>;
    }
  | {
      kind: 'procedural_vote';
      toolOpportunityId: string;
      ballotId: string;
      motionId: string;
    }
  | {
      kind: 'floor_request';
      toolOpportunityId: string;
      sessionId: string;
    }
  | {
      kind: 'recognized_speech';
      toolOpportunityId: string;
      sessionId: string;
    }
  | {
      kind: 'substream_room_turn';
      toolOpportunityId: string;
      roomId: string;
      parentSessionId: string;
      cycle: number;
      latestRoomSeq: number;
      allowedTerminalActions: string[];
      primaryDocument: { id: string; currentRevision: number } | null;
    }
  | {
      kind: 'presentation_question';
      toolOpportunityId: string;
      draftResolutionId: string;
      revision: number;
      clauseOptions: Array<{ id: string; label: string }>;
    }
  | {
      kind: 'presentation_answer';
      toolOpportunityId: string;
      draftResolutionId: string;
      revision: number;
      questionId: string;
      clauseOptions: Array<{ id: string; label: string }>;
    }
  | {
      kind: 'document_action';
      toolOpportunityId: string;
      documentId: string;
      currentRevision: number;
      clauses: Array<{
        id: string;
        section: 'preambulatory' | 'operative';
        revision: number;
        subclauses: Array<{ id: string; revision: number }>;
      }>;
    };

/** The window view the operator console reads: the durable window plus the
 * terminal-tool opportunity identity and the typed execution context. */
export interface ParticipationWindowWithContext extends ParticipationWindow {
  revision: number;
  requiredDelegateIds: string[];
  receivedDelegateIds: string[];
  openedStepId: string;
  openedStepSeq: number | null;
  closedStepId: string | null;
  createdAt: string;
  updatedAt: string;
  toolOpportunityId: string | null;
  contextVersion: number;
  context: ParticipationWindowContext | null;
}
