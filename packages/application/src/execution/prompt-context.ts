/**
 * §12.8: invocation prompt assembly — the bounded public-event tail, the
 * room-context line (shared planning snapshot or store-derived), the
 * registry-derived mandatory obligation, the procedural snapshot with the
 * INJECTED document repository, and the opportunity line.
 * The prompt assembly was inline in the original runToolLoopInner; it is
 * extracted here as buildPrompt (the §12.8 responsibilities), with the
 * loop keeping the allowed-tools/budget logic and message progression.
 */
import { HarnessDatabase, SqliteDocumentRepository } from '../../../persistence/src/index.js';
import { roomContextPromptFor, roomContextPromptForSnapshot, type RoomPlanContext } from '../deliberation-room-context.js';
import { buildDelegateProceduralView } from '../delegate-procedural-view.js';
import { delegatePolicyPrompt } from '../../../domain/src/scenario-policy.js';
import { parseRoomOpportunityId } from '../../../domain/src/deliberation-room.js';
import type { DelegateView, InvocationReason, RunView, ToolName } from '../../../contracts/src/index.js';
import { isMandatoryInvocation, invocationSpec } from '../../../domain/src/invocation-registry.js';
import { DEFAULT_NUDGES, renderNudgeTemplate } from '../../../scenario/src/nudges.js';
import { resolveNudgeVariables } from './nudge-variables.js';
import { buildAssignmentPrompt, buildInvocationPrompt, buildProtocolPrompt, buildRulesPrompt } from '../../../prompts/src/index.js';
import type { ProviderMessage } from '../../../providers/src/index.js';
import type { ProceduralState } from '../step-committer.js';
import { TimelineView } from '../timeline-view.js';
import type { Scenario } from '../../../scenario/src/index.js';
import { ConferenceOperationsService } from '../conference-operations-service.js';

/** §prompt-diet: single clip bound for inline prompt text. Deterministic
 * (no per-item randomness) and long enough to keep intent legible. */
function clipPromptText(text: unknown): string {
  const value = String(text ?? '');
  return value.length > 384 ? `${value.slice(0, 384)}…[clipped ${value.length - 384}]` : value;
}

/** The engine's shared unmoderated-caucus planning snapshot override
 * (§audit PERF-03); mirrors the field previously on ActivityExecutor. */
export type RoomContextOverride = {
  context: RoomPlanContext;
  session: { cycle: number; finalCycle: boolean } | null;
} | null;

/** Shape of HarnessDatabase.activeSessionInfo (materialized session history). */
type SessionInfo = {
  id: string;
  cursor: number;
  history: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string; toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>; toolCallId?: string }>;
};

/** §12.8: invocation prompt assembly. §7.2: all branch-sensitive reads go
 * through the TimelineView facade — never direct raw-repository access. */
export class PromptContextBuilder {
  private readonly view: TimelineView;
  /** §backroom-diplomacy: membership-filtered channel reads for the
   * CHANNELS prompt block (listChannels scopes to the delegate). */
  private readonly operations: ConferenceOperationsService;
  /** §audit PERF-04: per-run/per-step prompt snapshot. Scenario + template
   * contracts are run-immutable; lineage summaries are step-immutable — one
   * fetch per step shared by every delegate turn, never ~12 reads per
   * continuation. Bounded (latest 64 steps across runs; lineage predicates
   * embed branch ids so keys must not grow unbounded).
   * ponytail: plain Map + clear; LRU if eviction churn ever matters. */
  private readonly runStatics = new Map<string, { scenario: Scenario; documentTemplateContracts: unknown }>();
  private readonly stepLineage = new Map<string, Array<Record<string, unknown>>>();

  constructor(
    private readonly store: HarnessDatabase,
    private readonly documents: SqliteDocumentRepository,
    /** Live room-context override (the facade's public field); read at call
     * time so the engine's in-flight snapshot is always current. */
    private readonly roomContext: () => RoomContextOverride,
  ) {
    this.view = new TimelineView(store, documents);
    this.operations = new ConferenceOperationsService(store);
  }

