/**
 * §audit API-04: authoritative TypeBox response contracts for the major
 * v2 query endpoints. The wire shapes these schemas describe are the
 * application view-model shapes the routes return directly; the
 * serialization-compatibility suite (tests/integration/api-response-schemas.test.ts)
 * validates every major endpoint's live JSON against the schema here.
 */
import { Type, type Static } from '@sinclair/typebox';
import { OpaqueId, ErrorResponseSchema } from './api.js';
import { RunViewSchema } from './run.js';
import { MotionInputSchema } from './motions.js';

export { ErrorResponseSchema };

// ---------------------------------------------------------------------------
// Stream moments (GET /api/v2/runs/:runId/stream, /stream-updates)
// ---------------------------------------------------------------------------

const StreamMomentStatus = Type.Union([
  Type.Literal('scheduled'), Type.Literal('running'), Type.Literal('waiting'),
  Type.Literal('completed'), Type.Literal('failed'), Type.Literal('cancelled'),
]);
const StreamMomentKind = Type.Union([
  Type.Literal('activity'), Type.Literal('listener_cluster'), Type.Literal('proceeding'),
  Type.Literal('step_boundary'), Type.Literal('control_notice'), Type.Literal('technical_notice'),
  Type.Literal('document_presentation'), Type.Literal('question_exchange'),
]);
const StreamMomentHierarchyLevel = Type.Union([
  Type.Literal('primary'), Type.Literal('secondary'), Type.Literal('ambient'), Type.Literal('technical'),
]);
const RuntimeEventVisibility = Type.Union([
  Type.Literal('public'), Type.Literal('delegate_private'), Type.Literal('omniscient'), Type.Literal('system'),
]);

export const StreamMomentSchema = Type.Object({
  id: OpaqueId(),
  runId: OpaqueId(),
  firstStreamSeq: Type.Integer({ minimum: 0 }),
  lastStreamSeq: Type.Integer({ minimum: 0 }),
  revision: Type.Integer({ minimum: 0 }),
  projectionVersion: Type.Integer({ minimum: 0 }),
  kind: StreamMomentKind,
  hierarchyLevel: StreamMomentHierarchyLevel,
  visibility: RuntimeEventVisibility,
  activityId: Type.Optional(Type.String({ minLength: 1 })),
  stepAttemptId: Type.Optional(Type.String({ minLength: 1 })),
  committedStepId: Type.Optional(Type.String({ minLength: 1 })),
  actorId: Type.Optional(OpaqueId()),
  status: StreamMomentStatus,
  title: Type.String({ minLength: 1 }),
  summary: Type.Optional(Type.String()),
  startedAt: Type.String(),
  completedAt: Type.Optional(Type.String()),
  metadata: Type.Record(Type.String(), Type.Unknown()),
}, { additionalProperties: false });

export const StreamSnapshotResponseSchema = Type.Object({
  runId: OpaqueId(),
  offset: Type.Integer({ minimum: 0 }),
  limit: Type.Integer({ minimum: 0 }),
  total: Type.Integer({ minimum: 0 }),
  hasMore: Type.Boolean(),
  latestStreamSeq: Type.Integer({ minimum: 0 }),
  moments: Type.Array(StreamMomentSchema),
}, { additionalProperties: false });

export const RuntimeEventSchema = Type.Object({
  id: OpaqueId(),
  runId: OpaqueId(),
  streamSeq: Type.Integer({ minimum: 0 }),
  eventType: Type.String({ minLength: 1 }),
  authority: Type.String({ minLength: 1 }),
  visibility: RuntimeEventVisibility,
  channel: Type.String({ minLength: 1 }),
  scope: Type.Optional(Type.String()),
  scopeId: Type.Optional(Type.String()),
  roomSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  stepAttemptId: Type.Optional(Type.String({ minLength: 1 })),
  committedStepId: Type.Optional(Type.String({ minLength: 1 })),
  activityId: Type.Optional(Type.String({ minLength: 1 })),
  invocationId: Type.Optional(Type.String({ minLength: 1 })),
  traceNodeId: Type.Optional(Type.String({ minLength: 1 })),
  actorId: Type.Optional(Type.String({ minLength: 1 })),
  domainEventId: Type.Optional(Type.String({ minLength: 1 })),
  status: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String()),
  occurredAt: Type.String(),
  payload: Type.Record(Type.String(), Type.Unknown()),
}, { additionalProperties: false });

