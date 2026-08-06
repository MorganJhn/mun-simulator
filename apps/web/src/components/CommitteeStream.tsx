import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import {
  ArrowDownToLine,
  ChevronDown,
  FileText,
  ChevronRight,
  Copy,
  Gavel,
  Landmark,
  MessageSquareQuote,
  Mic,
  ScrollText,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import type { Delegate, Invocation, MotionInput, MotionView, Run, TraceEvent } from '../types.js';
import { compactId, copyText, formatClock, motionLabel, request } from '../lib.js';
import { eventLabel } from '../present.js';
import type {
  CommitteeMoment,
  MomentAmbientRow,
  MomentOperationBundle,
  MomentPublicCard,
  MomentStepVm,
  MomentToolRow,
  StreamDisplayMode,
} from '../committeeMoments.model.js';
import { Menu, Tip } from './primitives.js';
import { StreamSearchJump } from './StreamSearchJump.js';
import { DocumentPresentationCard } from './DocumentPresentationCard.js';
import { QuestionExchangeCard } from './QuestionExchangeCard.js';
import '../styles/workspace.css';

export type CommitteeStreamProps = {
  run?: Run | undefined;
  stepsVm: MomentStepVm[];
  events: TraceEvent[];
  invocations: Invocation[];
  delegates: Delegate[];
  live: boolean;
  followLatest: boolean;
  density: StreamDisplayMode;
  onDensityChange: (mode: StreamDisplayMode) => void;
  expandedSteps: Set<number>;
  onToggleStep: (step: number) => void;
  selectedActivityId: string | undefined;
  selectedEventId: string | undefined;
  historicalBanner: { text: string; actionLabel: string; onReturn: () => void } | undefined;
  onFollowLatest: (value: boolean) => void;
  onSelectActivity: (activityId: string, focusToolCallId?: string) => void;
  onSelectPublicEvent: (eventId: string) => void;
  onSelectDelegate: (delegateId: string) => void;
  onSelectStep: (stepId: string, step: number) => void;
  onOpenControls: () => void;
  jumpRequest: { step: number; nonce: number } | undefined;
};

/** Public floor events that open a public-event detail panel. */
const PUBLIC_DETAIL_TYPES = new Set(['speech.delivered', 'motion.submitted', 'point.raised', 'point.answered', 'vote.cast']);

/** Flat row descriptors over the moment steps; only selectable rows get focus. */
export type MomentFlatRow =
  | { key: string; step: number; kind: 'step-header' }
  | { key: string; step: number; kind: 'moment' }
  | { key: string; step: number; kind: 'card'; card: MomentPublicCard }
  | { key: string; step: number; kind: 'bundle'; bundle: MomentOperationBundle }
  | { key: string; step: number; kind: 'tool'; row: MomentToolRow }
  | { key: string; step: number; kind: 'ambient'; row: MomentAmbientRow }
  | { key: string; step: number; kind: 'result' };

/** Flatten moment steps into searchable, focusable rows. */
export function flattenMoments(stepsVm: MomentStepVm[], density: StreamDisplayMode): MomentFlatRow[] {
  const flat: MomentFlatRow[] = [];
  for (const stepVm of stepsVm) {
    const { step } = stepVm;
    flat.push({ key: `step-${step}`, step, kind: 'step-header' });
    for (const moment of stepVm.moments) {
      flat.push({ key: `moment-${step}-${moment.kind}-${moment.id}`, step, kind: 'moment' });
      for (const card of moment.publicCards) {
        flat.push({ key: `evt-${card.event.id}`, step, kind: 'card', card });
      }
      if (density !== 'story') {
        for (const bundle of moment.operationBundles) {
          flat.push({ key: bundle.id, step, kind: 'bundle', bundle });
          if (density === 'full-detail') {
            for (const toolGroup of bundle.toolGroups) {
              for (const row of toolGroup.rows) flat.push({ key: row.id, step, kind: 'tool', row });
            }
          }
        }
        for (const row of moment.concurrent ?? []) {
          flat.push({ key: row.id, step, kind: 'ambient', row });
        }
      }
      if (moment.result) flat.push({ key: `result-${step}-${moment.result.id}`, step, kind: 'result' });
    }
  }
  return flat;
}

/** Country avatar: 24px circle with the ISO-2 code (no flag assets exist). */
export function FlagAvatar({ country, size = 24 }: { country: string; size?: number }) {
  return (
    <span className="flag-avatar" aria-hidden="true" style={{ width: size, height: size, fontSize: size >= 28 ? 11 : 9 }}>
      {countryCodeLetters(country)}
    </span>
  );
}

function countryCodeLetters(country: string): string {
  const mapping: Record<string, string> = {
    China: 'CN', France: 'FR', India: 'IN', Russia: 'RU', 'United States': 'US',
  };
  const code = mapping[country];
  if (code) return code;
  return country.replace(/[^a-zA-Z]/g, '').slice(0, 2).toUpperCase() || '—';
}

/** Nested delegate identity: stops propagation so the row still opens the activity. */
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

/** 1 s elapsed ticker that re-renders only itself. */
function ElapsedTicker({ startedAt }: { startedAt: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const start = Date.parse(startedAt);
  const seconds = Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 1000)) : 0;
  const label = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return <span className="stream-elapsed mono" aria-label={`${label} elapsed`}>{label}</span>;
}