  /** Scenario + template contracts: run-immutable, fetched once per run. */
  private staticsFor(runId: string): { scenario: Scenario; documentTemplateContracts: unknown } {
    const cached = this.runStatics.get(runId);
    if (cached) return cached;
    const fresh = {
      scenario: this.store.scenario(runId),
      // Run-scoped template snapshots are immutable. External agents receive
      // the same compact block contract that drives the operator viewer, so
      // document guidance and rendering can never drift during a run.
      documentTemplateContracts: this.store.documentTemplates.agentContracts(runId),
    };
    if (this.runStatics.size > 128) this.runStatics.clear();
    this.runStatics.set(runId, fresh);
    return fresh;
  }

  /** Scenario-overridable activity nudge (prompts.nudges) or built-in default. */
  private buildNudge(run: RunView, delegate: DelegateView, reason: InvocationReason, allowedTools: ToolName[], state: ProceduralState, scenario: Scenario): string {
    const template = scenario.prompts.nudges?.[reason] ?? DEFAULT_NUDGES[reason];
    if (!template) return '';
    const mandatory = isMandatoryInvocation(reason);
    const primaryTool = invocationSpec(reason).primaryTerminalTool ?? allowedTools[0] ?? 'end_turn';
    const text = renderNudgeTemplate(template, resolveNudgeVariables(reason, {
      store: this.store, run, scenario, delegate, allowedTools,
      primaryTool, obligation: mandatory ? 'mandatory' : 'optional', state,
    }));
    return `ACTIVITY_NUDGE ${JSON.stringify({ reason, text })}

`;
  }

  /** Lineage phase summaries: step-immutable, memoized per (run, step). */
  private lineageSummaries(run: RunView): Array<Record<string, unknown>> {
    const key = `${run.id}:${run.stepSeq}`;
    const cached = this.stepLineage.get(key);
    if (cached) return cached;
    const fresh = this.computeLineageSummaries(run);
    if (this.stepLineage.size > 64) this.stepLineage.clear();
    this.stepLineage.set(key, fresh);
    return fresh;
  }

  private computeLineageSummaries(run: RunView): Array<Record<string, unknown>> {
    if (!run.activeBranchId) return [];
    const lineage = this.store.timelines.lineage(run.id, run.activeBranchId);
    const summaries: Array<{ facts: string; narrativeStatus: string; narrative: string | null; checkpointKind: string; stepSeq: number }> = [];
    for (let index = 0; index < lineage.length; index += 1) {
      const nextBranch = lineage[index + 1];
      const forkCheckpoint = nextBranch?.forkCheckpointId ? this.store.timelines.checkpoint(nextBranch.forkCheckpointId) : undefined;
      const visibleThroughStep = forkCheckpoint?.stepSeq ?? run.stepSeq;
      summaries.push(...this.store.timelines.phaseSummariesThrough(run.id, lineage[index]!.id, visibleThroughStep));
    }
    return summaries.sort((left, right) => left.stepSeq - right.stepSeq).slice(-4).map((item) => ({
      checkpointKind: item.checkpointKind,
      stepSeq: item.stepSeq,
      facts: JSON.parse(item.facts) as Record<string, unknown>,
      narrativeStatus: item.narrativeStatus,
      narrative: item.narrative,
    }));
  }