export const StreamUpdatesResponseSchema = Type.Object({
  runId: OpaqueId(),
  after: Type.Integer({ minimum: 0 }),
  latestStreamSeq: Type.Integer({ minimum: 0 }),
  nextAfter: Type.Integer({ minimum: 0 }),
  hasMore: Type.Boolean(),
  updates: Type.Array(Type.Object({
    streamSeq: Type.Integer({ minimum: 0 }),
    momentDelta: Type.Optional(Type.Object({
      kind: Type.Union([Type.Literal('added'), Type.Literal('updated')]),
      moment: StreamMomentSchema,
    }, { additionalProperties: false })),
    runtimeEvent: Type.Optional(RuntimeEventSchema),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

// ---------------------------------------------------------------------------
// Run control (GET /api/v2/runs/:runId/control)
// ---------------------------------------------------------------------------

export const RunControlViewSchema = Type.Object({
  runId: OpaqueId(),
  desiredState: Type.Union([Type.Literal('paused'), Type.Literal('running')]),
  executionMode: Type.Union([
    Type.Literal('manual'), Type.Literal('continuous'), Type.Literal('boundary'),
  ]),
  remainingStepBudget: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  pauseAfterStep: Type.Boolean(),
  stopRequested: Type.Boolean(),
  controlRevision: Type.Integer({ minimum: 0 }),
  workerOwner: Type.Union([OpaqueId(), Type.Null()]),
  workerEpoch: Type.Integer({ minimum: 0 }),
  leaseExpiresAt: Type.Union([Type.String(), Type.Null()]),
  heartbeatAt: Type.Union([Type.String(), Type.Null()]),
  activeAttemptId: Type.Union([OpaqueId(), Type.Null()]),
  updatedAt: Type.String(),
  blockingReason: Type.Union([Type.Literal('awaiting_delegate_input'), Type.Null()]),
  blockingState: Type.Union([
    Type.Object({ kind: Type.Literal('none') }, { additionalProperties: false }),
    Type.Object({
      kind: Type.Literal('awaiting_delegate_input'),
      attemptId: Type.Union([OpaqueId(), Type.Null()]),
      windowId: OpaqueId(),
      delegateIds: Type.Array(OpaqueId()),
      actionKind: Type.String({ minLength: 1 }),
    }, { additionalProperties: false }),
  ]),
}, { additionalProperties: false });

// ---------------------------------------------------------------------------
// Runs (GET /api/v1/runs), motions (GET /api/v2/runs/:runId/motions)
// ---------------------------------------------------------------------------

export const RunListResponseSchema = Type.Array(RunViewSchema);
export { RunViewSchema };

export const MotionViewResponseSchema = Type.Object({
  id: OpaqueId(),
  runId: OpaqueId(),
  proposerDelegateId: OpaqueId(),
  motionType: Type.String({ minLength: 1 }),
  payload: MotionInputSchema,
  payloadHash: Type.String({ minLength: 1 }),
  validity: Type.Union([
    Type.Literal('valid'), Type.Literal('invalid'), Type.Literal('withdrawn'),
  ]),
  rulingCode: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  rulingSummary: Type.Union([Type.String(), Type.Null()]),
  createdStepSeq: Type.Integer({ minimum: 0 }),
  createdAt: Type.String(),
}, { additionalProperties: false });

export const MotionsListResponseSchema = Type.Array(MotionViewResponseSchema);

// ---------------------------------------------------------------------------
// Documents (GET /api/v2/runs/:runId/documents)
// ---------------------------------------------------------------------------

export const CommitteeDocumentViewSchema = Type.Object({
  id: OpaqueId(),
  runId: OpaqueId(),
  documentType: Type.Union([
    Type.Literal('position_paper'), Type.Literal('working_paper'), Type.Literal('draft_resolution'),
  ]),
  status: Type.String({ minLength: 1 }),
  editMode: Type.String({ minLength: 1 }),
  ownerDelegateId: Type.Union([OpaqueId(), Type.Null()]),
  primaryRoomId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  currentRevision: Type.Integer({ minimum: 0 }),
  submittedRevision: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  submittedContentHash: Type.Union([Type.String(), Type.Null()]),
  createdByDelegateId: OpaqueId(),
  createdStepSeq: Type.Integer({ minimum: 0 }),
  createdAt: Type.String(),
  updatedAt: Type.String(),
  visibilityScope: Type.Union([
    Type.Literal('public'), Type.Literal('committee'), Type.Literal('private'),
  ]),
}, { additionalProperties: false });

export const DocumentsListResponseSchema = Type.Array(CommitteeDocumentViewSchema);

// ---------------------------------------------------------------------------
// Participation windows (GET /api/v2/runs/:runId/opportunities)
// ---------------------------------------------------------------------------

export const ParticipationWindowViewSchema = Type.Object({
  id: OpaqueId(),
  runId: OpaqueId(),
  kind: Type.Union([
    Type.Literal('motion_intent'), Type.Literal('procedural_vote'), Type.Literal('floor_request'),
    Type.Literal('recognized_speech'), Type.Literal('substream_room_turn'), Type.Literal('document_action'),
    Type.Literal('presentation_question'), Type.Literal('presentation_answer'),
  ]),
  phase: Type.String({ minLength: 1 }),
  sessionId: Type.Union([OpaqueId(), Type.Null()]),
  settlementPolicy: Type.Union([
    Type.Literal('all_required'), Type.Literal('deadline'), Type.Literal('chair_closes'),
  ]),
  status: Type.Union([
    Type.Literal('open'), Type.Literal('ready_to_settle'), Type.Literal('settling'),
    Type.Literal('settled'), Type.Literal('cancelled'), Type.Literal('expired'),
  ]),
  revision: Type.Integer({ minimum: 0 }),
  requiredDelegateIds: Type.Array(OpaqueId()),
  receivedDelegateIds: Type.Array(OpaqueId()),
  openedStepId: OpaqueId(),
  /** §remediation S2: the step sequence the window opened in, resolved
   * server-side so participation UIs need no run-wide steps fetch. */
  openedStepSeq: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  closedStepId: Type.Union([OpaqueId(), Type.Null()]),
  createdAt: Type.String(),
  updatedAt: Type.String(),
}, { additionalProperties: false });

export const ParticipationWindowsResponseSchema = Type.Array(ParticipationWindowViewSchema);

// ---------------------------------------------------------------------------
// Substreams (GET /api/v2/runs/:runId/substreams[/:roomId])
// ---------------------------------------------------------------------------

export const SubstreamSummarySchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 240 }),
  kind: Type.String({ minLength: 1 }),
  title: Type.String(),
  purpose: Type.String(),
  access: Type.String({ minLength: 1 }),
  persistence: Type.String({ minLength: 1 }),
  status: Type.String({ minLength: 1 }),
  hostDelegateId: Type.String({ minLength: 1 }),
  memberCount: Type.Integer({ minimum: 0 }),
  maxMembers: Type.Integer({ minimum: 0 }),
  latestRoomSeq: Type.Integer({ minimum: 0 }),
  primaryDocumentId: Type.Union([Type.String(), Type.Null()]),
  parentSessionId: Type.Union([Type.String(), Type.Null()]),
  createdStepSeq: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

export const SubstreamLobbyResponseSchema = Type.Object({
  rooms: Type.Array(SubstreamSummarySchema),
}, { additionalProperties: false });

export const SubstreamMessageSchema = Type.Object({
  roomSeq: Type.Integer({ minimum: 0 }),
  senderDelegateId: Type.String({ minLength: 1 }),
  text: Type.String(),
  textHash: Type.String(),
  basedOnRoomSeq: Type.Integer({ minimum: 0 }),
  replyToMessageId: Type.Union([Type.String(), Type.Null()]),
  addressedDelegateIds: Type.Array(Type.String()),
  referencedDocumentIds: Type.Array(Type.String()),
  referencedClauseIds: Type.Array(Type.String()),
  responseRequested: Type.Boolean(),
  controllerType: Type.String({ minLength: 1 }),
  createdAt: Type.String(),
}, { additionalProperties: false });

export const SubstreamMemberSchema = Type.Object({
  roomId: Type.String({ minLength: 1 }),
  delegateId: Type.String({ minLength: 1 }),
  role: Type.String({ minLength: 1 }),
  status: Type.String({ minLength: 1 }),
  invitedByDelegateId: Type.Union([Type.String(), Type.Null()]),
  joinedStepSeq: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  leftStepSeq: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
}, { additionalProperties: false });

export const SubstreamBudgetSchema = Type.Object({
  roomId: Type.String({ minLength: 1 }),
  cycle: Type.Integer({ minimum: 0 }),
  turnBudget: Type.Integer({ minimum: 0 }),
  turnsConsumed: Type.Integer({ minimum: 0 }),
  staleRetriesUsed: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

export const SubstreamDocumentSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  title: Type.String(),
  topic: Type.String(),
}, { additionalProperties: false });

export const SubstreamOpportunitySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  windowId: Type.String({ minLength: 1 }),
  delegateId: Type.String({ minLength: 1 }),
  actionKind: Type.String({ minLength: 1 }),
  status: Type.String({ minLength: 1 }),
  cycle: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  roomId: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
  submissionJson: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });

export const SubstreamRoomResponseSchema = Type.Object({
  room: SubstreamSummarySchema,
  session: Type.Union([
    Type.Object({
      id: Type.String({ minLength: 1 }),
      cycle: Type.Integer({ minimum: 0 }),
      stage: Type.String({ minLength: 1 }),
      remainingSeconds: Type.Integer({ minimum: 0 }),
      finalCycle: Type.Boolean(),
    }, { additionalProperties: false }),
    Type.Null(),
  ]),
  members: Type.Array(SubstreamMemberSchema),
  messages: Type.Array(SubstreamMessageSchema),
  budgets: Type.Array(SubstreamBudgetSchema),
  document: Type.Union([SubstreamDocumentSchema, Type.Null()]),
  myOpportunities: Type.Array(SubstreamOpportunitySchema),
}, { additionalProperties: false });

export const SubstreamMessagesResponseSchema = Type.Object({
  messages: Type.Array(SubstreamMessageSchema),
  nextAfter: Type.Integer({ minimum: 0 }),
  latestRoomSeq: Type.Integer({ minimum: 0 }),
  hasMore: Type.Boolean(),
}, { additionalProperties: false });

// ---------------------------------------------------------------------------
// Typed aliases
// ---------------------------------------------------------------------------

export type StreamSnapshotResponse = Static<typeof StreamSnapshotResponseSchema>;
export type StreamUpdatesResponse = Static<typeof StreamUpdatesResponseSchema>;
export type RunControlView = Static<typeof RunControlViewSchema>;
export type RunListResponse = Static<typeof RunListResponseSchema>;
export type MotionsListResponse = Static<typeof MotionsListResponseSchema>;
export type DocumentsListResponse = Static<typeof DocumentsListResponseSchema>;
export type ParticipationWindowsResponse = Static<typeof ParticipationWindowsResponseSchema>;
export type SubstreamLobbyResponse = Static<typeof SubstreamLobbyResponseSchema>;
export type SubstreamRoomResponse = Static<typeof SubstreamRoomResponseSchema>;
export type SubstreamMessagesResponse = Static<typeof SubstreamMessagesResponseSchema>;
