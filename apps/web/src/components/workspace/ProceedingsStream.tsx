import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowsLeftRightIcon } from '@phosphor-icons/react/dist/csr/ArrowsLeftRight';
import { BookOpenTextIcon } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { CheckSquareIcon } from '@phosphor-icons/react/dist/csr/CheckSquare';
import { EarIcon } from '@phosphor-icons/react/dist/csr/Ear';
import { FileTextIcon } from '@phosphor-icons/react/dist/csr/FileText';
import { GaugeIcon } from '@phosphor-icons/react/dist/csr/Gauge';
import { GavelIcon } from '@phosphor-icons/react/dist/csr/Gavel';
import { HandIcon } from '@phosphor-icons/react/dist/csr/Hand';
import { MagnifyingGlassIcon } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { MemoryIcon } from '@phosphor-icons/react/dist/csr/Memory';
import { MicrophoneStageIcon } from '@phosphor-icons/react/dist/csr/MicrophoneStage';
import { NotePencilIcon } from '@phosphor-icons/react/dist/csr/NotePencil';
import { NotebookIcon } from '@phosphor-icons/react/dist/csr/Notebook';
import { PaperPlaneTiltIcon } from '@phosphor-icons/react/dist/csr/PaperPlaneTilt';
import { ChatCircleDotsIcon } from '@phosphor-icons/react/dist/csr/ChatCircleDots';
import { PresentationChartIcon } from '@phosphor-icons/react/dist/csr/PresentationChart';
import { QuestionIcon } from '@phosphor-icons/react/dist/csr/Question';
import { SignOutIcon } from '@phosphor-icons/react/dist/csr/SignOut';
import {
  ArrowDownToLine,
  Brain,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Gavel,
  History,
  Landmark,
  LoaderCircle,
  MessageSquareQuote,
  Mic,
  PanelLeft,
  PanelRightOpen,
  ScrollText,
  TriangleAlert,
} from 'lucide-react';
import type { ActiveSession, Delegate, MotionInput, Run, StreamMoment, TraceEvent } from '../../types.js';
import { compactId, copyText, formatClock, motionLabel } from '../../lib.js';
import { activityCopy, reasoningCopy, renderMarkdown, toolCopy } from '../../present.js';
import { parseReasoningTrace } from '../../view-models/reasoningTrace.js';
import { useNow } from '../../lib/useNow.js';
import { useMotion } from '../../api/motions-queries.js';
import { usePresentationQuestions } from '../../api/document-queries.js';
import { momentEvents, momentStepSeq, type ProceedingsPrivateItemVm, type ProceedingsPublicItemVm, type ProceedingsStepVm } from '../../view-models/proceedings.js';
import { motionWindowState, type MotionWindowState } from '../../view-models/motions.js';
import {
  clauseLabel,
  deriveQuestionQueue,
  groupQuestionExchanges,
  presentationClosingSummary,
  presentationSponsorsIndex,
  type PresentationClosingVm,
} from '../../view-models/presentation.js';
import type { MomentAmbientRow, MomentOperationBundle, MomentPublicCard, MomentReasoningRow, MomentToolRow } from '../../committeeMoments.model.js';
import { Menu, Tip } from '../primitives.js';
import { CountryFlag } from '../ui/country-flag.js';
import { StreamSearchJump } from '../StreamSearchJump.js';
import { DocumentPresentationCard } from '../DocumentPresentationCard.js';
import { QuestionExchangeCard, type QuestionExchangePair } from '../QuestionExchangeCard.js';
import '../../styles/workspace.css';

export type StreamDisplayMode = 'story' | 'story-plus-activity' | 'full-detail';

export type ProceedingsStreamProps = {
  run?: Run | undefined;
  stepsVm: ProceedingsStepVm[];
  /** §remediation S2: the loaded stream moments — the stream's live edge.
   * The few event-shaped derivations (motion-window strip, presentation
   * sponsor/closing summaries) reconstruct bounded event views from these. */
  moments: StreamMoment[];
  delegates: Delegate[];
  live: boolean;
  followLatest: boolean;
  density: StreamDisplayMode;
  expandedSteps: Set<number>;
  onToggleStep: (step: number) => void;
  selectedActivityId: string | undefined;
  selectedEventId: string | undefined;
  /** The run's active session (state query); the §17.2 question-queue module
   * renders only while a draft-resolution presentation is live. */
  session?: ActiveSession | null | undefined;
  historicalBanner: { text: string; actionLabel: string; onReturn: () => void } | undefined;
  onFollowLatest: (value: boolean) => void;
  onSelectActivity: (activityId: string, focusToolCallId?: string, focusReasoningId?: string) => void;
  onSelectPublicEvent: (eventId: string) => void;
  onSelectMotion: (motionId: string) => void;
  onSelectDelegate: (delegateId: string) => void;
  onSelectStep: (stepId: string, step: number) => void;
  jumpRequest: { step: number; nonce: number } | undefined;
  sessionsActive?: boolean | undefined;
  onOpenSessions?: (() => void) | undefined;
  onOpenWorkspaceControls?: (() => void) | undefined;
  onPreviewActivity?: ((activityId: string) => void) | undefined;
};

/** Public floor events that open a public-event detail panel. */
const PUBLIC_DETAIL_TYPES = new Set(['speech.delivered', 'motion.submitted', 'point.raised', 'point.answered', 'vote.cast']);

/** Flat row descriptors over the step-grouped timeline; only selectable rows
 * get focus (ui-revamp §23: roving focus for stream selectable rows). */
export type ProceedingsFlatRow =
  | { key: string; step: number; kind: 'step-header' }
  | { key: string; step: number; kind: 'procedure'; event: TraceEvent; label: string }
  | { key: string; step: number; kind: 'public-card'; card: MomentPublicCard }
  | { key: string; step: number; kind: 'bundle'; bundle: MomentOperationBundle }
  | { key: string; step: number; kind: 'tool'; row: MomentToolRow }
  | { key: string; step: number; kind: 'reasoning'; row: MomentReasoningRow }
  | { key: string; step: number; kind: 'ambient'; row: MomentAmbientRow }
  | { key: string; step: number; kind: 'result' };

/** Flatten the proceedings view model into searchable, focusable rows. */
export function flattenProceedings(stepsVm: ProceedingsStepVm[], density: StreamDisplayMode): ProceedingsFlatRow[] {
  const flat: ProceedingsFlatRow[] = [];
  for (const stepVm of stepsVm) {
    const { step } = stepVm;
    flat.push({ key: `step-${step}`, step, kind: 'step-header' });
    for (const timelineItem of stepVm.timelineItems) {
      if (timelineItem.kind === 'public') {
        const item = timelineItem.item;
        if (item.kind === 'procedure_row') {
          flat.push({ key: `evt-${item.event.id}`, step, kind: 'procedure', event: item.event, label: item.label });
        } else {
          for (const card of item.moment.publicCards) {
            flat.push({ key: `evt-${card.event.id}`, step, kind: 'public-card', card });
          }
        }
      } else if (timelineItem.kind === 'private' && density !== 'story') {
        const item = timelineItem.item;
        if (item.kind === 'activity_row') {
          flat.push({ key: item.bundle.id, step, kind: 'bundle', bundle: item.bundle });
          if (density === 'full-detail') {
            for (const traceRow of bundleTraceRows(item.bundle)) {
              if (traceRow.kind === 'tool') flat.push({ key: traceRow.row.id, step, kind: 'tool', row: traceRow.row });
              else flat.push({ key: traceRow.row.id, step, kind: 'reasoning', row: traceRow.row });
            }
          }
        } else if (item.kind === 'concurrent_cluster') {
          for (const row of item.rows) flat.push({ key: row.id, step, kind: 'ambient', row });
        } else if (item.kind === 'tool_rows') {
          for (const row of item.rows) flat.push({ key: row.id, step, kind: 'tool', row });
        }
        // floor_requests / listener_batch are informational clusters with no
        // selectable activity rows; they stay out of search and roving focus.
      } else if (timelineItem.kind === 'outcome') {
        flat.push({ key: `result-${step}-${timelineItem.result.id}`, step, kind: 'result' });
      }
    }
  }
  return flat;
}

