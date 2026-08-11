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
import { isMandatoryInvocation } from '../../../domain/src/invocation-registry.js';
import { buildAssignmentPrompt, buildInvocationPrompt, buildProtocolPrompt } from '../../../prompts/src/index.js';
import type { ProviderMessage } from '../../../providers/src/index.js';
import type { ProceduralState } from '../step-committer.js';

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

/** §12.8: invocation prompt assembly. */
export class PromptContextBuilder {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly documents: SqliteDocumentRepository,
    /** Live room-context override (the facade's public field); read at call
     * time so the engine's in-flight snapshot is always current. */
    private readonly roomContext: () => RoomContextOverride,
  ) {}

  private lineageSummaries(run: RunView): Array<Record<string, unknown>> {
    if (!run.activeBranchId) return [];
    const lineage = this.store.timelines.lineage(run.id, run.activeBranchId);
    const summaries: Array<{ facts: string; narrativeStatus: string; narrative: string | null; checkpointKind: string; stepSeq: number }> = [];
    for (let index = 0; index < lineage.length; index += 1) {
      const nextBranch = lineage[index + 1];
      const forkCheckpoint = nextBranch?.forkCheckpointId ? this.store.timelines.checkpoint(nextBranch.forkCheckpointId) : undefined;
      const visibleThroughStep = forkCheckpoint?.stepSeq ?? run.stepSeq;
      summaries.push(...this.store.db.prepare(`SELECT s.facts_json AS facts,s.narrative_status AS narrativeStatus,s.narrative,c.checkpoint_kind AS checkpointKind,c.step_seq AS stepSeq
        FROM run_phase_summaries s JOIN run_phase_checkpoints c ON c.id=s.checkpoint_id
        WHERE s.run_id=? AND s.branch_id=? AND c.step_seq<=? ORDER BY c.step_seq`).all(run.id, lineage[index]!.id, visibleThroughStep) as typeof summaries);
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
   * opportunity line). */
  buildPrompt(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, session: SessionInfo | undefined, allowedTools: ToolName[]): ProviderMessage[] {
    const scenario = this.store.scenario(run.id);
    // §audit PERF-01: bounded public tail after the delegate cursor — never
    // the full history.
    const unseen = this.store.publicEventsAfter(run.id, session?.cursor ?? 0, 400).map((item) => item.content);
    const mandatory = isMandatoryInvocation(reason);
    // §Phase-4: room turns carry their committed room context inline so the
    // deterministic mock can script from state alone (no invented ids).
    let roomContextLine = '';
    const privateNotes = this.store.delegateMessageRows(run.id, delegate.id)
      .filter((row) => String(row.sender_delegate_id) !== delegate.id)
      .slice(-20)
      .map((row) => ({ id: row.id, senderDelegateId: row.sender_delegate_id, subject: row.subject, text: row.text, createdAt: row.created_at }));
    if (privateNotes.length > 0) roomContextLine += `PRIVATE_NOTE_INBOX ${JSON.stringify(privateNotes)}\n\n`;
    if (reason === 'note_passing') {
      const peers = this.store.delegates(run.id).filter((item) => item.id !== delegate.id).map((item) => ({ id: item.id, country: item.country }));
      roomContextLine += `NOTE_PASSING_CONTEXT ${JSON.stringify({ peers })}\n\n`;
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
      const citeable = this.store.latestPublicEvents(run.id, 12).map((item) => ({ id: item.id, type: item.type }));
      if (citeable.length > 0) roomContextLine = `COTW_CITEABLE ${JSON.stringify(citeable)}\n\n`;
    }
    // §Phase-6: draft-resolution presentation sessions embed the frozen
    // document facts (approved revision, clause ids, sponsors, active
    // question) so the deterministic mock can script from state alone.
    if (reason === 'draft_resolution_presentation' || reason === 'draft_resolution_question' || reason === 'draft_resolution_answer') {
      const session = this.store.state(run.id).activeSession as { draftResolutionId?: string; approvedRevision?: number; presentingSponsorIds?: string[]; leadSponsorId?: string | null; activeQuestionId?: string | null } | null;
      if (session?.draftResolutionId) {
        const document = this.documents.get(run.id, session.draftResolutionId);
        let clauseIds: string[] = [];
        if (document) {
          const content = this.documents.currentRevision(run.id, session.draftResolutionId).content;
          clauseIds = [...content.preambulatoryClauses, ...content.operativeClauses].map((clause) => clause.id);
        }
        roomContextLine = `PRESENTATION_CONTEXT ${JSON.stringify({ draftResolutionId: session.draftResolutionId, revision: session.approvedRevision ?? 0, clauseIds, sponsorIds: session.presentingSponsorIds ?? [], leadSponsorId: session.leadSponsorId ?? null, activeQuestionId: session.activeQuestionId ?? null })}\n\n`;
      }
    }
    const sessionHistory = session?.history ?? [];
    // Run-scoped template snapshots are immutable. External agents receive
    // the same compact block contract that drives the operator viewer, so
    // document guidance and rendering can never drift during a run.
    const documentTemplateContracts = this.store.documentTemplates.agentContracts(run.id);
    const state = this.store.state(run.id) as unknown as ProceduralState;
    const lineageSummaries = this.lineageSummaries(run);
    const documentHeads = this.documents.listVisible({ runId: run.id, viewerDelegateId: delegate.id, operator: false }).slice(0, 12).map((document)=>({ id:document.id,type:document.documentType,status:document.status,editMode:document.editMode,currentRevision:document.currentRevision,sponsors:this.documents.roleDelegateIds(run.id,document.id,'sponsor'),signatories:this.documents.roleDelegateIds(run.id,document.id,'signatory') }));
    const conferenceContext = { schedule: scenario.conferenceSchedule, currentSession: state.scheduledSession ?? null, scheduleCursor: state.scheduleCursor ?? 0, priorPhaseSummaries: lineageSummaries, documentHeads };
    const operatorGuidance = sessionHistory.filter((message) => message.role === 'user' && message.content.startsWith('OPERATOR_GUIDANCE\n'));
    const modelHistory = sessionHistory.filter((message) => !(message.role === 'user' && message.content.startsWith('OPERATOR_GUIDANCE\n')));
    return [
      { role: 'system', content: buildProtocolPrompt(scenario.prompts?.protocol ?? '') },
      { role: 'system', content: buildAssignmentPrompt({ country: delegate.country, committee: scenario.committee, agenda: scenario.agenda, knowledgeDate: scenario.knowledgeDate, custom: scenario.prompts?.assignment ?? '' }) },
      { role: 'system', content: `DELEGATION_PROFILE_AND_RIGHTS\n${JSON.stringify(delegatePolicyPrompt(scenario, delegate))}` },
      { role: 'system', content: `DOCUMENT_TEMPLATE_CONTRACTS\n${JSON.stringify(documentTemplateContracts)}` },
      { role: 'system', content: `ACTIVE_CONFERENCE_CONTEXT\n${JSON.stringify(conferenceContext)}` },
      ...modelHistory,
      ...operatorGuidance,
      { role: 'user', content: `${roomContextLine}${buildInvocationPrompt({ reason, publicEvents: unseen, phase: run.phase, tools: allowedTools, obligation: mandatory ? 'mandatory' : 'optional' })}${(reason.startsWith('preparation') ? scenario.prompts?.preparation ?? '' : scenario.prompts?.conference ?? '').trim() ? `\n\nPhase instructions:\n${reason.startsWith('preparation') ? scenario.prompts?.preparation ?? '' : scenario.prompts?.conference ?? ''}` : ''}\n\nProcedure snapshot:\n${JSON.stringify(buildDelegateProceduralView({ store: this.store, documents: this.documents, run, state, delegateId: delegate.id }))}\n\nOpportunity ID: ${opportunityId}.` },
    ];
  }
}
