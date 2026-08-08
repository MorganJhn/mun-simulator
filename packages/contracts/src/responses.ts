/**
 * §audit API-04: authoritative TypeBox response contracts for the major
 * v2 query endpoints. The wire shapes these schemas describe are the
 * application view-model shapes the routes return directly; the
 * serialization-compatibility suite (tests/integration/api-response-schemas.test.ts)
 * validates every major endpoint's live JSON against the schema here.
 */
import { Type, type Static } from '@sinclair/typebox';
import { OpaqueId, ErrorResponseSchema } from './api.js';
import { ProceduralPhase, RunViewSchema, RunViewResponseSchema, toRunViewResponse } from './run.js';
import { MotionInputSchema } from './motions.js';
import { TOOL_NAMES } from './tools.js';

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
  total: Type.Integer({ minimum: 0 }),
  latestStreamSeq: Type.Integer({ minimum: 0 }),
  moments: Type.Array(StreamMomentSchema),
  // §corrective F2: keyset cursors — opaque strings, never numeric offsets.
  olderCursor: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  newerCursor: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  hasEarlier: Type.Boolean(),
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
    runId: OpaqueId(),
    streamSeq: Type.Integer({ minimum: 0 }),
    occurredAt: Type.String(),
    runtimeEvent: RuntimeEventSchema,
    momentDelta: Type.Optional(Type.Object({
      kind: Type.Union([Type.Literal('added'), Type.Literal('updated')]),
      moment: StreamMomentSchema,
    }, { additionalProperties: false })),
    substreamMomentDelta: Type.Optional(Type.Object({
      kind: Type.Union([Type.Literal('added'), Type.Literal('updated')]),
      moment: StreamMomentSchema,
    }, { additionalProperties: false })),
    signals: Type.Array(Type.Union([
      Type.Literal('activity.updated'), Type.Literal('trace.updated'), Type.Literal('step.committed'),
      Type.Literal('run.control_updated'), Type.Literal('run.status_changed'), Type.Literal('participation.updated'),
      Type.Literal('document.updated'), Type.Literal('chair.capabilities_changed'), Type.Literal('motion.updated'),
      Type.Literal('session.updated'),
    ])),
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

export const RunListResponseSchema = Type.Array(RunViewResponseSchema);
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
  workflowKind: Type.Union([
    Type.Literal('standard'), Type.Literal('position_paper'),
  ]),
  rejectionCode: Type.Union([Type.String(), Type.Null()]),
  rejectionSummary: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });

export const DocumentsListResponseSchema = Type.Array(CommitteeDocumentViewSchema);

// ---------------------------------------------------------------------------
// Participation windows (GET /api/v2/runs/:runId/opportunities)
// ---------------------------------------------------------------------------

/** §corrective S5: the authoritative typed execution context of a window —
 * all non-user-authored terminal-tool values. Operator surfaces only;
 * never exported publicly and never in public event payloads (§7.4).
 * §corrective post-9afd2cc §7-§8: the schema mirrors the domain
 * `ParticipationWindowContext` EXACTLY — every variant carries the
 * authoritative `terminalContract` (window.kind is not sufficient
 * authority for the terminal tool), and `substream_room_turn` carries the
 * full `primaryDocument.clauseIds`. A mismatch here surfaces as a
 * serialization 500 on GET /opportunities, so this must stay in lockstep
 * with `packages/contracts/src/delegates.ts`. */
const TerminalToolContractSchema = Type.Object({
  type: Type.Literal('tool'),
  primaryTool: Type.Union(TOOL_NAMES.map((name) => Type.Literal(name))),
  allowNoAction: Type.Boolean(),
}, { additionalProperties: false });

const TerminalDocumentBatchContractSchema = Type.Object({
  type: Type.Literal('document_operation_batch'),
}, { additionalProperties: false });

const ParticipationTerminalContractSchema = Type.Union([TerminalToolContractSchema, TerminalDocumentBatchContractSchema]);