type BundleTraceRow =
  | { kind: 'tool'; row: MomentToolRow }
  | { kind: 'reasoning'; row: MomentReasoningRow };

function bundleTraceRows(bundle: MomentOperationBundle): BundleTraceRow[] {
  return [
    ...bundle.reasoningRows.map((row) => ({ kind: 'reasoning' as const, row })),
    ...bundle.toolGroups.flatMap((group) => group.rows.map((row) => ({ kind: 'tool' as const, row }))),
  ].sort((a, b) => {
    // Within an activity, reasoning (thinking) always precedes tool actions
    if (a.kind === 'reasoning' && b.kind !== 'reasoning') return -1;
    if (b.kind === 'reasoning' && a.kind !== 'reasoning') return 1;
    return a.row.createdAt.localeCompare(b.row.createdAt) || a.row.id.localeCompare(b.row.id);
  });
}


/** Country avatar. Flags use SVG assets and retain a text fallback. */
export function FlagAvatar({ country, size = 24 }: { country: string; size?: number }) {
  return <CountryFlag country={country} size={size} />;
}

/** Nested delegate identity: stops propagation so the row still opens the
 * activity (ui-revamp invariant §6: delegate clicks never select the row). */
export function DelegateIdentityLink({ delegateId, country, onSelect }: { delegateId: string; country: string; onSelect: (id: string) => void }) {
  return (
    <button
      type="button"
      className="delegate-identity"
      onClick={(event) => {
        event.stopPropagation();
        onSelect(delegateId);
      }}
    >
      <FlagAvatar country={country} size={18} />
      <span>{country}</span>
    </button>
  );
}

/** 1 s elapsed ticker that re-renders only itself (§24.2). The tick comes
 * from the ONE shared module-level clock (§audit PERF-16) — no per-ticker
 * timers. */
function ElapsedTicker({ startedAt }: { startedAt: string }) {
  const now = useNow();
  const start = Date.parse(startedAt);
  const seconds = Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 1000)) : 0;
  const label = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return <span className="stream-elapsed mono" aria-label={`${label} elapsed`}>{label}</span>;
}

export function EventTime({ value }: { value: string }) {
  return <div className="stream-row__time mono">{formatClock(value)}</div>;
}

// ---------------------------------------------------------------------------
// Public record rows (ui-revamp §10.3-§10.5)
// ---------------------------------------------------------------------------

/** Speech card: the strongest stream element (§10.4). A COTW speech (inside
 * a consultation window, preceded by a cotw.* recognition) carries a compact
 * context chip (§16.4). */