  /** The full invocation prompt: protocol + assignment + session history +
   * user turn (room context line, invocation prompt, procedural snapshot,
   * opportunity line). §audit PERF-04: scenario/state/templates are read
   * ONCE per build (statics + lineage memoized per run/step above) — the
   * previous body re-read scenario and state up to 3 times each. */
  buildPrompt(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, session: SessionInfo | undefined, allowedTools: ToolName[]): ProviderMessage[] {
    const { scenario, documentTemplateContracts } = this.staticsFor(run.id);
    const active = this.view.active(run.id);
    const state = this.store.state(run.id) as unknown as ProceduralState;
    // §C1 presence-cost: a delegate whose presence is inside a deliberation
    // room is not in the main conference area — they cannot follow the
    // public feed while they are away. Their feed tail is empty for the
    // duration (they catch up via read_transcript after leaving, where the
    // normal cursor logic replays what they missed).
    const presence = this.store.roomPresence(run.id).find((row) => String(row.delegate_id) === delegate.id);
    const inRoom = Boolean(presence && presence.active_room_id !== null && presence.active_room_id !== undefined && String(presence.active_room_id) !== '');
    // §audit PERF-01: bounded public tail after the delegate cursor — never
    // the full history. §7.2: through the facade (visible lineage only).
    const unseen = inRoom ? [] : active.publicEventsSince(session?.cursor ?? 0, 400).map((item) => item.content);
    const mandatory = isMandatoryInvocation(reason);
    // §Phase-4: room turns carry their committed room context inline so the
    // deterministic mock can script from state alone (no invented ids).
    let roomContextLine = '';
    // §prompt-diet: the inbox block re-sent 20 FULL notes on every provider
    // call (measured 44k chars avg on run_426e1faa). Latest 8 notes, text
    // clipped — the long tail stays reachable via read_direct_notes.
    const privateNotes = active.directNotes(delegate.id)
      .filter((row) => String(row.sender_delegate_id) !== delegate.id)
      .slice(-8)
      .map((row) => ({ id: row.id, senderDelegateId: row.sender_delegate_id, subject: row.subject, text: clipPromptText(row.text), createdAt: row.created_at }));
    if (privateNotes.length > 0) roomContextLine += `PRIVATE_NOTE_INBOX ${JSON.stringify(privateNotes)}\n\n`;
    if (reason === 'note_passing') {
      const peers = active.delegateStats().filter((item) => item.id !== delegate.id).map((item) => ({ id: item.id, country: item.country }));
      roomContextLine += `NOTE_PASSING_CONTEXT ${JSON.stringify({ peers })}

`;
    }
    // §C3 backroom convergence: the round's context is now a ROOM_CONTEXT-
    // shaped backroom block — the delegate's watermarked transcript in the
    // group room (chat lines {seq, sender, text}) plus the backroom lobby
    // (other backrooms visible, invite_only flagged, no member lists).
    // Message text is prompt-diet clipped; the full tail stays reachable
    // via read_room_messages.
    if (reason === 'backroom_diplomacy') {
      const presence = this.store.roomPresence(run.id).find((row) => String(row.delegate_id) === delegate.id);
      const roomId = presence && presence.active_room_id !== null ? String(presence.active_room_id) : null;
      const allDelegates = this.store.delegates(run.id);
      const roomRow = roomId !== null ? this.store.roomRow(run.id, roomId) : undefined;
      const watermark = roomRow && presence && presence.entered_at_room_seq !== null ? Number(presence.entered_at_room_seq) : 0;
      const transcript = roomId !== null && roomRow
        ? this.store.roomMessagesTail(run.id, roomId, 10, watermark).map((row) => ({ seq: Number(row.room_seq), sender: String(row.sender_delegate_id), text: clipPromptText(String(row.text)) }))
        : [];
      const memberIds = roomId !== null
        ? this.store.roomMemberships(run.id, roomId).filter((row) => String(row.status) === 'active').map((row) => String(row.delegate_id))
        : [];
      const lobby = this.store.roomRows(run.id)
        .filter((row) => String(row.status) === 'active' && String(row.kind) === 'bloc' && String(row.id) !== roomId)
        .filter((row) => !this.store.roomMemberships(run.id, String(row.id)).some((m) => String(m.delegate_id) === delegate.id && String(m.status) === 'active'))
        .slice(0, 8)
        .map((row) => ({ room_id: String(row.id), title: String(row.title), access: String(row.access) }));
      roomContextLine += `BACKROOM_CONTEXT ${JSON.stringify({ room_id: roomId, members: memberIds.map((id) => ({ id, country: allDelegates.find((item) => item.id === id)?.country ?? id })), transcript, lobby })}

`;
    }
    // §motion-contract: the delegate MUST see the scenario's motion contract
    // (allowed types, per-type bounds, fallback) so its raise_motion call is
    // valid the first time. Previously the snapshot carried no bounds and the
    // tool schema's static ranges were wider than the scenario's — delegates
    // proposed out-of-bounds motions that the Chair ruled out of order.
    if (reason === 'motion_intent') {
      const proc = scenario.procedure;
      const bounds = proc.configuration;
      roomContextLine += `MOTION_CONTRACT ${JSON.stringify({
        allowedMotionTypes: proc.allowedMotionTypes,
        bounds: {
          moderatedCaucus: bounds.moderatedCaucus,
          unmoderatedCaucus: bounds.unmoderatedCaucus,
          consultationOfWhole: bounds.consultationOfWhole,
        },
        fallbackCaucus: proc.fallbackCaucus,
        guidance: 'Propose a motion within these bounds; the Chair rules disallowed or out-of-bounds motions out of order.',
      })}

`;
    }
    // Nudges (roll_call, gsl_*, votes, speeches, points, answers) render
    // through one helper below — scenario-overridable templates in
    // prompts.nudges, built-in defaults in scenario/src/nudges.ts.
    // §speech-budget: the simulated speech clock is seconds of speaking time
    // (evaluateSpeech enforces targetWords = seconds × speechRate/60; >1× is
    // cut off, >2× is rejected). The delegate must be told the concrete word
    // budget for the current session — the tool schema is static and the
    // session snapshot only shows bare seconds.
    if (reason === 'recognized_speech' || reason === 'cotw_speech' || reason === 'draft_resolution_presentation') {
      // §12.8: the speech budget reads from the single state snapshot above.
      const activeSession = state.activeSession as unknown as { speakerSeconds?: number; turnSeconds?: number; presentationSeconds?: number } | null;
      const seconds = activeSession?.speakerSeconds ?? activeSession?.turnSeconds ?? activeSession?.presentationSeconds ?? 60;
      const rate = run.config.limits.speechRate ?? 130;
      const targetWords = Math.floor((seconds * rate) / 60);
      roomContextLine += `SPEECH_TIME_LIMIT: The Chair allows ${seconds} seconds of speaking time (about ${targetWords} words at the committee speech rate of ${rate} words per minute). Keep the speech within the limit — longer speeches are cut off by the Chair, and speeches about double the limit are rejected.\n\n`;
    }
    if (reason === 'substream_room_turn') {
      const parsed = parseRoomOpportunityId(opportunityId);
      if (parsed) {
        // §audit PERF-03: derive the prompt line from the engine's shared
        // planning snapshot when one is in flight — never re-read the store.
        const shared = this.roomContext()?.context;
        const session = this.roomContext()?.session ?? null;
        roomContextLine = shared !== undefined
          ? `${roomContextPromptForSnapshot(shared, delegate.id, parsed.roomId, session)}\n\n`
          : `${roomContextPromptFor(this.store, this.documents, run, delegate.id, parsed.roomId)}\n\n`;
      }
    }
    // §Phase-5: COTW speeches may cite prior public events; the mock reads
    // the id list from its own prompt (same-run, public-visibility ids).
    if (reason === 'cotw_speech') {
      // §audit PERF-01: latest tail slice — never the full history.
      const citeable = active.latestPublicEvents(12).map((item) => ({ id: item.id, type: item.type }));
      if (citeable.length > 0) roomContextLine = `COTW_CITEABLE ${JSON.stringify(citeable)}\n\n`;
    }
    // §Phase-6: draft-resolution presentation sessions embed the frozen
    // document facts (approved revision, clause ids, sponsors, active
    // question) so the deterministic mock can script from state alone.
    if (reason === 'draft_resolution_presentation' || reason === 'draft_resolution_question' || reason === 'draft_resolution_answer') {
      const presentation = state.activeSession as unknown as { draftResolutionId?: string; approvedRevision?: number; presentingSponsorIds?: string[]; leadSponsorId?: string | null; activeQuestionId?: string | null } | null;
      if (presentation?.draftResolutionId) {
        // ONE revision read (currentRevision already validates existence —
        // the separate document() existence probe was a second query).
        let clauseIds: string[] = [];
        try {
          const content = active.documentRevision(presentation.draftResolutionId).content;
          clauseIds = [...content.preambulatoryClauses, ...content.operativeClauses].map((clause) => clause.id);
        } catch { clauseIds = []; }
        roomContextLine = `PRESENTATION_CONTEXT ${JSON.stringify({ draftResolutionId: presentation.draftResolutionId, revision: presentation.approvedRevision ?? 0, clauseIds, sponsorIds: presentation.presentingSponsorIds ?? [], leadSponsorId: presentation.leadSponsorId ?? null, activeQuestionId: presentation.activeQuestionId ?? null })}

`;
      }
    }
    const sessionHistory = session?.history ?? [];
    const nudge = this.buildNudge(run, delegate, reason, allowedTools, state, scenario);
    if (nudge) roomContextLine += nudge;
    const lineageSummaries = this.lineageSummaries(run);
    // §audit PERF-04: roles for the head list come from ONE batched query,
    // never 2 per-document role reads.
    const visibleHeads = active.documents(delegate.id).slice(0, 12);
    const rolesByDocument = this.documents.roleMapForHeadList(run.id, visibleHeads.map((document) => document.id));
    const documentHeads = visibleHeads.map((document) => {
      const roles = rolesByDocument.get(document.id) ?? { sponsors: [], signatories: [] };
      return { id: document.id, type: document.documentType, status: document.status, editMode: document.editMode, currentRevision: document.currentRevision, sponsors: roles.sponsors, signatories: roles.signatories };
    });
    const conferenceContext = { schedule: scenario.conferenceSchedule, currentSession: state.scheduledSession ?? null, scheduleCursor: state.scheduleCursor ?? 0, priorPhaseSummaries: lineageSummaries, documentHeads };
    const operatorGuidance = sessionHistory.filter((message) => message.role === 'user' && message.content.startsWith('OPERATOR_GUIDANCE\n'));
    const modelHistory = sessionHistory.filter((message) => !(message.role === 'user' && message.content.startsWith('OPERATOR_GUIDANCE\n')));
    const rulesPrompt = buildRulesPrompt(scenario.rulesExcerpt ?? '');
    return [
      { role: 'system', content: buildProtocolPrompt(scenario.prompts?.protocol ?? '') },
      ...(rulesPrompt ? [{ role: 'system' as const, content: rulesPrompt }] : []),
      { role: 'system', content: buildAssignmentPrompt({ country: delegate.country, committee: scenario.committee, agenda: scenario.agenda, knowledgeDate: scenario.knowledgeDate, custom: scenario.prompts?.assignment ?? '' }) },
      { role: 'system', content: `DELEGATION_PROFILE_AND_RIGHTS\n${JSON.stringify(delegatePolicyPrompt(scenario, delegate))}` },
      { role: 'system', content: `DOCUMENT_TEMPLATE_CONTRACTS\n${JSON.stringify(documentTemplateContracts)}` },
      { role: 'system', content: `ACTIVE_CONFERENCE_CONTEXT\n${JSON.stringify(conferenceContext)}` },
      ...modelHistory,
      ...operatorGuidance,
      { role: 'user', content: `${roomContextLine}${buildInvocationPrompt({ reason, publicEvents: unseen, phase: run.phase, tools: allowedTools, obligation: mandatory ? 'mandatory' : 'optional' })}${(reason.startsWith('preparation') ? scenario.prompts?.preparation ?? '' : scenario.prompts?.conference ?? '').trim() ? `\n\nPhase instructions:\n${reason.startsWith('preparation') ? scenario.prompts?.preparation ?? '' : scenario.prompts?.conference ?? ''}` : ''}\n\nProcedure snapshot:\n${JSON.stringify(buildDelegateProceduralView({ view: active, run, state, delegateId: delegate.id }))}\n\nOpportunity ID: ${opportunityId}.` },
    ];
  }
}