export function EventTime({ value }: { value: string }) {
  return <div className="stream-row__time mono">{formatClock(value)}</div>;
}

function durationText(bundle: MomentOperationBundle): string | undefined {
  const start = bundle.timing.startedAt ? Date.parse(bundle.timing.startedAt) : Number.NaN;
  const end = bundle.timing.completedAt ? Date.parse(bundle.timing.completedAt) : Number.NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  const seconds = Math.floor((end - start) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Level A — public floor cards (instructions-v5.md §7.1)
// ---------------------------------------------------------------------------

/** Speech record card: the strongest stream element. */
function SpeechRecordCard({ event, delegates, run, live, selected, onSelect, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  run: Run | undefined;
  live: boolean;
  selected: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  const isLive = live && run?.phase === 'speech';
  return (
    <article
      className={`stream-speech${selected ? ' is-selected' : ''}${isLive ? ' stream-speech--live' : ''}`}
      onClick={onSelect}
    >
      <EventTime value={event.createdAt} />
      <div className="stream-speech__body">
        <div className="stream-speech__head">
          <DelegateIdentityLink delegateId={event.actorId ?? ''} country={country} onSelect={onSelectDelegate} />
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

/** Type-specific card fields for the motion payload (§ Phase-2). */
function motionFields(payload: MotionInput): string[] {
  switch (payload.motionType) {
    case 'moderated_caucus': return [`${payload.totalDurationSeconds} s total`, `${payload.speakerTimeSeconds} s speaker`];
    case 'unmoderated_caucus': return [`${payload.totalDurationSeconds} s`];
    case 'consultation_of_whole': return [`${payload.totalDurationSeconds} s total`, `${payload.turnDurationSeconds} s turns`];
    case 'present_draft_resolution': return [compactId(payload.draftResolutionId)];
  }
}

/** Motion record: green semantic label + type-specific fields + ruling.
 * The card enriches the public event with the generic motion view from the
 * v2 motions API (§ Phase-2). */
function MotionRecordCard({ event, delegates, run, selected, onSelect, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  run?: Run | undefined;
  selected: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  const motionId = typeof event.payload?.motionId === 'string' ? event.payload.motionId : null;
  const [motion, setMotion] = useState<MotionView | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!run || !motionId) { setLoaded(true); return; }
    request<MotionView>(`/api/v2/runs/${run.id}/motions/${motionId}`)
      .then((view) => { if (alive) { setMotion(view); setLoaded(true); } })
      .catch(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [run?.id, motionId]);
  return (
    <article className={`stream-motion${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <EventTime value={event.createdAt} />
      <span className="stream-motion__icon" aria-hidden="true"><ScrollText size={13} /></span>
      <div className="stream-motion__body">
        <span className="stream-motion__label">MOTION</span>
        <DelegateIdentityLink delegateId={event.actorId ?? ''} country={country} onSelect={onSelectDelegate} />
        <span className="stream-motion__text">{event.content}</span>
        {loaded && motion ? (
          <span className="stream-motion__meta" data-testid="motion-fields">
            <span>{motionLabel(motion.payload)} · {motionFields(motion.payload).join(' · ')}</span>
            {motion.validity === 'invalid' ? <span className="stream-motion__ruling">Ruling: {motion.rulingSummary ?? motion.rulingCode}</span> : null}
          </span>
        ) : null}
        <button type="button" className="btn btn--ghost btn--sm stream-motion__action" onClick={(e) => { e.stopPropagation(); onSelect(); }}>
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

/** Chair procedure / ballot / vote record: official record tone. */
function PublicProcedureRow({ event, delegates, label }: { event: TraceEvent; delegates: Delegate[]; label: string }) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  return (
    <article className="stream-public">
      <EventTime value={event.createdAt} />
      <span className="stream-public__icon" aria-hidden="true"><Gavel size={13} /></span>
      <div className="stream-public__body">
        <span className="stream-public__label">PUBLIC RECORD</span>
        <span className="stream-public__title">{label}</span>
        <span className="stream-public__text">
          {delegate ? `${delegate.country} — ` : ''}{event.content}
        </span>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Level B/C/D — bundles, concurrent clusters, results, technical notices
// ---------------------------------------------------------------------------

/** Private operation bundle with explicit executed/committed metadata (§9.1, §13). */
function OperationBundleRow({ bundle, run, selected, showTools, onSelect, onSelectDelegate }: {
  bundle: MomentOperationBundle;
  run: Run | undefined;
  selected: boolean;
  showTools: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const running = bundle.status === 'running';
  const terminal = run?.status === 'completed' || run?.status === 'failed';
  const started = bundle.timing.startedAt ? formatClock(bundle.timing.startedAt) : '';
  const committed = bundle.timing.committedAt ? formatClock(bundle.timing.committedAt) : undefined;
  const duration = durationText(bundle);

  let timingLabel: string | undefined;
  if (running) timingLabel = undefined;
  else if (committed) timingLabel = `Executed ${started}–${bundle.timing.completedAt ? formatClock(bundle.timing.completedAt) : started} · Result committed ${committed}`;
  else if (!terminal) timingLabel = 'Executed ' + started + ' · Awaiting commit';
  else timingLabel = `Executed ${started}`;

  return (
    <article className={`stream-bundle${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <EventTime value={bundle.timing.startedAt ?? ''} />
      <FlagAvatar country={bundle.country} size={18} />
      <div className="stream-bundle__body">
        <DelegateIdentityLink delegateId={bundle.delegateId} country={bundle.country} onSelect={onSelectDelegate} />
        <span className="stream-bundle__verb">
          <span className={`stream-bundle__text${running ? ' is-running' : ''}`}>{running ? bundle.presentLabel : bundle.pastLabel}</span>
          {running ? <span className="stream-bundle__dots" aria-hidden="true" /> : null}
        </span>
        {bundle.summaryFacts.length > 0 ? <span className="stream-bundle__facts">{bundle.summaryFacts.join(' · ')}</span> : null}
        <span className="stream-bundle__meta">
          <span className="stream-bundle__private">Private operation</span>
          {timingLabel ? <span className="stream-bundle__timing mono">{timingLabel}</span> : null}
        </span>
        {showTools && bundle.toolCallCount > 0 ? (
          <span className="stream-bundle__toolcount mono">{bundle.toolCallCount} tool {bundle.toolCallCount === 1 ? 'call' : 'calls'}</span>
        ) : null}
      </div>
      {running ? <ElapsedTicker startedAt={bundle.timing.startedAt ?? ''} /> : <span className={`stream-bundle__status stream-bundle__status--${bundle.status}`}>{bundle.status}</span>}
      <button type="button" className="btn btn--ghost btn--sm stream-bundle__expand" onClick={(e) => { e.stopPropagation(); onSelect(); }}>
        Inspect
      </button>
    </article>
  );
}

/** Lightweight concurrent activity row (Level C, §8). */
function ConcurrentActivityRow({ row, selected, onSelect, onSelectDelegate }: {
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
      <button type="button" className="btn btn--ghost btn--sm stream-concurrent__inspect" onClick={(e) => { e.stopPropagation(); onSelect(); }}>
        Inspect
      </button>
    </article>
  );
}

/** Outcome/result block (§11.1 part 5). */
function ResultBlock({ result }: { result: NonNullable<CommitteeMoment['result']> }) {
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
function TechnicalNotice({ notice }: { notice: NonNullable<CommitteeMoment['technical']> }) {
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

/** Tool summary row, nested beneath its parent bundle (full-detail only). */
function ToolSummaryRow({ row, onSelect }: {
  row: MomentToolRow;
  onSelect: () => void;
}) {
  return (
    <article className="stream-tool">
      <EventTime value={row.createdAt} />
      <span className="stream-tool__connector" aria-hidden="true" />
      <span className="stream-tool__icon" aria-hidden="true"><Wrench size={12} /></span>
      <div className="stream-tool__body">
        <code className="stream-tool__name">{row.toolName}</code>
        {row.summary ? <span className="stream-tool__summary">{row.summary}</span> : null}
      </div>
      <span className={`stream-tool__status stream-tool__status--${row.status}`}>{row.status}</span>
      <button type="button" className="btn btn--ghost btn--sm" onClick={onSelect}>
        Inspect
      </button>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Moment card
// ---------------------------------------------------------------------------

const MOMENT_ICONS: Record<string, ReactNode> = {
  speech: <Mic size={14} />,
  motion: <ScrollText size={14} />,
  point_of_order: <TriangleAlert size={14} />,
  ruling: <Gavel size={14} />,
  vote: <Gavel size={14} />,
  phase_transition: <Landmark size={14} />,
  delegate_preparation: <Wrench size={14} />,
  technical_exception: <TriangleAlert size={14} />,
  document_presentation: <FileText size={14} />,
  question_exchange: <MessageSquareQuote size={14} />,
};

function MomentCardContent({ moment, run, live, invocations, delegates, density, selectedActivityId, selectedEventId, onSelectCard, onSelectBundle, onSelectTool, onSelectAmbient, onSelectDelegate, onSelectPublicEvent, slotProps }: {
  moment: CommitteeMoment;
  run: Run | undefined;
  live: boolean;
  invocations: Invocation[];
  delegates: Delegate[];
  density: StreamDisplayMode;
  selectedActivityId: string | undefined;
  selectedEventId: string | undefined;
  onSelectCard: (card: MomentPublicCard) => void;
  onSelectBundle: (bundle: MomentOperationBundle) => void;
  onSelectTool: (row: MomentToolRow) => void;
  onSelectAmbient: (row: MomentAmbientRow) => void;
  onSelectDelegate: (id: string) => void;
  onSelectPublicEvent: (eventId: string) => void;
  slotProps: (key: string) => { tabIndex: number; onFocus: () => void; ref: (el: HTMLElement | null) => void };
}) {
  const parts: ReactNode[] = [];
  const selectable = (card: MomentPublicCard) => card.activityId !== undefined || PUBLIC_DETAIL_TYPES.has(card.event.type);
  for (const card of moment.publicCards) {
    const event = card.event;
    const label = card.label;
    let body: ReactNode;
    if (event.type === 'speech.delivered') {
      body = (
        <SpeechRecordCard
          event={event}
          delegates={delegates}
          run={run}
          live={live}
          selected={selectedEventId === event.id}
          onSelect={() => onSelectCard(card)}
          onSelectDelegate={onSelectDelegate}
        />
      );
    } else if (event.type === 'motion.submitted' || event.type === 'chair.motion_rejected') {
      // Rejected motions also carry a motionId payload; the card renders the
      // chair's ruling from the generic motion view (§ Phase-2).
      body = (
        <MotionRecordCard event={event} delegates={delegates} run={run} selected={selectedEventId === event.id} onSelect={() => onSelectCard(card)} onSelectDelegate={onSelectDelegate} />
      );
    } else if (event.type === 'point.raised' || event.type === 'point.answered') {
      body = (
        <PointOfOrderRecord event={event} delegates={delegates} selected={selectedEventId === event.id} onSelect={() => onSelectCard(card)} onSelectDelegate={onSelectDelegate} />
      );
    } else if (event.type === 'document.presentation_committed' || event.type === 'document.presentation_absent') {
      body = <DocumentPresentationCard event={event} onSelect={() => onSelectCard(card)} />;
    } else if (event.type === 'document.question_selected' || event.type === 'document.question_answered' || event.type === 'document.question_unanswered' || event.type === 'document.no_questions') {
      body = <QuestionExchangeCard event={event} onSelect={() => onSelectCard(card)} />;
    } else {
      body = <PublicProcedureRow event={event} delegates={delegates} label={label} />;
    }
    if (selectable(card)) {
      const props = slotProps(`evt-${event.id}`);
      parts.push(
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
        </div>,
      );
    } else {
      parts.push(<div key={card.id} className="stream-slot stream-slot--event" tabIndex={-1}>{body}</div>);
    }
  }
  if (moment.technical) {
    parts.push(<TechnicalNotice key="tech" notice={moment.technical} />);
  }
  if (density !== 'story') {
    for (const bundle of moment.operationBundles) {
      const props = slotProps(bundle.id);
      parts.push(
        <div
          key={bundle.id}
          data-row-key={bundle.id}
          className={`stream-slot stream-slot--bundle${selectedActivityId === bundle.activityId ? ' is-selected' : ''}`}
          tabIndex={props.tabIndex}
          ref={props.ref}
          onFocus={props.onFocus}
          onClick={(clickEvent) => { clickEvent.stopPropagation(); onSelectBundle(bundle); }}
          onKeyDown={(keyEvent) => {
            if (keyEvent.key === 'Enter') {
              keyEvent.preventDefault();
              keyEvent.stopPropagation();
              onSelectBundle(bundle);
            }
          }}
        >
          <OperationBundleRow
            bundle={bundle}
            run={run}
            selected={selectedActivityId === bundle.activityId}
            showTools={density === 'full-detail'}
            onSelect={() => onSelectBundle(bundle)}
            onSelectDelegate={onSelectDelegate}
          />
          {selectedActivityId === bundle.activityId ? <span className="stream-slot__inspecting">Inspecting</span> : null}
        </div>,
      );
      if (density === 'full-detail') {
        for (const row of bundle.toolGroups.flatMap((group) => group.rows)) {
          const toolProps = slotProps(row.id);
          parts.push(
            <div
              key={row.id}
              data-row-key={row.id}
              className="stream-slot stream-slot--tool"
              tabIndex={toolProps.tabIndex}
              ref={toolProps.ref}
              onFocus={toolProps.onFocus}
              onClick={(event) => { event.stopPropagation(); onSelectTool(row); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.stopPropagation();
                  onSelectTool(row);
                }
              }}
            >
              <ToolSummaryRow row={row} onSelect={() => onSelectTool(row)} />
            </div>,
          );
        }
      }
    }
    if (moment.concurrent && moment.concurrent.length > 0) {
      parts.push(
        <div key="concurrent" className="stream-concurrent">
          <span className="stream-concurrent__heading">While {moment.publicCards[0]?.event.type === 'speech.delivered' ? `${delegates.find((item) => item.id === moment.publicCards[0]?.event.actorId)?.country ?? 'the delegate'} was speaking` : 'the floor was active'}</span>
          {moment.concurrent.map((row) => {
            const props = slotProps(row.id);
            return (
              <div
                key={row.id}
                data-row-key={row.id}
                className="stream-slot stream-slot--ambient"
                tabIndex={props.tabIndex}
                ref={props.ref}
                onFocus={props.onFocus}
                onClick={(clickEvent) => { clickEvent.stopPropagation(); onSelectAmbient(row); }}
                onKeyDown={(keyEvent) => {
                  if (keyEvent.key === 'Enter') {
                    keyEvent.preventDefault();
                    keyEvent.stopPropagation();
                    onSelectAmbient(row);
                  }
                }}
              >
                <ConcurrentActivityRow row={row} selected={selectedActivityId === row.activityId} onSelect={() => onSelectAmbient(row)} onSelectDelegate={onSelectDelegate} />
              </div>
            );
          })}
        </div>,
      );
    }
  }
  if (moment.result) {
    parts.push(<ResultBlock key="result" result={moment.result} />);
  }
  return <>{parts}</>;
}

/** One committee moment card: header + Level A-D content (§6-11). */
function MomentCard({ moment, run, live, invocations, delegates, density, selectedActivityId, selectedEventId, onSelectActivity, onSelectPublicEvent, onSelectDelegate, slotProps }: {
  moment: CommitteeMoment;
  run: Run | undefined;
  live: boolean;
  invocations: Invocation[];
  delegates: Delegate[];
  density: StreamDisplayMode;
  selectedActivityId: string | undefined;
  selectedEventId: string | undefined;
  onSelectActivity: (activityId: string, focusToolCallId?: string) => void;
  onSelectPublicEvent: (eventId: string) => void;
  onSelectDelegate: (id: string) => void;
  slotProps: (key: string) => { tabIndex: number; onFocus: () => void; ref: (el: HTMLElement | null) => void };
}) {
  const isPublic = moment.publicCards.length > 0;
  const isPrivate = moment.operationBundles.length > 0;
  return (
    <section className={`moment-card moment-card--${moment.kind}`} aria-label={moment.headline}>
      <header className="moment-card__head">
        <span className="moment-card__icon" aria-hidden="true">{MOMENT_ICONS[moment.kind]}</span>
        <span className="moment-card__title">{moment.headline}</span>
        <span className={`moment-card__chip${isPrivate && !isPublic ? ' moment-card__chip--private' : ''}`}>
          {moment.technical ? 'System notice' : isPrivate && !isPublic ? 'Private operation' : 'Public record'}
        </span>
        <span className="moment-card__time mono">{formatClock(moment.time)}</span>
      </header>
      <div className="moment-card__body">
        <MomentCardContent
          moment={moment}
          run={run}
          live={live}
          invocations={invocations}
          delegates={delegates}
          density={density}
          selectedActivityId={selectedActivityId}
          selectedEventId={selectedEventId}
          onSelectCard={(card) => {
            if (card.activityId) onSelectActivity(card.activityId);
            else onSelectPublicEvent(card.event.id);
          }}
          onSelectBundle={(bundle) => onSelectActivity(bundle.activityId)}
          onSelectTool={(row) => onSelectActivity(row.activityId, row.toolCallId)}
          onSelectAmbient={(row) => onSelectActivity(row.activityId)}
          onSelectDelegate={onSelectDelegate}
          onSelectPublicEvent={onSelectPublicEvent}
          slotProps={slotProps}
        />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Center column
// ---------------------------------------------------------------------------

/** The center column: moment-based proceedings timeline (instructions-v5.md §6). */
export function CommitteeStream(props: CommitteeStreamProps) {
  const { run, stepsVm, events, invocations, delegates, live, followLatest, density, onDensityChange, expandedSteps, onToggleStep, selectedActivityId, selectedEventId, historicalBanner, onFollowLatest, onSelectActivity, onSelectPublicEvent, onSelectDelegate, onSelectStep, onOpenControls, jumpRequest } = props;

  const regionRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<{ focusInput: () => void }>(null);
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const prevLengthRef = useRef(stepsVm.length);
  const programmaticScrollRef = useRef(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [flashNew, setFlashNew] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);

  const momentTotal = useMemo(
    () => stepsVm.reduce((total, stepVm) => total + stepVm.moments.length, 0),
    [stepsVm],
  );

  const flat = useMemo(() => flattenMoments(stepsVm, density), [stepsVm, density]);
  const focusable = flat.filter((row) => row.kind === 'bundle' || row.kind === 'tool' || row.kind === 'ambient' || (row.kind === 'card' && (row.card.activityId || PUBLIC_DETAIL_TYPES.has(row.card.event.type))));
  const keyIndex = useMemo(() => new Map(flat.map((row, index) => [row.key, index])), [flat]);
  const focusDomIndices = useMemo(() => focusable.map((row) => keyIndex.get(row.key) ?? 0), [focusable, keyIndex]);

  // Keep the focus index pinned to a focusable row as content streams in.
  useEffect(() => {
    if (focusDomIndices.length === 0) return;
    if (!focusDomIndices.includes(focusedIndex)) setFocusedIndex(focusDomIndices[0]!);
  }, [focusDomIndices, focusedIndex]);

  // Count new steps while the user is scrolled away from the latest.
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

  // Follow the live edge.
  useEffect(() => {
    if (!followLatest || !live) return;
    const el = regionRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    const timer = window.setTimeout(() => { programmaticScrollRef.current = false; }, 300);
    el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    return () => window.clearTimeout(timer);
  }, [followLatest, flat.length, live]);

  // External step-jump request (Rewind to step / search).
  useEffect(() => {
    if (!jumpRequest) return;
    const region = regionRef.current;
    if (!region) return;
    const target = region.querySelector<HTMLElement>(`[data-row-key="step-${jumpRequest.step}"]`);
    if (!target) return;
    target.scrollIntoView({ block: 'start' });
    target.classList.add('is-flash');
    window.setTimeout(() => target.classList.remove('is-flash'), 900);
  }, [jumpRequest]);

  const handleRegionScroll = () => {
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

  /** Jump to a flat row by key; used by search. */
  const jumpToRowKey = (rowKey: string) => {
    const region = regionRef.current;
    if (!region) return;
    const target = region.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(rowKey)}"]`);
    if (!target) return;
    target.scrollIntoView({ block: 'center' });
    target.classList.add('is-flash');
    window.setTimeout(() => target.classList.remove('is-flash'), 900);
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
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
    if (row.kind === 'card') {
      if (row.card.activityId) onSelectActivity(row.card.activityId);
      else onSelectPublicEvent(row.card.event.id);
      return;
    }
    if (row.kind === 'bundle') onSelectActivity(row.bundle.activityId);
    if (row.kind === 'tool') onSelectActivity(row.row.activityId, row.row.toolCallId);
    if (row.kind === 'ambient') onSelectActivity(row.row.activityId);
  };

  // '/' or Ctrl/Cmd+F focuses stream search.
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

  const DENSITY_OPTIONS: Array<{ value: StreamDisplayMode; label: string; hint: string }> = [
    { value: 'story', label: 'Story', hint: 'Public floor events and outcomes only' },
    { value: 'story-plus-activity', label: 'Story + activity', hint: 'Public events plus summarized private operations and concurrent work' },
    { value: 'full-detail', label: 'Full detail', hint: 'Everything, including individual tool calls' },
  ];

  const renderStep = (stepVm: MomentStepVm): ReactNode => {
    const { step } = stepVm;
    const expanded = expandedSteps.has(step);
    const stepIndex = keyIndex.get(`step-${step}`) ?? 0;
    return (
      <section key={step} className="stream-step-section" data-step={step}>
        <div data-row-key={`step-${step}`}>
          <div
            className="stream-step"
            role="separator"
            tabIndex={-1}
            ref={(el) => { rowRefs.current[stepIndex] = el; }}
          >
            <button
              type="button"
              className="stream-step__toggle"
              aria-expanded={expanded}
              aria-label={expanded ? `Collapse step ${step}` : `Expand step ${step}`}
              onClick={() => onToggleStep(step)}
            >
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            <span className="stream-step__label">STEP {step} · {stepVm.stepLabel}</span>
            {stepVm.summary !== '' ? <span className="stream-step__summary">{stepVm.summary}</span> : null}
            {run ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm stream-step__inspect"
                aria-label={`Inspect step ${step}`}
                onClick={(event) => { event.stopPropagation(); onSelectStep(`${run.id}_step_${String(step).padStart(6, '0')}`, step); }}
              >
                Inspect
              </button>
            ) : null}
            <span className="stream-step__rule" aria-hidden="true" />
          </div>
        </div>
        {expanded
          ? stepVm.moments.map((moment) => {
              const momentKey = `moment-${step}-${moment.kind}-${moment.id}`;
              return (
                <div
                  key={momentKey}
                  data-row-key={momentKey}
                  className="stream-slot stream-slot--moment"
                  tabIndex={-1}
                >
                  <MomentCard
                    moment={moment}
                    run={run}
                    live={live}
                    invocations={invocations}
                    delegates={delegates}
                    density={density}
                    selectedActivityId={selectedActivityId}
                    selectedEventId={selectedEventId}
                    onSelectActivity={onSelectActivity}
                    onSelectPublicEvent={onSelectPublicEvent}
                    onSelectDelegate={onSelectDelegate}
                    slotProps={(key: string) => {
                      const index = keyIndex.get(key) ?? 0;
                      return {
                        tabIndex: focusedIndex === index ? 0 : -1,
                        onFocus: () => setFocusedIndex(index),
                        ref: (el: HTMLElement | null) => { rowRefs.current[index] = el; },
                      };
                    }}
                  />
                  {flashNew && moment === stepVm.moments[0] && step === stepsVm.at(-1)?.step ? <span className="stream-slot__flash" aria-hidden="true" /> : null}
                </div>
              );
            })
          : null}
      </section>
    );
  };

  return (
    <section className="committee-stream" aria-label="Committee stream">
      <header className="committee-stream__header">
        <div className="committee-stream__heading">
          <h2>Committee stream</h2>
          <span className="committee-stream__count">
            {momentTotal} {momentTotal === 1 ? 'moment' : 'moments'} · chronological
          </span>
        </div>
        <div className="committee-stream__tools">
          <div className="stream-density" role="group" aria-label="Stream density">
              {DENSITY_OPTIONS.map((option) => (
                <Tip key={option.value} label={option.hint}>
                  <button
                    type="button"
                    className={`btn btn--ghost btn--sm stream-density__btn${density === option.value ? ' is-active' : ''}`}
                    aria-pressed={density === option.value}
                    onClick={() => onDensityChange(option.value)}
                  >
                    {option.label}
                  </button>
                </Tip>
              ))}
          </div>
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
              className="btn btn--ghost btn--sm committee-stream__follow"
              aria-pressed={followLatest}
              onClick={() => onFollowLatest(!followLatest)}
            >
              <ArrowDownToLine size={14} />
              Follow latest: {followLatest ? 'on' : 'off'}
            </button>
          </Tip>
          <button
            type="button"
            className="btn btn--ghost btn--sm committee-stream__controls-btn"
            onClick={onOpenControls}
          >
            <ChevronDown size={14} />Play-by-play controls
          </button>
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
        aria-busy={stepsVm.length === 0 && events.length > 0}
        ref={regionRef}
        onScroll={handleRegionScroll}
        onKeyDown={handleListKeyDown}
      >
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