export const ParticipationWindowContextSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('motion_intent'),
    toolOpportunityId: Type.String({ minLength: 1 }),
    terminalContract: ParticipationTerminalContractSchema,
    allowedMotionTypes: Type.Array(Type.String({ minLength: 1 })),
    approvedDraftResolutions: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), title: Type.String(), revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false })),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('procedural_vote'),
    toolOpportunityId: Type.String({ minLength: 1 }),
    terminalContract: ParticipationTerminalContractSchema,
    ballotId: Type.String(),
    motionId: Type.String(),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('floor_request'),
    toolOpportunityId: Type.String({ minLength: 1 }),
    terminalContract: ParticipationTerminalContractSchema,
    sessionId: Type.String(),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('recognized_speech'),
    toolOpportunityId: Type.String({ minLength: 1 }),
    terminalContract: ParticipationTerminalContractSchema,
    sessionId: Type.String(),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('substream_room_turn'),
    toolOpportunityId: Type.String({ minLength: 1 }),
    terminalContract: ParticipationTerminalContractSchema,
    roomId: Type.String(),
    parentSessionId: Type.String(),
    cycle: Type.Integer({ minimum: 0 }),
    latestRoomSeq: Type.Integer({ minimum: 0 }),
    allowedTerminalActions: Type.Array(Type.String({ minLength: 1 })),
    primaryDocument: Type.Union([Type.Object({ id: Type.String({ minLength: 1 }), currentRevision: Type.Integer({ minimum: 0 }), clauseIds: Type.Array(Type.String({ minLength: 1 })) }, { additionalProperties: false }), Type.Null()]),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('presentation_question'),
    toolOpportunityId: Type.String({ minLength: 1 }),
    terminalContract: ParticipationTerminalContractSchema,
    draftResolutionId: Type.String(),
    revision: Type.Integer({ minimum: 0 }),
    clauseOptions: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), label: Type.String() }, { additionalProperties: false })),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('presentation_answer'),
    toolOpportunityId: Type.String({ minLength: 1 }),
    terminalContract: ParticipationTerminalContractSchema,
    draftResolutionId: Type.String(),
    revision: Type.Integer({ minimum: 0 }),
    questionId: Type.String(),
    clauseOptions: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), label: Type.String() }, { additionalProperties: false })),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('document_action'),
    toolOpportunityId: Type.String({ minLength: 1 }),
    terminalContract: ParticipationTerminalContractSchema,
    documentId: Type.String(),
    currentRevision: Type.Integer({ minimum: 0 }),
    clauses: Type.Array(Type.Object({
      id: Type.String({ minLength: 1 }),
      section: Type.Union([Type.Literal('preambulatory'), Type.Literal('operative')]),
      revision: Type.Integer({ minimum: 0 }),
      subclauses: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false })),
    }, { additionalProperties: false })),
  }, { additionalProperties: false }),
]);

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
  /** §corrective S5: the terminal tool's opportunity id (distinct from the
   * durable window id); null on legacy windows. */
  toolOpportunityId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  contextVersion: Type.Integer({ minimum: 1 }),
  /** §corrective S5: the authoritative typed execution context; null on
   * legacy windows. */
  context: Type.Union([ParticipationWindowContextSchema, Type.Null()]),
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
  currentRevision: Type.Integer({ minimum: 0 }),
  primaryRoomId: Type.Union([Type.String(), Type.Null()]),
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
  budgets: Type.Array(SubstreamBudgetSchema),
  document: Type.Union([SubstreamDocumentSchema, Type.Null()]),
  myOpportunities: Type.Array(SubstreamOpportunitySchema),
}, { additionalProperties: false });

/** §corrective S10 (§12.3): one paged message transport — no args = latest
 * tail, `before` = preceding older page, `after` = only newer messages. */
export const SubstreamMessagesResponseSchema = Type.Object({
  messages: Type.Array(SubstreamMessageSchema),
  oldestRoomSeq: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  latestRoomSeq: Type.Integer({ minimum: 0 }),
  hasOlder: Type.Boolean(),
  hasNewer: Type.Boolean(),
  nextBefore: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  nextAfter: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

// ---------------------------------------------------------------------------
// §corrective S13 (§15.3): controller, submission, position-paper, health,
// export-metadata and Chair response contracts — the routes declare these
// schemas so the wire can never silently drift from the contract.
// ---------------------------------------------------------------------------

export const ControllerAssignmentResponseSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  runId: Type.String({ minLength: 1 }),
  delegateId: Type.String({ minLength: 1 }),
  controllerType: Type.Union([Type.Literal('agent'), Type.Literal('human'), Type.Literal('assisted')]),
  principalId: Type.Union([Type.String(), Type.Null()]),
  agentProfileId: Type.Union([Type.String(), Type.Null()]),
  activeFromStepSeq: Type.Integer({ minimum: 0 }),
  activeThroughStepSeq: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  status: Type.Union([Type.Literal('scheduled'), Type.Literal('active'), Type.Literal('ended')]),
  createdAt: Type.String(),
}, { additionalProperties: false });
export const ControllerAssignmentsResponseSchema = Type.Array(ControllerAssignmentResponseSchema);
export const ControllerTransitionResponseSchema = Type.Object({
  changed: Type.Boolean(),
  assignment: Type.Union([ControllerAssignmentResponseSchema, Type.Null()]),
}, { additionalProperties: false });

/** The wire submission result is the persisted row (snake_case): the
 * service returns store rows directly, and the web only consumes
 * {status, commandId}. */
export const SubmissionResultResponseSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  run_id: Type.String({ minLength: 1 }),
  opportunity_id: Type.String({ minLength: 1 }),
  delegate_id: Type.String({ minLength: 1 }),
  action_type: Type.String({ minLength: 1 }),
  payload_json: Type.String(),
  payload_hash: Type.String(),
  expected_step_seq: Type.Integer({ minimum: 0 }),
  expected_phase: ProceduralPhase,
  expected_session_id: Type.Union([Type.String(), Type.Null()]),
  expected_opportunity_revision: Type.Integer({ minimum: 0 }),
  principal_id: Type.String(),
  command_id: Type.String({ minLength: 1 }),
  status: Type.Union([Type.Literal('received'), Type.Literal('validated'), Type.Literal('rejected'), Type.Literal('consumed')]),
  committed_step_id: Type.Union([Type.String(), Type.Null()]),
  created_at: Type.String(),
}, { additionalProperties: false });

const ResolutionClauseSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  kind: Type.Union([Type.Literal('preambulatory'), Type.Literal('operative')]),
  orderKey: Type.String(),
  text: Type.String(),
  revision: Type.Integer({ minimum: 0 }),
  subclauses: Type.Array(Type.Object({
    id: Type.String({ minLength: 1 }),
    orderKey: Type.String(),
    text: Type.String(),
    revision: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
const PositionPaperContentSchema = Type.Object({
  title: Type.String(),
  topic: Type.String(),
  preambulatoryClauses: Type.Array(ResolutionClauseSchema),
  operativeClauses: Type.Array(ResolutionClauseSchema),
}, { additionalProperties: false });
export const PositionPaperDocumentSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  runId: Type.String({ minLength: 1 }),
  documentType: Type.String({ minLength: 1 }),
  status: Type.String({ minLength: 1 }),
  editMode: Type.String({ minLength: 1 }),
  ownerDelegateId: Type.Union([Type.String(), Type.Null()]),
  primaryRoomId: Type.Union([Type.String(), Type.Null()]),
  currentRevision: Type.Integer({ minimum: 0 }),
  submittedRevision: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  submittedContentHash: Type.Union([Type.String(), Type.Null()]),
  createdByDelegateId: Type.String({ minLength: 1 }),
  createdStepSeq: Type.Integer({ minimum: 0 }),
  createdAt: Type.String(),
  updatedAt: Type.String(),
  visibilityScope: Type.String({ minLength: 1 }),
  workflowKind: Type.String({ minLength: 1 }),
  rejectionCode: Type.Union([Type.String(), Type.Null()]),
  rejectionSummary: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });
export const PositionPaperRevisionSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  documentId: Type.String({ minLength: 1 }),
  revision: Type.Integer({ minimum: 0 }),
  parentRevision: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  content: PositionPaperContentSchema,
  contentHash: Type.String(),
  settlementCycle: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  committedStepId: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
}, { additionalProperties: false });
export const PositionPaperResponseSchema = Type.Object({
  document: PositionPaperDocumentSchema,
  revisions: Type.Array(PositionPaperRevisionSchema),
}, { additionalProperties: false });
export const PositionPaperRevisionResultSchema = Type.Object({
  documentId: Type.String({ minLength: 1 }),
  revision: Type.Integer({ minimum: 0 }),
  changed: Type.Boolean(),
}, { additionalProperties: false });

export const HealthResponseSchema = Type.Object({
  ok: Type.Boolean(),
  checks: Type.Record(Type.String(), Type.Boolean()),
}, { additionalProperties: false });
export const ExportMetadataSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  path: Type.String({ minLength: 1 }),
  contentHash: Type.String(),
  audience: Type.Union([Type.Literal('public'), Type.Literal('operator_audit'), Type.Literal('delegate_private')]),
  authorizedDelegateId: Type.Union([Type.String(), Type.Null()]),
  snapshotStepSeq: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  createdAt: Type.String(),
}, { additionalProperties: false });
export const ExportsListResponseSchema = Type.Array(ExportMetadataSchema);

export const ChairCapabilitiesResponseSchema = Type.Object({
  runId: Type.String({ minLength: 1 }),
  stepSeq: Type.Integer({ minimum: 0 }),
  phase: ProceduralPhase,
  controlRevision: Type.Integer({ minimum: 0 }),
  activeSessionId: Type.Union([Type.String(), Type.Null()]),
  actions: Type.Array(Type.Object({
    action: Type.String({ minLength: 1 }),
    enabled: Type.Boolean(),
    reason: Type.Optional(Type.String()),
    eligibleDelegateIds: Type.Optional(Type.Array(Type.String())),
    eligibleDocumentIds: Type.Optional(Type.Array(Type.String())),
    constraints: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export const ChairCommandResponseSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  runId: Type.String({ minLength: 1 }),
  commandType: Type.String({ minLength: 1 }),
  payload: Type.Record(Type.String(), Type.Unknown()),
  requestHash: Type.String(),
  expectedStepSeq: Type.Integer({ minimum: 0 }),
  expectedPhase: ProceduralPhase,
  expectedControlRevision: Type.Integer({ minimum: 0 }),
  expectedActiveSessionId: Type.Union([Type.String(), Type.Null()]),
  status: Type.Union([Type.Literal('accepted'), Type.Literal('running'), Type.Literal('completed'), Type.Literal('rejected'), Type.Literal('cancelled')]),
  acceptedStepId: Type.Union([Type.String(), Type.Null()]),
  rejectionCode: Type.Union([Type.String(), Type.Null()]),
  rejectionSummary: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String(),
  completedAt: Type.Union([Type.String(), Type.Null()]),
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