function SpeechRecordCard({ event, delegates, run, live, selected, cotw, onSelect, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  run: Run | undefined;
  live: boolean;
  selected: boolean;
  cotw: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  const isLive = live && run?.phase === 'session_execution';
  return (
    <article
      className={`stream-speech${selected ? ' is-selected' : ''}${isLive ? ' stream-speech--live' : ''}`}
      onClick={onSelect}
    >
      <EventTime value={event.createdAt} />
      <div className="stream-speech__body">
        <div className="stream-speech__head">
          <DelegateIdentityLink delegateId={event.actorId ?? ''} country={country} onSelect={onSelectDelegate} />
          {cotw ? <span className="speech-card__cotw-mark">Consultation of the whole</span> : null}
          {isLive ? (
            <span className="stream-speech__tag"><Mic size={12} />SPEAKING</span>
          ) : (
            <span className="stream-speech__tag stream-speech__tag--done">Speech delivered</span>
          )}
          <Menu
            label="More"
            icon={<ChevronDown size={13} />}
            items={[
              { label: 'Copy speech text', icon: <Copy size={13} />, onClick: () => void copyText(event.content ?? '').catch(() => undefined) },
            ]}
          />
        </div>
        <div className="stream-speech__text">{(event.content ?? '').split('\n\n').map((paragraph, index) => <p key={index}>{paragraph}</p>)}</div>
      </div>
    </article>
  );
}

/** Type-specific card fields for the motion payload (§ Phase-2, §10.5). */
function motionFields(payload: MotionInput): string[] {
  switch (payload.motionType) {
    case 'moderated_caucus': return [`${payload.totalDurationSeconds} s total`, `${payload.speakerTimeSeconds} s speaker`];
    case 'unmoderated_caucus': return [`${payload.totalDurationSeconds} s`];
    case 'consultation_of_whole': return [`${payload.totalDurationSeconds} s total`, `${payload.turnDurationSeconds} s turns`];
    case 'present_draft_resolution': return [compactId(payload.draftResolutionId)];
  }
}

/** Motion card: type-specific fields + validity/ruling, enriched from the
 * v2 motions API (§10.5, §13). Rejected/unavailable motions render as
 * procedural states, never application errors. The motion view is a shared
 * cached query (§audit PERF-14): one entry per (run, motion) with a
 * generous staleTime — motions are immutable after commit, and the stream
 * re-renders on every SSE flush. */
function MotionRecordCard({ event, delegates, run, selected, onSelect, onSelectMotion, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  run?: Run | undefined;
  selected: boolean;
  onSelect: () => void;
  onSelectMotion?: ((motionId: string) => void) | undefined;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  const motionId = typeof event.payload?.motionId === 'string' ? event.payload.motionId : null;
  const motionQ = useMotion(run?.id, motionId ?? undefined);
  const motion = motionQ.data;
  return (
    <article className={`stream-motion${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <EventTime value={event.createdAt} />
      <span className="stream-motion__icon" aria-hidden="true"><ScrollText size={13} /></span>
      <div className="stream-motion__body">
        <span className="stream-motion__label">MOTION</span>
        <DelegateIdentityLink delegateId={event.actorId ?? ''} country={country} onSelect={onSelectDelegate} />
        <span className="stream-motion__text">{event.content}</span>
        {motion ? (
          <span className="stream-motion__meta" data-testid="motion-fields">
            <span>{motionLabel(motion.payload)} · {motionFields(motion.payload).join(' · ')}</span>
            {motion.validity === 'invalid' ? <span className="stream-motion__ruling">Ruling: {motion.rulingSummary ?? motion.rulingCode}</span> : null}
          </span>
        ) : null}
        <button type="button" className="btn btn--ghost btn--sm stream-motion__action" onClick={(e) => { e.stopPropagation(); if (motionId) onSelectMotion?.(motionId); else onSelect(); }}>
          <ScrollText size={13} />View motion
        </button>
      </div>
    </article>
  );
}

/** Point-of-order record: amber left accent. */
function PointOfOrderRecord({ event, delegates, selected, onSelect, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  selected: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  return (
    <article className={`stream-point${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <EventTime value={event.createdAt} />
      <span className="stream-point__icon" aria-hidden="true"><TriangleAlert size={13} /></span>
      <div className="stream-point__body">
        <span className="stream-point__label">POINT OF ORDER</span>
        <DelegateIdentityLink delegateId={event.actorId ?? ''} country={country} onSelect={onSelectDelegate} />
        <span className="stream-point__text">{event.content}</span>
      </div>
    </article>
  );
}

/** Compact official-record row (§10.3): time | icon | title and detail. No
 * PUBLIC RECORD band on every row. Recognition rows are enriched with the
 * recognized country and the engine-recorded requester count (§16.3); the
 * body keeps the committed event text — provenance is never inferred.
 * `closing` (§17.4) enriches the draft-resolution presentation close row
 * with the committed answered/unanswered tallies and the return note. */
function PublicProcedureRow({ event, delegates, label, recognition, closing }: {
  event: TraceEvent;
  delegates: Delegate[];
  label: string;
  recognition?: { requesterCount: number } | undefined;
  closing?: PresentationClosingVm | null | undefined;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const titleParts = [label];
  if (recognition) {
    if (delegate) titleParts.push(delegate.country);
    if (recognition.requesterCount > 0) titleParts.push(`${recognition.requesterCount} requested the floor`);
  }
  return (
    <article className="stream-procedure">
      <EventTime value={event.createdAt} />
      <span className="stream-procedure__icon" aria-hidden="true"><Gavel size={13} /></span>
      <div className="stream-procedure__body">
        <span className="stream-procedure__title">{titleParts.join(' · ')}</span>
        <span className="stream-procedure__text">
          {recognition ? '' : delegate ? `${delegate.country} — ` : ''}{event.content}
        </span>
        {closing ? (
          <span className="stream-procedure__closing">
            {closing.answered} question{closing.answered === 1 ? '' : 's'} answered · {closing.unanswered} unanswered
            {closing.returnNote ? ` · ${closing.returnNote}` : ''}
          </span>
        ) : null}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Private activity rows (ui-revamp §10.6-§10.8)
// ---------------------------------------------------------------------------

/** Compact private activity row: delegate, concise action, state,
 * executed/committed distinction — no nested card (§10.6). */
function OperationBundleRow({ bundle, run, selected, onSelectDelegate }: {
  bundle: MomentOperationBundle;
  run: Run | undefined;
  selected: boolean;
  onSelectDelegate: (id: string) => void;
}) {
  const running = bundle.status === 'running';
  const terminal = run?.status === 'completed' || run?.status === 'failed';
  const started = bundle.timing.startedAt ? formatClock(bundle.timing.startedAt) : '';
  const committed = bundle.timing.committedAt ? formatClock(bundle.timing.committedAt) : undefined;

  let timingLabel: string | undefined;
  if (running) timingLabel = undefined;
  else if (committed) timingLabel = `Executed ${started}–${bundle.timing.completedAt ? formatClock(bundle.timing.completedAt) : started} · Result committed ${committed}`;
  else if (!terminal) timingLabel = 'Executed ' + started + ' · Awaiting commit';
  else timingLabel = `Executed ${started}`;

  const action = activityCopy(bundle.activityType, bundle.activityId);

  return (
    <article className={`stream-bundle${selected ? ' is-selected' : ''}`}>
      <EventTime value={bundle.timing.startedAt ?? ''} />
      <FlagAvatar country={bundle.country} size={18} />
      <div className="stream-bundle__body">
        <DelegateIdentityLink delegateId={bundle.delegateId} country={bundle.country} onSelect={onSelectDelegate} />
        <span className="stream-bundle__verb">
          <span className={`stream-bundle__text${running ? ' is-running' : ''}`}>{action}</span>
          {running ? <span className="stream-bundle__dots" aria-hidden="true" /> : null}
        </span>
        {bundle.summaryFacts.length > 0 ? <span className="stream-bundle__facts">{bundle.summaryFacts.join(' · ')}</span> : null}
        <span className="stream-bundle__meta">
          {timingLabel ? <span className="stream-bundle__timing mono">{timingLabel}</span> : null}
        </span>
      </div>
      {running ? <ElapsedTicker startedAt={bundle.timing.startedAt ?? ''} /> : (
        <span className={`stream-bundle__status stream-bundle__status--${bundle.status}`} aria-label={bundle.status}>
          {bundle.status === 'completed' ? <Check size={13} /> : <TriangleAlert size={13} />}
        </span>
      )}
    </article>
  );
}

/** Concurrent activity row inside a cluster (§10.7). */
function ConcurrentActivityRow({ row, selected, onSelect }: {
  row: MomentAmbientRow;
  selected: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const running = row.status === 'running';
  return (
    <article className={`stream-concurrent__row${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      {running ? (
        <span className="stream-concurrent__spinner" aria-hidden="true" />
      ) : (
        <span className="stream-concurrent__done" aria-hidden="true" />
      )}
      <FlagAvatar country={row.country} size={16} />
      <span className="stream-concurrent__name">{row.country}</span>
      <span className="stream-concurrent__label">{running ? row.label : row.pastLabel}</span>
      {running && row.startedAt ? <ElapsedTicker startedAt={row.startedAt} /> : null}
    </article>
  );
}

/** §16.2 compact floor-request cluster: "Floor requests · France · India".
 * Only engine-recorded requesters are listed; countries resolve from the
 * committed delegate roster. */
function FloorRequestCluster({ requesters, delegates }: { requesters: string[]; delegates: Delegate[] }) {
  const countries = requesters.map((id) => delegates.find((delegate) => delegate.id === id)?.country ?? id);
  return (
    <div className="floor-request-cluster">
      <span className="floor-request-cluster__heading">Floor requests</span>
      <span className="floor-request-cluster__list">{countries.join(' · ')}</span>
    </div>
  );
}

/** §16.4 compact listener-batch cluster from the committed system event:
 * "Listeners · N delegates". `failed` is the engine's own payload term. */
function ListenerBatchCluster({ listeners, failed, delegates }: {
  listeners: string[];
  failed: string[];
  delegates: Delegate[];
}) {
  const countries = listeners.map((id) => delegates.find((delegate) => delegate.id === id)?.country ?? id);
  return (
    <div className="listener-batch-cluster">
      <span className="listener-batch-cluster__heading">Listeners</span>
      <span className="listener-batch-cluster__list">
        {listeners.length} {listeners.length === 1 ? 'delegate' : 'delegates'}
        {countries.length > 0 ? ` · ${countries.join(' · ')}` : ''}
      </span>
      {failed.length > 0 ? <span className="listener-batch-cluster__failed">{failed.length} failed</span> : null}
    </div>
  );
}

type ToolPresentation = { icon: ReactNode; family: string };

function toolPresentation(toolName: string): ToolPresentation {
  const iconProps = { size: 13, weight: 'bold' as const };
  switch (toolName) {
    case 'search_sources': return { icon: <MagnifyingGlassIcon {...iconProps} />, family: 'source' };
    case 'read_source': return { icon: <BookOpenTextIcon {...iconProps} />, family: 'source' };
    case 'read_research_bank': return { icon: <MemoryIcon {...iconProps} />, family: 'memory' };
    case 'write_research_bank': return { icon: <NotePencilIcon {...iconProps} />, family: 'memory' };
    case 'read_conference_notes': return { icon: <NotebookIcon {...iconProps} />, family: 'notes' };
    case 'write_conference_notes': return { icon: <NotePencilIcon {...iconProps} />, family: 'notes' };
    case 'read_direct_notes': return { icon: <ChatCircleDotsIcon {...iconProps} />, family: 'message' };
    case 'send_direct_note': return { icon: <PaperPlaneTiltIcon {...iconProps} />, family: 'message' };
    case 'read_transcript': return { icon: <EarIcon {...iconProps} />, family: 'listening' };
    case 'inspect_current_state': return { icon: <GaugeIcon {...iconProps} />, family: 'state' };
    case 'raise_motion': return { icon: <GavelIcon {...iconProps} />, family: 'procedure' };
    case 'request_floor':
    case 'request_cotw_floor': return { icon: <HandIcon {...iconProps} />, family: 'floor' };
    case 'give_speech':
    case 'give_cotw_speech': return { icon: <MicrophoneStageIcon {...iconProps} />, family: 'speech' };
    case 'raise_point':
    case 'answer_point': return { icon: <QuestionIcon {...iconProps} />, family: 'procedure' };
    case 'cast_vote': return { icon: <CheckSquareIcon {...iconProps} />, family: 'vote' };
    case 'submit_room_turn': return { icon: <PaperPlaneTiltIcon {...iconProps} />, family: 'message' };
    case 'present_draft_resolution': return { icon: <PresentationChartIcon {...iconProps} />, family: 'document' };
    case 'ask_draft_resolution_question':
    case 'answer_draft_resolution_question': return { icon: <FileTextIcon {...iconProps} />, family: 'document' };
    case 'end_preparation':
    case 'end_turn': return { icon: <SignOutIcon {...iconProps} />, family: 'terminal' };
    default: return { icon: <ArrowsLeftRightIcon {...iconProps} />, family: 'action' };
  }
}

/** Tool call row. The call stays in the main stream and expands in place. */
function ToolSummaryRow({ row, onOpenTrace }: {
  row: MomentToolRow;
  onOpenTrace: () => void;
}) {
  const statusIcon = row.status === 'running'
    ? <LoaderCircle size={12} className="stream-tool__spinner" />
    : row.status === 'success'
      ? <Check size={12} />
      : <TriangleAlert size={12} />;
  const presentation = toolPresentation(row.toolName);
  return (
    <article className="stream-tool" onClick={(event) => { event.stopPropagation(); onOpenTrace(); }}>
      <div className="stream-tool__trigger">
        <EventTime value={row.createdAt} />
        <span className="stream-tool__connector" aria-hidden="true" />
        <span className={`stream-tool__icon is-${presentation.family}`} aria-hidden="true">{presentation.icon}</span>
        <span className="stream-tool__body">
          <strong className="stream-tool__name">{toolCopy(row.toolName, row.id)}</strong>
          {row.summary ? <span className="stream-tool__summary">{row.summary}</span> : null}
        </span>
        <span className={`stream-tool__status stream-tool__status--${row.status}`} aria-label={row.status}>{statusIcon}</span>
        <PanelRightOpen size={13} className="stream-tool__open" aria-hidden="true" />
      </div>
    </article>
  );
}

/** Provider-exposed reasoning. Interactive card with in-place expand/collapse and deep drawer drilldown. */
function ReasoningTraceRow({ row, onOpenTrace }: {
  row: MomentReasoningRow;
  onOpenTrace: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const readable = parseReasoningTrace(row.content);
  const tokenTotal = (row.usage?.inputTokens ?? 0) + (row.usage?.outputTokens ?? 0);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    copyText(row.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleToggle = (e: React.MouseEvent) => {
    e.stopPropagation();
    setExpanded((prev) => !prev);
  };

  return (
    <article className={`stream-reasoning${expanded ? ' is-expanded' : ''}`}>
      <div
        className="stream-reasoning__trigger"
        onClick={handleToggle}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded((prev) => !prev);
          }
        }}
        aria-expanded={expanded}
      >
        <EventTime value={row.createdAt} />
        <span className="stream-reasoning__connector" aria-hidden="true" />
        <span className="stream-reasoning__icon" aria-hidden="true"><Brain size={13} /></span>
        <div className="stream-reasoning__body">
          <div className="stream-reasoning__header-row">
            <strong className="stream-reasoning__title">{reasoningCopy(row.id)}</strong>
            <span className="stream-reasoning__format-badge">{row.model ?? readable.format}</span>
            {tokenTotal > 0 ? (
              <span className="stream-reasoning__token-badge mono">{tokenTotal.toLocaleString()} tok</span>
            ) : null}
            <div className="stream-reasoning__actions">
              <button
                type="button"
                className="stream-reasoning__action-btn"
                onClick={handleCopy}
                title="Copy reasoning text"
                aria-label="Copy reasoning text"
              >
                {copied ? <Check size={12} className="stream-reasoning__copied-icon" /> : <Copy size={12} />}
              </button>
              <button
                type="button"
                className="stream-reasoning__action-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenTrace();
                }}
                title="Open in trace inspector"
                aria-label="Open in trace inspector"
              >
                <PanelRightOpen size={12} />
              </button>
              <button
                type="button"
                className="stream-reasoning__toggle-btn"
                onClick={handleToggle}
                aria-label={expanded ? 'Collapse reasoning' : 'Expand reasoning'}
              >
                <ChevronDown size={13} className={`stream-reasoning__chevron${expanded ? ' is-open' : ''}`} />
              </button>
            </div>
          </div>

          {expanded ? (
            <div className="stream-reasoning__content is-full" onClick={(e) => e.stopPropagation()}>
              <div className="stream-reasoning__full-markdown">
                {renderMarkdown(readable.markdown)}
              </div>
              <button type="button" className="stream-reasoning__collapse-btn" onClick={handleToggle}>
                Collapse reasoning <ChevronDown size={11} className="stream-reasoning__chevron is-open" />
              </button>
            </div>
          ) : (
            <div className="stream-reasoning__content is-preview">
              <p className="stream-reasoning__preview-text">{readable.summary}</p>
              <button type="button" className="stream-reasoning__read-more-btn" onClick={handleToggle}>
                Show full reasoning <ChevronDown size={11} />
              </button>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}


/** Outcome/result block (§10.9 step outcome). */
function ResultBlock({ result }: { result: NonNullable<ProceedingsStepVm['outcome']> }) {
  return (
    <div className={`stream-result stream-result--${result.status}`} role="note">
      <span className="stream-result__icon" aria-hidden="true"><Gavel size={13} /></span>
      <div className="stream-result__body">
        <span className="stream-result__label">OUTCOME</span>
        <span className="stream-result__title">{result.title}</span>
        {result.body ? <span className="stream-result__text">{result.body}</span> : null}
      </div>
      <span className="stream-result__time mono">{formatClock(result.committedAt)}</span>
    </div>
  );
}

/** Level D — exceptional technical/system notice. */
function TechnicalNotice({ notice }: { notice: NonNullable<ProceedingsStepVm['technical']> }) {
  return (
    <article className={`stream-system stream-system--${notice.severity}`}>
      <EventTime value={notice.time} />
      <span className="stream-system__icon" aria-hidden="true"><Landmark size={13} /></span>
      <div className="stream-system__body">
        <span className="stream-system__label">SYSTEM</span>
        <span className="stream-system__title">{notice.label}</span>
        <span className="stream-system__text">{notice.text}</span>
      </div>
    </article>
  );
}

function phaseTone(context: string): string {
  if (context === 'Moderated caucus') return 'moderated';
  if (context === 'Unmoderated caucus') return 'unmoderated';
  if (context === 'Consultation of the whole') return 'consultation';
  if (context === 'Draft resolution') return 'document';
  if (context === 'Preparation') return 'preparation';
  if (context === 'Committee floor') return 'floor';
  return 'session';
}

function phaseIcon(context: string, label: string): ReactNode {
  const value = `${context} ${label}`.toLowerCase();
  const props = { size: 17, weight: 'duotone' as const, 'aria-hidden': true };
  if (value.includes('floor')) return <HandIcon {...props} />;
  if (value.includes('speech') || value.includes('speaker')) return <MicrophoneStageIcon {...props} />;
  if (value.includes('listen')) return <EarIcon {...props} />;
  if (value.includes('point') || value.includes('question')) return <QuestionIcon {...props} />;
  if (value.includes('draft') || value.includes('document') || value.includes('presentation')) return <PresentationChartIcon {...props} />;
  if (value.includes('vote') || value.includes('ballot') || value.includes('ordered')) return <CheckSquareIcon {...props} />;
  if (value.includes('unmoderated') || value.includes('consultation') || value.includes('room')) return <ArrowsLeftRightIcon {...props} />;
  if (value.includes('preparation') || value.includes('research')) return <BookOpenTextIcon {...props} />;
  if (value.includes('complete')) return <CheckSquareIcon {...props} />;
  return <GavelIcon {...props} />;
}

// ---------------------------------------------------------------------------
// Step-grouped timeline (ui-revamp §10.1-§10.2)
// ---------------------------------------------------------------------------

const MOMENT_KIND_CLASS: Record<string, string> = {
  speech: 'moment-card--speech',
  motion: 'moment-card--motion',
  document_presentation: 'moment-card--document_presentation',
  question_exchange: 'moment-card--question_exchange',
};

const MOMENT_ICONS: Record<string, ReactNode> = {
  speech: <Mic size={14} />,
  motion: <ScrollText size={14} />,
  document_presentation: <FileText size={14} />,
  question_exchange: <MessageSquareQuote size={14} />,
};

/** §13.2: motion-window module state — live while the window collects,
 * closed through the validation/ballot pipeline, historical once the phase
 * has moved past the motion flow. It stays visible in the activity record. */
export type MotionWindowModuleState = 'live' | 'closed' | 'historical';

/** §13.2: compact in-flow motion-window status strip rendered inside the
 * stream scroll region above the first step group — not a dashboard card. */
function MotionWindowModule({ state, moduleState }: { state: MotionWindowState; moduleState: MotionWindowModuleState }) {
  const orderingLabel = state.ordered ? 'ordering complete' : 'ordering pending';
  const stats = `${state.submitted} submitted · ${state.valid} valid · ${orderingLabel}`;
  return (
    <div className="motion-window-module" data-state={moduleState} data-testid="motion-window-module">
      <span className="motion-window-module__label">Motion window</span>
      <span className="motion-window-module__stats">{stats}</span>
    </div>
  );
}

/** §17.2: compact in-flow question-queue strip for a LIVE
 * draft-resolution presentation session, rendered inside the stream scroll
 * region above the first step group — same placement and visual language as
 * the motion-window module. Queries the questions endpoint; when the query
 * fails or has no data it renders nothing (never an error card). Historical
 * sessions do not query: their question record derives from committed
 * events instead. The budget is shown only when the session itself carries
 * maxQuestions — never invented from rows. */
function QuestionQueueModule({ run, session, delegates }: {
  run: Run | undefined;
  session: ActiveSession;
  delegates: Delegate[];
}) {
  const runId = run?.id;
  const questions = usePresentationQuestions(runId, session.id);
  const queue = useMemo(
    () => (questions.data ? deriveQuestionQueue(questions.data, delegates) : undefined),
    [questions.data, delegates],
  );
  if (!queue) return null;
  const budget = typeof session.maxQuestions === 'number' ? session.maxQuestions : undefined;
  const selected = queue.selected;
  return (
    <div className="question-queue" data-state="live" data-testid="question-queue">
      <span className="question-queue__label">Question queue</span>
      <span className="question-queue__stats">
        {queue.submitted} submitted · {queue.eligible} eligible
        {budget !== undefined ? ` · budget ${budget}` : ''}
      </span>
      {selected ? (
        <span className="question-queue__selected">
          <strong>{selected.requesterCountry}</strong>
          {selected.clauseId !== null && selected.clauseId !== '' ? <span> · {clauseLabel(selected.clauseId)}</span> : null}
          <span className="question-queue__text"> — {selected.questionText}</span>
        </span>
      ) : null}
    </div>
  );
}

/** The center column: step-grouped continuous proceedings timeline
 * (ui-revamp §10): public record + private activity groups under a sticky
 * step header — no universal moment-card nesting. */
export function ProceedingsStream(props: ProceedingsStreamProps) {
  const { run, stepsVm, moments, delegates, live, followLatest, density, selectedActivityId, selectedEventId, session, historicalBanner, onFollowLatest, onSelectActivity, onSelectPublicEvent, onSelectMotion, onSelectDelegate, onSelectStep, jumpRequest, sessionsActive = false, onOpenSessions, onOpenWorkspaceControls, onPreviewActivity } = props;

  const regionRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<{ focusInput: () => void }>(null);
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const prevLengthRef = useRef(stepsVm.length);
  const programmaticScrollRef = useRef(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [flashNew, setFlashNew] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);

  const rowTotal = useMemo(
    () => stepsVm.reduce((total, stepVm) => total + stepVm.timelineItems.length + (density === 'full-detail'
      ? stepVm.privateItems.reduce((children, item) => children + (item.kind === 'activity_row' ? bundleTraceRows(item.bundle).length : 0), 0)
      : 0), 0),
    [density, stepsVm],
  );

  // §remediation S2: event-shaped derivations (motion-window strip,
  // presentation sponsors/closing) read the reconstructed bounded event
  // view of the LOADED moments — never a full-history events fetch.
  const streamEvents = useMemo(() => momentEvents(moments), [moments]);

  // §13.2: motion-window live status — pure derivation over the loaded
  // moments; the strip renders only when a motion-window step exists.
  // §16.2: live floor-request cluster for the run's in-flight step — the
  // delegates with live request_floor activities in that step (from stream
  // activity moments, before their recognition commits).
  const liveFloorRequesters = useMemo(() => {
    if (!run) return undefined;
    const step = run.stepSeq + 1;
    const requesters = new Set<string>();
    for (const moment of moments) {
      if (moment.kind !== 'activity' || moment.status === 'completed' || moment.status === 'failed' || moment.status === 'cancelled') continue;
      if (momentStepSeq(moment) !== step) continue;
      if (moment.title !== 'request_floor' && moment.title !== 'request_cotw_floor') continue;
      if (moment.actorId) requesters.add(moment.actorId);
    }
    return requesters.size > 0 ? [...requesters] : undefined;
  }, [run, moments]);

  const motionWindow = useMemo(() => motionWindowState(streamEvents), [streamEvents]);
  const motionWindowModule = useMemo<MotionWindowModuleState | undefined>(() => {
    if (motionWindow === undefined) return undefined;
    const phase = run?.phase;
    if (phase === 'motion_window') return 'live';
    if (phase === 'motion_validation' || phase === 'motion_ballot') return 'closed';
    return 'historical';
  }, [motionWindow, run?.phase]);

  // §17.1: document id → presenting sponsor delegate ids from the committed
  // `session.draft_resolution_presentation_opened` payloads.
  const sponsorsByDocument = useMemo(() => presentationSponsorsIndex(streamEvents), [streamEvents]);

  const flat = useMemo(() => flattenProceedings(stepsVm, density), [stepsVm, density]);
  const focusable = flat.filter(
    (row) => row.kind === 'bundle' || row.kind === 'tool' || row.kind === 'reasoning' || row.kind === 'ambient' || (row.kind === 'public-card' && (row.card.activityId || PUBLIC_DETAIL_TYPES.has(row.card.event.type))),
  );
  const keyIndex = useMemo(() => new Map(flat.map((row, index) => [row.key, index])), [flat]);
  const focusDomIndices = useMemo(() => focusable.map((row) => keyIndex.get(row.key) ?? 0), [focusable, keyIndex]);

  useEffect(() => {
    if (focusDomIndices.length === 0) return;
    if (!focusDomIndices.includes(focusedIndex)) setFocusedIndex(focusDomIndices[0]!);
  }, [focusDomIndices, focusedIndex]);

  useEffect(() => {
    const prev = prevLengthRef.current;
    prevLengthRef.current = stepsVm.length;
    if (stepsVm.length <= prev) return;
    if (followLatest) {
      setFlashNew(true);
      const timer = window.setTimeout(() => setFlashNew(false), 200);
      return () => window.clearTimeout(timer);
    }
    setUnseenCount((count) => count + (stepsVm.length - prev));
  }, [followLatest, stepsVm.length]);

  useEffect(() => {
    if (!followLatest || !live) return;
    const el = regionRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    const timer = window.setTimeout(() => { programmaticScrollRef.current = false; }, 300);
    el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    return () => window.clearTimeout(timer);
  }, [followLatest, flat.length, live]);

  useEffect(() => {
    if (!jumpRequest) return;
    const region = regionRef.current;
    if (!region) return;
    const target = region.querySelector<HTMLElement>(`[data-row-key="step-${jumpRequest.step}"]`);
    if (!target) return;
    target.scrollIntoView({ block: 'start' });
    target.classList.add('is-flash');
    window.setTimeout(() => target.classList.remove('is-flash'), 900);
    // stepsVm: a rewind to an unloaded step first loads earlier pages; the
    // flash fires when the target section finally renders.
  }, [jumpRequest, stepsVm]);

  const handleRegionScroll = (event: React.UIEvent<HTMLDivElement>) => {
    // Only user-originated scrolls (wheel, touch, keyboard) may turn follow
    // off. Programmatic scrolls — the live-edge auto-scroll, Playwright's
    // actionability scrolling, focus-driven scrolling — carry isTrusted=false
    // and must never silently disable follow; otherwise a synthetic scroll
    // can flip follow off, and the next "follow" click re-enables it (the
    // corrective revision's float never appears). The ref guard below covers
    // the same ground for browsers that fire trusted events from scrollTo.
    if (!event.isTrusted) return;
    const el = regionRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (programmaticScrollRef.current) {
      if (atBottom) programmaticScrollRef.current = false;
      return;
    }
    if (!atBottom && followLatest && live) {
      onFollowLatest(false);
      setUnseenCount(0);
    }
  };

  const jumpToLatest = () => {
    onFollowLatest(true);
    setUnseenCount(0);
  };

  const jumpToRowKey = (rowKey: string) => {
    const region = regionRef.current;
    if (!region) return;
    const target = region.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(rowKey)}"]`);
    if (!target) return;
    target.scrollIntoView({ block: 'center' });
    target.classList.add('is-flash');
    window.setTimeout(() => target.classList.remove('is-flash'), 900);
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (focusDomIndices.length === 0) return;
    const current = focusDomIndices.includes(focusedIndex) ? focusedIndex : focusDomIndices[0]!;
    let next: number | undefined;
    switch (event.key) {
      case 'ArrowDown':
        next = focusDomIndices.find((i) => i > current) ?? current;
        break;
      case 'ArrowUp':
        next = [...focusDomIndices].reverse().find((i) => i < current) ?? focusDomIndices[0]!;
        break;
      case 'Home':
        next = focusDomIndices[0]!;
        break;
      case 'End':
        next = focusDomIndices[focusDomIndices.length - 1]!;
        break;
      case 'Enter': {
        const target = focusable[focusDomIndices.indexOf(current)];
        if (target) selectRow(target);
        event.preventDefault();
        return;
      }
      default:
        return;
    }
    event.preventDefault();
    if (next === undefined) return;
    setFocusedIndex(next);
    rowRefs.current[next]?.focus();
  };

  const selectRow = (row: (typeof focusable)[number]) => {
    if (row.kind === 'public-card') {
      if (row.card.activityId) onSelectActivity(row.card.activityId);
      else onSelectPublicEvent(row.card.event.id);
      return;
    }
    if (row.kind === 'bundle') onSelectActivity(row.bundle.activityId);
    if (row.kind === 'tool') onSelectActivity(row.row.activityId, row.row.toolCallId);
    if (row.kind === 'ambient') onSelectActivity(row.row.activityId);
  };

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.key === '/' && !isTextTarget(event.target)) {
        event.preventDefault();
        searchRef.current?.focusInput();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && !isTextTarget(event.target)) {
        event.preventDefault();
        searchRef.current?.focusInput();
      }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, []);

  const slotProps = (key: string) => {
    const index = keyIndex.get(key) ?? 0;
    return {
      tabIndex: focusedIndex === index ? 0 : -1,
      onFocus: () => setFocusedIndex(index),
      ref: (el: HTMLElement | null) => { rowRefs.current[index] = el; },
    };
  };

  const renderPublicItem = (item: ProceedingsPublicItemVm): ReactNode => {
    if (item.kind === 'procedure_row') {
      // §17.4: the presentation close row carries the committed closing
      // summary (answered/unanswered + return note) derived from the loaded
      // moments' bounded event view.
      const closing = item.event.type === 'session.draft_resolution_presentation_closed'
        ? presentationClosingSummary(streamEvents, item.event)
        : undefined;
      return (
        <div key={item.id} data-row-key={`evt-${item.event.id}`} className="stream-slot stream-slot--event" tabIndex={-1}>
          <PublicProcedureRow event={item.event} delegates={delegates} label={item.label} recognition={item.recognition} closing={closing} />
        </div>
      );
    }
    const kindClass = MOMENT_KIND_CLASS[item.moment.kind] ?? '';
    const icon = MOMENT_ICONS[item.moment.kind];
    const selectable = (card: MomentPublicCard) => card.activityId !== undefined || PUBLIC_DETAIL_TYPES.has(card.event.type);

    /** One public card slot: type-specific card body + selectable wrapper. */
    const renderCardSlot = (card: MomentPublicCard): ReactNode => {
      const event = card.event;
      let body: ReactNode;
      if (event.type === 'speech.delivered' || event.type === 'cotw.speech_committed') {
        body = (
          <SpeechRecordCard
            event={event}
            delegates={delegates}
            run={run}
            live={live}
            selected={selectedEventId === event.id}
            cotw={item.kind === 'speech_card' && item.cotw === true}
            onSelect={() => onSelectCard(card)}
            onSelectDelegate={onSelectDelegate}
          />
        );
      } else if (event.type === 'motion.submitted' || event.type === 'chair.motion_rejected') {
        body = (
          <MotionRecordCard event={event} delegates={delegates} run={run} selected={selectedEventId === event.id} onSelect={() => onSelectCard(card)} onSelectMotion={onSelectMotion} onSelectDelegate={onSelectDelegate} />
        );
      } else if (event.type === 'point.raised' || event.type === 'point.answered') {
        body = (
          <PointOfOrderRecord event={event} delegates={delegates} selected={selectedEventId === event.id} onSelect={() => onSelectCard(card)} onSelectDelegate={onSelectDelegate} />
        );
      } else if (event.type === 'document.presentation_committed' || event.type === 'document.presentation_absent') {
        const documentId = typeof event.payload?.documentId === 'string' ? event.payload.documentId : undefined;
        body = (
          <DocumentPresentationCard
            event={event}
            delegates={delegates}
            sponsorIds={documentId !== undefined ? sponsorsByDocument.get(documentId) ?? [] : []}
            onSelect={() => onSelectCard(card)}
          />
        );
      } else if (event.type === 'document.question_selected' || event.type === 'document.question_answered' || event.type === 'document.question_unanswered' || event.type === 'document.no_questions') {
        body = <QuestionExchangeCard event={event} delegates={delegates} onSelect={() => onSelectCard(card)} />;
      } else {
        body = <PublicProcedureRow event={event} delegates={delegates} label={card.label} />;
      }
      if (selectable(card)) {
        const props = slotProps(`evt-${event.id}`);
        return (
          <div
            key={card.id}
            data-row-key={`evt-${event.id}`}
            className={`stream-slot stream-slot--event${selectedEventId === event.id ? ' is-selected' : ''}`}
            tabIndex={props.tabIndex}
            ref={props.ref}
            onFocus={props.onFocus}
            onClick={(clickEvent) => { clickEvent.stopPropagation(); onSelectCard(card); }}
            onKeyDown={(keyEvent) => {
              if (keyEvent.key === 'Enter') {
                keyEvent.preventDefault();
                keyEvent.stopPropagation();
                onSelectCard(card);
              }
            }}
          >
            {body}
            {selectedEventId === event.id ? <span className="stream-slot__inspecting">Inspecting</span> : null}
          </div>
        );
      }
      return <div key={card.id} className="stream-slot stream-slot--event" tabIndex={-1}>{body}</div>;
    };

    /** §17.3: question-exchange moments render as LINKED objects — one card
     * per selected question with its answer/unanswered close — instead of
     * one row per event. Lone events keep the single-row card. */
    const renderExchangeGroups = (cards: MomentPublicCard[]): ReactNode[] => {
      const cardByEventId = new Map(cards.map((card) => [card.event.id, card]));
      return groupQuestionExchanges(cards.map((card) => card.event)).map((group) => {
        if (group.kind === 'linked') {
          const pair: QuestionExchangePair = { selection: group.selection, resolution: group.resolution, outcome: group.outcome };
          return (
            <div key={`exchange-${group.questionId}`} data-row-key={`evt-${group.selection.id}`} className="stream-slot stream-slot--event" tabIndex={-1}>
              <QuestionExchangeCard pair={pair} delegates={delegates} onSelect={() => onSelectPublicEvent(group.selection.id)} />
            </div>
          );
        }
        const card = cardByEventId.get(group.event.id);
        return (
          <div key={card?.id ?? `evt-${group.event.id}`} data-row-key={`evt-${group.event.id}`} className="stream-slot stream-slot--event" tabIndex={-1}>
            <QuestionExchangeCard event={group.event} delegates={delegates} onSelect={card ? () => onSelectCard(card) : undefined} />
          </div>
        );
      });
    };

    return (
      <section key={item.id} className={`moment-card ${kindClass}`.trim()} aria-label={item.moment.headline}>
        {item.moment.publicCards.length > 0 ? (
          <header className="moment-card__head">
            <span className="moment-card__icon" aria-hidden="true">{icon}</span>
            <span className="moment-card__title">{item.moment.headline}</span>
            <span className="moment-card__chip">Public record</span>
            <span className="moment-card__time mono">{formatClock(item.moment.time)}</span>
          </header>
        ) : null}
        <div className="moment-card__body">
          {item.kind === 'question_exchange'
            ? renderExchangeGroups(item.moment.publicCards)
            : item.moment.publicCards.map(renderCardSlot)}
        </div>
      </section>
    );
  };

  const onSelectCard = (card: MomentPublicCard) => {
    if (card.activityId) onSelectActivity(card.activityId);
    else onSelectPublicEvent(card.event.id);
  };

  const renderPrivateItem = (item: ProceedingsPrivateItemVm): ReactNode => {
    if (item.kind === 'activity_row') {
      const bundle = item.bundle;
      const props = slotProps(bundle.id);
      return (
        <div
          key={bundle.id}
          data-row-key={bundle.id}
          className={`stream-slot stream-slot--bundle${selectedActivityId === bundle.activityId ? ' is-selected' : ''}`}
          tabIndex={props.tabIndex}
          ref={props.ref}
          onPointerEnter={() => onPreviewActivity?.(bundle.activityId)}
          onFocus={() => {
            props.onFocus();
            onPreviewActivity?.(bundle.activityId);
          }}

          onClick={(clickEvent) => { clickEvent.stopPropagation(); onSelectActivity(bundle.activityId); }}
          onKeyDown={(keyEvent) => {
            if (keyEvent.key === 'Enter') {
              keyEvent.preventDefault();
              keyEvent.stopPropagation();
              onSelectActivity(bundle.activityId);
            }
          }}
        >
          <OperationBundleRow
            bundle={bundle}
            run={run}
            selected={selectedActivityId === bundle.activityId}
            onSelectDelegate={onSelectDelegate}
          />
          {selectedActivityId === bundle.activityId ? <span className="stream-slot__inspecting">Inspecting</span> : null}
          {density === 'full-detail'
            ? bundleTraceRows(bundle).map((traceRow) => {
                const row = traceRow.row;
                const traceProps = slotProps(row.id);
                return (
                  <div
                    key={row.id}
                    data-row-key={row.id}
                    className={`stream-slot stream-slot--trace stream-slot--${traceRow.kind}`}
                    tabIndex={traceProps.tabIndex}
                    ref={traceProps.ref}
                    onFocus={traceProps.onFocus}
                    onKeyDown={(event) => {
                      if (event.target === event.currentTarget && event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                        if (traceRow.kind === 'tool') onSelectActivity(traceRow.row.activityId, traceRow.row.toolCallId);
                        else onSelectActivity(traceRow.row.activityId, undefined, traceRow.row.id);
                      }
                    }}
                  >
                    {traceRow.kind === 'tool' ? (
                      <ToolSummaryRow
                        row={traceRow.row}
                        onOpenTrace={() => onSelectActivity(traceRow.row.activityId, traceRow.row.toolCallId)}
                      />
                    ) : (
                      <ReasoningTraceRow
                        row={traceRow.row}
                        onOpenTrace={() => onSelectActivity(traceRow.row.activityId, undefined, traceRow.row.id)}
                      />
                    )}
                  </div>
                );
              })
            : null}
        </div>
      );
    }
    if (item.kind === 'floor_requests') {
      return <FloorRequestCluster key={item.id} requesters={item.requesters} delegates={delegates} />;
    }
    if (item.kind === 'listener_batch') {
      return <ListenerBatchCluster key={item.id} listeners={item.listeners} failed={item.failed} delegates={delegates} />;
    }
    if (item.kind === 'notice') {
      // §remediation S2: ambient control/status notice — visually
      // subordinate (info tone), never a public record.
      return (
        <article key={item.id} className="stream-system stream-system--info" data-row-key={item.id}>
          <EventTime value={item.time} />
          <span className="stream-system__icon" aria-hidden="true"><Landmark size={13} /></span>
          <div className="stream-system__body">
            <span className="stream-system__label">SYSTEM</span>
            <span className="stream-system__title">{item.label}</span>
          </div>
        </article>
      );
    }
    if (item.kind === 'concurrent_cluster') {
      const speakerCountry = item.speakerId ? delegates.find((delegate) => delegate.id === item.speakerId)?.country : undefined;
      return (
        <div key={item.id} className="stream-concurrent">
          <span className="stream-concurrent__heading">
            While {speakerCountry ?? 'the floor'} was speaking
          </span>
          {item.rows.map((row) => {
            const props = slotProps(row.id);
            return (
              <div
                key={row.id}
                data-row-key={row.id}
                className="stream-slot stream-slot--ambient"
                tabIndex={props.tabIndex}
                ref={props.ref}
                onFocus={props.onFocus}
                onClick={(clickEvent) => { clickEvent.stopPropagation(); onSelectActivity(row.activityId); }}
                onKeyDown={(keyEvent) => {
                  if (keyEvent.key === 'Enter') {
                    keyEvent.preventDefault();
                    keyEvent.stopPropagation();
                    onSelectActivity(row.activityId);
                  }
                }}
              >
                <ConcurrentActivityRow row={row} selected={selectedActivityId === row.activityId} onSelect={() => onSelectActivity(row.activityId)} onSelectDelegate={onSelectDelegate} />
              </div>
            );
          })}
        </div>
      );
    }
    return null;
  };

  const renderStep = (stepVm: ProceedingsStepVm): ReactNode => {
    const { step } = stepVm;
    const stepIndex = keyIndex.get(`step-${step}`) ?? 0;
    const renderTimelineItem = (timelineItem: ProceedingsStepVm['timelineItems'][number]): ReactNode => {
      if (timelineItem.kind === 'public') return renderPublicItem(timelineItem.item);
      if (timelineItem.kind === 'private') return density === 'story' ? null : renderPrivateItem(timelineItem.item);
      if (timelineItem.kind === 'outcome') return <ResultBlock key={timelineItem.id} result={timelineItem.result} />;
      return <TechnicalNotice key={timelineItem.id} notice={timelineItem.notice} />;
    };
    return (
      <section key={step} className="stream-step-section" data-step={step}>
        <div data-row-key={`step-${step}`}>
          <div
            className="stream-step"
            role="separator"
            data-phase={phaseTone(stepVm.stepContext)}
            aria-label={`${stepVm.stepContext}: ${stepVm.stepLabel}`}
            tabIndex={-1}
            ref={(el) => { rowRefs.current[stepIndex] = el; }}
          >
            <span className="stream-step__marker">{phaseIcon(stepVm.stepContext, stepVm.stepLabel)}</span>
            <span className="stream-step__copy">
              <span className="stream-step__context">{stepVm.stepContext}</span>
              <span className="stream-step__label">{stepVm.stepLabel}</span>
            </span>
            <span className="stream-step__rule" aria-hidden="true" />
            {stepVm.committedAt ? <time className="stream-step__committed mono" dateTime={stepVm.committedAt} title={`Committed ${formatClock(stepVm.committedAt)}`}>{formatClock(stepVm.committedAt)}</time> : null}
            {stepVm.stepId ? (
              <Tip label="Inspect phase record">
                <button
                  type="button"
                  className="stream-step__inspect"
                  aria-label={`Inspect ${stepVm.stepLabel}`}
                  onClick={() => onSelectStep(stepVm.stepId!, step)}
                >
                  <PanelRightOpen size={14} />
                </button>
              </Tip>
            ) : null}
          </div>
        </div>
        <div className="stream-timeline">
          {stepVm.timelineItems.map(renderTimelineItem)}
          {density !== 'story' && liveFloorRequesters && step === (run?.stepSeq ?? 0) + 1 && !stepVm.privateItems.some((item) => item.kind === 'floor_requests') ? (
            <FloorRequestCluster requesters={liveFloorRequesters} delegates={delegates} />
          ) : null}
          {flashNew && step === stepsVm.at(-1)?.step ? <span className="stream-slot__flash" aria-hidden="true" /> : null}
        </div>
      </section>
    );
  };

  return (
    <section className="committee-stream" aria-label="Committee stream">
      <header className="committee-stream__header">
        <div className="committee-stream__heading">
          <h2>Committee stream</h2>
          <span className="committee-stream__count">
            {rowTotal} {rowTotal === 1 ? 'entry' : 'entries'}
          </span>
        </div>
        <div className="committee-stream__tools">
          {onOpenWorkspaceControls ? (
            <Tip label="Open workspace controls">
              <button type="button" className="btn btn--ghost btn--icon committee-stream__compact-action" aria-label="Open workspace controls" onClick={onOpenWorkspaceControls}>
                <PanelLeft size={15} />
              </button>
            </Tip>
          ) : null}
          {onOpenSessions ? (
            <Tip label="Inspect previous sessions">
              <button type="button" className={`btn btn--ghost btn--icon committee-stream__compact-action${sessionsActive ? ' is-active' : ''}`} aria-label="Inspect previous sessions" aria-pressed={sessionsActive} onClick={onOpenSessions}>
                <History size={15} />
              </button>
            </Tip>
          ) : null}
          <StreamSearchJump
            ref={searchRef}
            flat={flat}
            onJump={jumpToRowKey}
            onJumpLatest={jumpToLatest}
            onJumpSelected={() => {
              if (selectedActivityId !== undefined) jumpToRowKey(`amb-${selectedActivityId}`);
            }}
            hasSelection={selectedActivityId !== undefined || selectedEventId !== undefined}
          />
          <Tip label="Follow latest — the stream scrolls to newly inserted events. Stream following never changes run execution.">
            <button
              type="button"
              className="btn btn--ghost btn--icon committee-stream__follow"
              aria-pressed={followLatest}
              aria-label={followLatest ? 'Stop following latest entries' : 'Follow latest entries'}
              onClick={() => onFollowLatest(!followLatest)}
            >
              <ArrowDownToLine size={14} />
            </button>
          </Tip>
        </div>
      </header>

      {historicalBanner ? (
        <div className="stream-historical" role="note">
          <span className="stream-historical__text">{historicalBanner.text}</span>
          <button type="button" className="btn btn--ghost btn--sm" onClick={historicalBanner.onReturn}>{historicalBanner.actionLabel}</button>
        </div>
      ) : null}

      <div
        className="committee-stream__scroll"
        role="feed"
        aria-busy={stepsVm.length === 0 && moments.length > 0}
        ref={regionRef}
        onScroll={handleRegionScroll}
        onKeyDown={handleListKeyDown}
      >
        {motionWindow && motionWindowModule && density !== 'story' ? (
          <MotionWindowModule state={motionWindow} moduleState={motionWindowModule} />
        ) : null}
        {session?.kind === 'draft_resolution_presentation' && density !== 'story' ? (
          <QuestionQueueModule run={run} session={session} delegates={delegates} />
        ) : null}
        {stepsVm.length === 0 ? (
          <div className="committee-stream__empty">
            <SkeletonRowsStub />
            <div className="committee-stream__empty-text">
              <p>No committee events have been committed yet.</p>
              <p className="committee-stream__empty-sub">Start the first step from Play-by-Play Control.</p>
            </div>
          </div>
        ) : (
          stepsVm.map((stepVm) => renderStep(stepVm))
        )}
      </div>
      {live && !followLatest ? (
        <div className="committee-stream__float">
          <Tip label={unseenCount > 0 ? `${unseenCount} new entries` : 'Jump to the latest entry'}>
            <button type="button" className="btn btn--sm committee-stream__jump" onClick={jumpToLatest}>
              <ArrowDownToLine size={14} />Jump to latest{unseenCount > 0 ? ` (${unseenCount})` : ''}
            </button>
          </Tip>
        </div>
      ) : null}
    </section>
  );
}

function isTextTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.matches('input, textarea, select, [contenteditable="true"]');
}

function SkeletonRowsStub() {
  return (
    <div className="skeleton" aria-label="Loading">
      {[0, 1, 2, 3, 4, 5].map((index) => <span key={index} className="skeleton__row skeleton__row--narrow" />)}
    </div>
  );
}
