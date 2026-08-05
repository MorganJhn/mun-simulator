import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import {
  ArrowDownToLine,
  ChevronDown,
  Copy,
  Gavel,
  Landmark,
  Mic,
  Pause,
  ScrollText,
  Sparkles,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import type { Delegate, Invocation, TraceEvent } from '../types.js';
import { copyText, formatTime } from '../lib.js';
import { eventLabel } from '../present.js';
import type { StreamRow } from '../committeeWorkspace.model.js';
import { activityForEvent, stepFromEventId } from '../committeeWorkspace.model.js';
import { Menu, SkeletonRows, Tip } from './primitives.js';
import '../styles/workspace.css';

export type CommitteeStreamProps = {
  rows: StreamRow[];
  events: TraceEvent[];
  invocations: Invocation[];
  delegates: Delegate[];
  live: boolean;
  omniscient: boolean;
  autoFollow: boolean;
  streamPaused: boolean;
  selectedActivityId: string | undefined;
  onAutoFollow: (value: boolean) => void;
  onStreamPaused: (value: boolean) => void;
  onSelectActivity: (activityId: string, focusToolCallId?: string) => void;
  onSelectDelegate: (delegateId: string) => void;
  onOpenControls: () => void;
};

/** Public floor events that represent delegate activities (§22.1). */
const PUBLIC_ACTIVITY_TYPES = new Set(['speech.delivered', 'motion.submitted', 'point.raised']);

/** Country avatar: 24px circle with the ISO-2 code (no flag assets exist; §A10). */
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

/** Nested delegate identity: stops propagation so the row still opens the activity (§7.2). */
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

/** 1 s elapsed ticker that re-renders only itself (§16.2). */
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

/** Speech card: blue left border when live/selected; transcript; live timer (§16.2). */
function SpeechEventCard({ event, delegates, selected, onSelect, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  selected: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  const live = event.payload?.live === true;
  return (
    <article
      className={`stream-speech${live || selected ? ' stream-speech--live' : ''}${selected ? ' is-selected' : ''}`}
      onClick={onSelect}
    >
      <div className="stream-row__time mono">{formatTime(event.createdAt)}</div>
      <div className="stream-speech__body">
        <div className="stream-speech__head">
          <DelegateIdentityLink delegateId={event.actorId ?? ''} country={country} onSelect={onSelectDelegate} />
          <span className="stream-speech__tag"><Mic size={12} />SPEAKING</span>
          {live ? <ElapsedTicker startedAt={event.createdAt} /> : null}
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

/** Chair procedure row: official record tone, subtle borders (§16.1). */
function ChairProcedureEventRow({ event, delegates, label }: { event: TraceEvent; delegates: Delegate[]; label: string }) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  return (
    <article className="stream-chair">
      <div className="stream-row__time mono">{formatTime(event.createdAt)}</div>
      <span className="stream-chair__icon" aria-hidden="true"><Gavel size={13} /></span>
      <div className="stream-chair__body">
        <span className="stream-chair__label">CHAIR</span>
        <span className="stream-chair__title">{label}</span>
        <span className="stream-chair__text">
          {delegate ? `${delegate.country} — ` : ''}{event.content}
        </span>
      </div>
    </article>
  );
}

/** Motion row: green semantic label + document icon + View motion action (§16.3). */
function MotionEventRow({ event, delegates, onSelect, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  return (
    <article className="stream-motion" onClick={onSelect}>
      <div className="stream-row__time mono">{formatTime(event.createdAt)}</div>
      <span className="stream-motion__icon" aria-hidden="true"><ScrollText size={13} /></span>
      <div className="stream-motion__body">
        <span className="stream-motion__label">MOTION</span>
        <DelegateIdentityLink delegateId={event.actorId ?? ''} country={country} onSelect={onSelectDelegate} />
        <span className="stream-motion__text">{event.content}</span>
        <button type="button" className="btn btn--ghost btn--sm stream-motion__action" onClick={(e) => { e.stopPropagation(); onSelect(); }}>
          <ScrollText size={13} />View motion
        </button>
      </div>
    </article>
  );
}

/** Point-of-order row: amber left accent (§16.4). Scenario-dependent: paros-2024 disables points. */
function PointOfOrderEventRow({ event, delegates, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  return (
    <article className="stream-point">
      <div className="stream-row__time mono">{formatTime(event.createdAt)}</div>
      <span className="stream-point__icon" aria-hidden="true"><TriangleAlert size={13} /></span>
      <div className="stream-point__body">
        <span className="stream-point__label">POINT OF ORDER</span>
        <DelegateIdentityLink delegateId={event.actorId ?? ''} country={country} onSelect={onSelectDelegate} />
        <span className="stream-point__text">{event.content}</span>
      </div>
    </article>
  );
}

/** Ambient work row: low emphasis, animated dots while running (§16.5). */
function AmbientActivityRow({ row, selected, onSelect, onSelectDelegate }: {
  row: Extract<StreamRow, { kind: 'ambient' }>;
  selected: boolean;
  onSelect: (id: string, focusToolCallId?: string) => void;
  onSelectDelegate: (id: string) => void;
}) {
  const running = row.status === 'running';
  return (
    <article
      className={`stream-ambient${selected ? ' is-selected' : ''}`}
      onClick={() => onSelect(row.activityId)}
    >
      <div className="stream-row__time mono">{formatTime(row.startedAt)}</div>
      <FlagAvatar country={row.country} size={18} />
      <div className="stream-ambient__body">
        <DelegateIdentityLink delegateId={row.delegateId} country={row.country} onSelect={onSelectDelegate} />
        <span className="stream-ambient__label">
          {row.label}
          {running ? <span className="stream-ambient__dots" aria-hidden="true" /> : null}
        </span>
      </div>
      {running ? <ElapsedTicker startedAt={row.startedAt} /> : null}
      {!running ? <span className="stream-ambient__status">{row.status}</span> : null}
      <button type="button" className="btn btn--ghost btn--sm stream-ambient__expand" onClick={(e) => { e.stopPropagation(); onSelect(row.activityId); }}>
        Expand
      </button>
    </article>
  );
}

/** Tool summary row: mono name, status, Details (§16.6, §19.3). */
function ToolSummaryRow({ row, onSelect }: {
  row: Extract<StreamRow, { kind: 'tool' }>;
  onSelect: (id: string, focusToolCallId?: string) => void;
}) {
  return (
    <article className="stream-tool">
      <div className="stream-row__time mono">{formatTime(row.createdAt)}</div>
      <span className="stream-tool__icon" aria-hidden="true"><Wrench size={12} /></span>
      <code className="stream-tool__name">{row.toolName}</code>
      <span className={`stream-tool__status stream-tool__status--${row.status}`}>{row.status}</span>
      <button type="button" className="btn btn--ghost btn--sm" onClick={() => onSelect(row.activityId, row.toolCallId)}>
        Details
      </button>
    </article>
  );
}

/** System event row: severity tone; info by default. */
function SystemEventRow({ event, label }: { event: TraceEvent; label: string }) {
  const severity = /error|failed|absence|rejected|unanswered|limit|forced/i.test(event.type) ? 'warning' : 'info';
  return (
    <article className={`stream-system stream-system--${severity}`}>
      <div className="stream-row__time mono">{formatTime(event.createdAt)}</div>
      <span className="stream-system__icon" aria-hidden="true"><Landmark size={13} /></span>
      <div className="stream-system__body">
        <span className="stream-system__label">SYSTEM</span>
        <span className="stream-system__title">{label}</span>
        <span className="stream-system__text">{event.content}</span>
      </div>
    </article>
  );
}

/** Phase separator: small caps + rule (§16.7). */
function PhaseSeparatorRow({ label, step }: { label: string; step: number }) {
  return (
    <div className="stream-phase" role="separator">
      <span className="stream-phase__step mono">Step {step}</span>
      <span className="stream-phase__label">{label}</span>
      <span className="stream-phase__rule" aria-hidden="true" />
    </div>
  );
}

/** The center column: unified chronological stream with auto-follow (§15). */
export function CommitteeStream(props: CommitteeStreamProps) {
  const { rows, events, invocations, delegates, live, omniscient, autoFollow, streamPaused, selectedActivityId, onAutoFollow, onStreamPaused, onSelectActivity, onSelectDelegate, onOpenControls } = props;

  const regionRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const prevLengthRef = useRef(rows.length);
  const programmaticScrollRef = useRef(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [flashNew, setFlashNew] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);

  // Freeze the displayed rows while the feed is paused (§15.4).
  const frozenRowsRef = useRef<StreamRow[] | undefined>(undefined);
  const displayedRows = useMemo(() => {
    if (streamPaused) {
      if (frozenRowsRef.current === undefined) frozenRowsRef.current = rows;
      return frozenRowsRef.current;
    }
    frozenRowsRef.current = undefined;
    return rows;
  }, [rows, streamPaused]);

  // Count rows appended while the user is scrolled away from the latest (§15.3).
  useEffect(() => {
    const prev = prevLengthRef.current;
    prevLengthRef.current = rows.length;
    if (rows.length <= prev) return;
    if (autoFollow && !streamPaused) {
      setFlashNew(true);
      const timer = window.setTimeout(() => setFlashNew(false), 200);
      return () => window.clearTimeout(timer);
    }
    setUnseenCount((count) => count + (rows.length - prev));
  }, [autoFollow, rows.length, streamPaused]);

  // Follow the live edge.
  useEffect(() => {
    if (!autoFollow || streamPaused || !live) return;
    const el = regionRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    const timer = window.setTimeout(() => { programmaticScrollRef.current = false; }, 300);
    el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    return () => window.clearTimeout(timer);
  }, [autoFollow, displayedRows.length, live, streamPaused]);

  const handleRegionScroll = () => {
    const el = regionRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (programmaticScrollRef.current) {
      if (atBottom) programmaticScrollRef.current = false;
      return;
    }
    if (!atBottom && autoFollow && live) {
      onAutoFollow(false);
      setUnseenCount(0);
    }
  };

  const jumpToLatest = () => {
    onAutoFollow(true);
    setUnseenCount(0);
  };

  const selectRow = (row: StreamRow, focusToolCallId?: string) => {
    if (row.kind === 'event') {
      if (omniscient) {
        const activity = activityForEvent(row.event, invocations);
        if (activity) onSelectActivity(activity.id);
      } else if (PUBLIC_ACTIVITY_TYPES.has(row.event.type)) {
        // Public View has no invocation data; selecting a public activity
        // opens the §22.1 private-trace explanation keyed by the event id.
        onSelectActivity(row.event.id);
      }
      return;
    }
    if (row.kind === 'ambient' || row.kind === 'tool') {
      onSelectActivity(row.activityId, focusToolCallId);
    }
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (displayedRows.length === 0) return;
    const current = focusedIndex >= 0 && focusedIndex < displayedRows.length ? focusedIndex : 0;
    let next: number | undefined;
    switch (event.key) {
      case 'ArrowDown':
        next = Math.min(current + 1, displayedRows.length - 1);
        break;
      case 'ArrowUp':
        next = Math.max(current - 1, 0);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = displayedRows.length - 1;
        break;
      case 'Enter':
      case ' ': {
        const target = displayedRows[current];
        if (target && target.kind !== 'phase') selectRow(target);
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

  const renderRow = (row: StreamRow, index: number): ReactNode => {
    const focusable = row.kind !== 'phase';
    let body: ReactNode;
    switch (row.kind) {
      case 'phase':
        body = <PhaseSeparatorRow label={row.label} step={row.step} />;
        break;
      case 'event': {
        const event = row.event;
        const label = eventLabel(event.type);
        if (event.type === 'speech.delivered') {
          body = (
            <SpeechEventCard
              event={event}
              delegates={delegates}
              selected={selectedActivityId !== undefined && event.actorId !== null}
              onSelect={() => selectRow(row)}
              onSelectDelegate={onSelectDelegate}
            />
          );
        } else if (event.type === 'motion.submitted') {
          body = <MotionEventRow event={event} delegates={delegates} onSelect={() => selectRow(row)} onSelectDelegate={onSelectDelegate} />;
        } else if (event.type === 'point.raised' || event.type === 'point.answered') {
          body = <PointOfOrderEventRow event={event} delegates={delegates} onSelectDelegate={onSelectDelegate} />;
        } else if (event.visibility === 'system' || event.visibility === 'delegate_private') {
          body = <SystemEventRow event={event} label={label} />;
        } else {
          body = <ChairProcedureEventRow event={event} delegates={delegates} label={label} />;
        }
        break;
      }
      case 'ambient':
        body = (
          <AmbientActivityRow
            row={row}
            selected={selectedActivityId === row.activityId}
            onSelect={onSelectActivity}
            onSelectDelegate={onSelectDelegate}
          />
        );
        break;
      case 'tool':
        body = <ToolSummaryRow row={row} onSelect={onSelectActivity} />;
        break;
    }
    return (
      <div
        key={row.id}
        ref={(el) => {
          rowRefs.current[index] = el;
        }}
        className={`stream-slot${focusable ? ' is-focusable' : ''}`}
        tabIndex={focusable ? (focusedIndex === index ? 0 : -1) : undefined}
        aria-label={row.kind === 'event' ? `Step ${row.step} ${eventLabel(row.event.type)}` : row.kind === 'ambient' ? `${row.country} ${row.label}` : row.kind === 'tool' ? `Tool call ${row.toolName}` : undefined}
        onClick={focusable ? () => selectRow(row, row.kind === 'tool' ? row.toolCallId : undefined) : undefined}
        onKeyDown={(event) => {
          if ((event.key === 'Enter' || event.key === ' ') && focusable) {
            event.preventDefault();
            selectRow(row, row.kind === 'tool' ? row.toolCallId : undefined);
          }
        }}
      >
        {body}
        {flashNew && index === displayedRows.length - 1 ? <span className="stream-slot__flash" aria-hidden="true" /> : null}
      </div>
    );
  };

  return (
    <section className="committee-stream" aria-label="Committee stream">
      <header className="committee-stream__header">
        <div className="committee-stream__heading">
          <h2>Committee stream</h2>
          <span className="committee-stream__count">
            {displayedRows.length} entries · chronological
          </span>
        </div>
        <div className="committee-stream__tools">
          <Tip label="Pause feed — stops new entries from being inserted into this view. The simulation continues.">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              aria-pressed={!streamPaused}
              onClick={() => onStreamPaused(!streamPaused)}
            >
              <Pause size={14} />Pause feed
            </button>
          </Tip>
          <button type="button" className="btn btn--ghost btn--sm committee-stream__controls-btn" onClick={onOpenControls}>
            <Sparkles size={14} />Committee controls
          </button>
        </div>
      </header>
      <div
        className="committee-stream__scroll"
        role="feed"
        aria-busy={rows.length === 0 && events.length > 0}
        ref={regionRef}
        onScroll={handleRegionScroll}
        onKeyDown={handleListKeyDown}
      >
        {displayedRows.length === 0 ? (
          <div className="committee-stream__empty">
            <SkeletonRows rows={6} narrow />
            <div className="committee-stream__empty-text">
              <p>No committee events have been committed yet.</p>
              <p className="committee-stream__empty-sub">Start the next step to begin the proceeding.</p>
            </div>
          </div>
        ) : (
          displayedRows.map((row, index) => renderRow(row, index))
        )}
      </div>
      {live && !autoFollow && !streamPaused ? (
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
