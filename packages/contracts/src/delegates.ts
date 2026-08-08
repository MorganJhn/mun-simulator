import { Type, type Static } from '@sinclair/typebox';
import { TOOL_NAMES } from './tools.js';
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

/** §10.2: schema-first — ONE canonical TypeBox definition lives here; the
 * type is derived from it (Static). responses.ts imports and reuses the
 * SCHEMA; nothing mirrors this shape by hand anymore. §corrective S5: every
 * variant carries the authoritative `terminalContract` (window.kind is not
 * sufficient authority: floor_intent → request_floor vs request_cotw_floor,
 * recognized_speech → give_speech vs give_cotw_speech), and
 * `substream_room_turn` carries the full `primaryDocument.clauseIds`.
 * §7.4: operator surfaces only — never exported publicly. */
export const ParticipationTerminalContractSchema = Type.Union([
  Type.Object({
    type: Type.Literal('tool'),
    primaryTool: Type.Union(TOOL_NAMES.map((name) => Type.Literal(name))),
    /** Whether an explicit decline may canonicalize to end_turn/no_action. */
    allowNoAction: Type.Boolean(),
  }, { additionalProperties: false }),
  Type.Object({
    type: Type.Literal('document_operation_batch'),
  }, { additionalProperties: false }),
]);

export type ParticipationTerminalContract = Static<typeof ParticipationTerminalContractSchema>;

const participationContextBase = <T extends Record<string, unknown>>(fields: T) => ({
  toolOpportunityId: Type.String({ minLength: 1 }),
  terminalContract: ParticipationTerminalContractSchema,
  ...fields,
});

export const ParticipationWindowContextSchema = Type.Union([
  Type.Object(participationContextBase({
    kind: Type.Literal('motion_intent'),
    allowedMotionTypes: Type.Array(Type.String({ minLength: 1 })),
    approvedDraftResolutions: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), title: Type.String(), revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false })),
  }), { additionalProperties: false }),
  Type.Object(participationContextBase({
    kind: Type.Literal('procedural_vote'),
    ballotId: Type.String(),
    motionId: Type.String(),
  }), { additionalProperties: false }),
  Type.Object(participationContextBase({
    kind: Type.Literal('floor_request'),
    sessionId: Type.String(),
  }), { additionalProperties: false }),
  Type.Object(participationContextBase({
    kind: Type.Literal('recognized_speech'),
    sessionId: Type.String(),
  }), { additionalProperties: false }),
  Type.Object(participationContextBase({
    kind: Type.Literal('substream_room_turn'),
    roomId: Type.String(),
    parentSessionId: Type.String(),
    cycle: Type.Integer({ minimum: 0 }),
    latestRoomSeq: Type.Integer({ minimum: 0 }),
    allowedTerminalActions: Type.Array(Type.String({ minLength: 1 })),
    primaryDocument: Type.Union([
      Type.Object({ id: Type.String({ minLength: 1 }), currentRevision: Type.Integer({ minimum: 0 }), clauseIds: Type.Array(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
      Type.Null(),
    ]),
  }), { additionalProperties: false }),
  Type.Object(participationContextBase({
    kind: Type.Literal('presentation_question'),
    draftResolutionId: Type.String(),
    revision: Type.Integer({ minimum: 0 }),
    clauseOptions: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), label: Type.String() }, { additionalProperties: false })),
  }), { additionalProperties: false }),
  Type.Object(participationContextBase({
    kind: Type.Literal('presentation_answer'),
    draftResolutionId: Type.String(),
    revision: Type.Integer({ minimum: 0 }),
    questionId: Type.String(),
    clauseOptions: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), label: Type.String() }, { additionalProperties: false })),
  }), { additionalProperties: false }),
  Type.Object(participationContextBase({
    kind: Type.Literal('document_action'),
    documentId: Type.String(),
    currentRevision: Type.Integer({ minimum: 0 }),
    clauses: Type.Array(Type.Object({
      id: Type.String({ minLength: 1 }),
      section: Type.Union([Type.Literal('preambulatory'), Type.Literal('operative')]),
      revision: Type.Integer({ minimum: 0 }),
      subclauses: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false })),
    }, { additionalProperties: false })),
  }), { additionalProperties: false }),
]);

export type ParticipationWindowContext = Static<typeof ParticipationWindowContextSchema>;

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
