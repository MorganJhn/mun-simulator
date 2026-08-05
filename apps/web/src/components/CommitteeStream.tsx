import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import {
  ArrowDownToLine,
  ChevronDown,
  Copy,
  Gavel,
  Landmark,
  Mic,
  ScrollText,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import type { Delegate, Invocation, Run, TraceEvent } from '../types.js';
import { copyText, formatClock } from '../lib.js';
import { eventLabel } from '../present.js';
import type { AmbientRow, StepGroupVm, ToolGroupVm, ToolRow } from '../committeeWorkspace.model.js';
import { activityForEvent } from '../committeeWorkspace.model.js';
import { Menu, Tip } from './primitives.js';
import { StreamSearchJump } from './StreamSearchJump.js';
import '../styles/workspace.css';

export type CommitteeStreamProps = {
  run?: Run | undefined;
  groups: StepGroupVm[];
  events: TraceEvent[];
  invocations: Invocation[];
  delegates: Delegate[];
  live: boolean;
  omniscient: boolean;
  followLatest: boolean;
  selectedActivityId: string | undefined;
  selectedEventId: string | undefined;
  historicalBanner: { text: string; actionLabel: string; onReturn: () => void } | undefined;
  onFollowLatest: (value: boolean) => void;
  onSelectActivity: (activityId: string, focusToolCallId?: string) => void;
  onSelectPublicEvent: (eventId: string) => void;
  onSelectDelegate: (delegateId: string) => void;
  onOpenControls: () => void;
};

/** Public floor events that open a public-event detail panel (spec §49). */
const PUBLIC_DETAIL_TYPES = new Set(['speech.delivered', 'motion.submitted', 'point.raised', 'point.answered', 'vote.cast']);

/** Flat row descriptors over the step groups; only these are focusable. */
export type FlatRow =
  | { key: string; step: number; kind: 'step-header' }
  | { key: string; step: number; kind: 'private-sub' }
  | { key: string; step: number; kind: 'committed-sub' }
  | { key: string; step: number; kind: 'ambient'; ambient: AmbientRow; toolGroups: ToolGroupVm[] }
  | { key: string; step: number; kind: 'tool'; row: ToolRow }
  | { key: string; step: number; kind: 'event'; event: TraceEvent };

export function flattenGroups(groups: StepGroupVm[]): FlatRow[] {
  const flat: FlatRow[] = [];
  for (const group of groups) {
    const { step } = group;
    flat.push({ key: `step-${step}`, step, kind: 'step-header' });
    const hasPrivate = group.privateGroups.length > 0 || group.orphanTools.length > 0;
    if (hasPrivate) {
      flat.push({ key: `step-${step}-private`, step, kind: 'private-sub' });
      if (group.committedEvents.length > 0) flat.push({ key: `step-${step}-committed`, step, kind: 'committed-sub' });
    }
    for (const privateGroup of group.privateGroups) {
      flat.push({ key: privateGroup.ambient.id, step, kind: 'ambient', ambient: privateGroup.ambient, toolGroups: privateGroup.toolGroups });
      for (const toolGroup of privateGroup.toolGroups) {
        for (const row of toolGroup.rows) flat.push({ key: row.id, step, kind: 'tool', row });
      }
    }
    for (const toolGroup of group.orphanTools) {
      for (const row of toolGroup.rows) flat.push({ key: row.id, step, kind: 'tool', row });
    }
    for (const event of group.committedEvents) flat.push({ key: `evt-${event.id}`, step, kind: 'event', event });
  }
  return flat;
}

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

function EventTime({ value }: { value: string }) {
  return <div className="stream-row__time mono">{formatClock(value)}</div>;
}

// ---------------------------------------------------------------------------
// Weight A — public floor records (spec §30.1)
// ---------------------------------------------------------------------------

/** Speech record card: the strongest stream element (spec §31). */
function SpeechRecordCard({ event, delegates, run, omniscient, invocations, live, selected, onSelect, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  run: Run | undefined;
  omniscient: boolean;
  invocations: Invocation[];
  live: boolean;
  selected: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  // "Speaking" only while the speech is genuinely live (spec §31, §7).
  const isLive = live && run?.phase === 'speech';
  const duration = useMemo(() => {
    if (!omniscient) return undefined;
    const activity = activityForEvent(event, invocations);
    if (!activity) return undefined;
    const start = Date.parse(activity.created_at);
    const end = Date.parse(event.createdAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
    const seconds = Math.floor((end - start) / 1000);
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }, [event, invocations, omniscient]);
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
          {duration ? <span className="stream-speech__duration mono">{duration}</span> : null}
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

/** Motion record: green semantic label + document icon + View motion action (§30.1). */
function MotionRecordCard({ event, delegates, selected, onSelect, onSelectDelegate }: {
  event: TraceEvent;
  delegates: Delegate[];
  selected: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  return (
    <article className={`stream-motion${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <EventTime value={event.createdAt} />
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

/** Point-of-order record: amber left accent (§30.1). Scenario-dependent. */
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

/** Chair procedure / ballot / vote record: official record tone (spec §30.1). */
function PublicProcedureRow({ event, delegates, label }: { event: TraceEvent; delegates: Delegate[]; label: string }) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  return (
    <article className="stream-public">
      <EventTime value={event.createdAt} />
      <span className="stream-public__icon" aria-hidden="true"><Gavel size={13} /></span>
      <div className="stream-public__body">
        <span className="stream-public__label">RECORD</span>
        <span className="stream-public__title">{label}</span>
        <span className="stream-public__text">
          {delegate ? `${delegate.country} — ` : ''}{event.content}
        </span>
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Weight B/C — private operations and tool calls (spec §30.2/30.3, §32-33)
// ---------------------------------------------------------------------------

/** Private operation row with explicit timing: executed vs committed (§32). */
function PrivateOperationRow({ row, run, selected, onSelect, onSelectDelegate }: {
  row: AmbientRow;
  run: Run | undefined;
  selected: boolean;
  onSelect: () => void;
  onSelectDelegate: (id: string) => void;
}) {
  const running = row.status === 'running';
  const terminal = run?.status === 'completed' || run?.status === 'failed';
  const started = row.timing.startedAt ? formatClock(row.timing.startedAt) : '';
  const committed = row.timing.committedAt ? formatClock(row.timing.committedAt) : undefined;

  let timingLabel: string | undefined;
  if (running) timingLabel = undefined; // elapsed ticker instead
  else if (committed) timingLabel = `Executed ${started} · Committed ${committed}`;
  else if (!terminal) timingLabel = 'Completed · Awaiting commit';
  else timingLabel = `Executed ${started}`;

  return (
    <article className={`stream-ambient${selected ? ' is-selected' : ''}`} onClick={onSelect}>
      <EventTime value={row.timing.startedAt ?? ''} />
      <FlagAvatar country={row.country} size={18} />
      <div className="stream-ambient__body">
        <DelegateIdentityLink delegateId={row.delegateId} country={row.country} onSelect={onSelectDelegate} />
        <span className="stream-ambient__label">
          <span className={`stream-ambient__verb${running ? ' is-running' : ' is-done'}`}>{running ? row.label : row.pastLabel}</span>
          {running ? <span className="stream-ambient__dots" aria-hidden="true" /> : null}
        </span>
        <span className="stream-ambient__private">Private execution</span>
        {timingLabel ? <span className="stream-ambient__timing mono">{timingLabel}</span> : null}
      </div>
      {running ? <ElapsedTicker startedAt={row.timing.startedAt ?? ''} /> : <span className={`stream-ambient__status stream-ambient__status--${row.status}`}>{row.status}</span>}
      <button type="button" className="btn btn--ghost btn--sm stream-ambient__expand" onClick={(e) => { e.stopPropagation(); onSelect(); }}>
        Inspect
      </button>
    </article>
  );
}

/** Tool summary row, nested beneath its parent operation (spec §30.3, §33). */
function ToolSummaryRow({ row, nested, onSelect }: {
  row: ToolRow;
  nested: boolean;
  onSelect: (activityId: string, focusToolCallId?: string) => void;
}) {
  return (
    <article className={`stream-tool${nested ? ' is-nested' : ''}`}>
      <EventTime value={row.createdAt} />
      <span className="stream-tool__connector" aria-hidden="true" />
      <span className="stream-tool__icon" aria-hidden="true"><Wrench size={12} /></span>
      <div className="stream-tool__body">
        <code className="stream-tool__name">{row.toolName}</code>
        {row.summary ? <span className="stream-tool__summary">{row.summary}</span> : null}
      </div>
      <span className={`stream-tool__status stream-tool__status--${row.status}`}>{row.status}</span>
      <button type="button" className="btn btn--ghost btn--sm" onClick={() => onSelect(row.activityId, row.toolCallId)}>
        Inspect
      </button>
    </article>
  );
}

/** Tool group with repetitive-sibling collapse (spec §33). */
function ToolGroupRows({ group, nested, renderRow }: {
  group: ToolGroupVm;
  nested: boolean;
  renderRow: (row: ToolRow) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const rows = group.rows;
  const collapsed = rows.length > 2 && !expanded;
  const visible = collapsed ? rows.slice(0, 2) : rows;
  return (
    <>
      {visible.map((row) => renderRow(row))}
      {collapsed ? (
        <button
          type="button"
          className="stream-tool__more"
          onClick={() => setExpanded(true)}
        >
          <span className="stream-tool__connector" aria-hidden="true" />
          +{rows.length - 2} more {group.name} calls
        </button>
      ) : null}
      {expanded && rows.length > 2 ? (
        <button
          type="button"
          className="stream-tool__more"
          onClick={() => setExpanded(false)}
        >
          <span className="stream-tool__connector" aria-hidden="true" />
          Collapse {group.name} calls
        </button>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Weight D — system markers and step headers (spec §30.4, §34)
// ---------------------------------------------------------------------------

function SystemMarkerRow({ event, label }: { event: TraceEvent; label: string }) {
  const severity = /error|failed|absence|rejected|unanswered|limit|forced/i.test(event.type) ? 'warning' : 'info';
  return (
    <article className={`stream-system stream-system--${severity}`}>
      <EventTime value={event.createdAt} />
      <span className="stream-system__icon" aria-hidden="true"><Landmark size={13} /></span>
      <div className="stream-system__body">
        <span className="stream-system__label">SYSTEM</span>
        <span className="stream-system__title">{label}</span>
        <span className="stream-system__text">{event.content}</span>
      </div>
    </article>
  );
}

/** Sticky step header: STEP 11 · BALLOT (spec §34). */
function StepHeaderRow({ step, phaseLabel }: { step: number; phaseLabel: string }) {
  return (
    <div className="stream-step" role="separator">
      <span className="stream-step__label">STEP {step} · {phaseLabel}</span>
      <span className="stream-step__rule" aria-hidden="true" />
    </div>
  );
}

/** PRIVATE EXECUTION / COMMITTED RECORD subheader (spec §11). */
function GroupSubHeader({ label }: { label: 'PRIVATE EXECUTION' | 'COMMITTED RECORD' }) {
  return <div className={`stream-sub${label === 'PRIVATE EXECUTION' ? ' stream-sub--private' : ''}`}>{label}</div>;
}

// ---------------------------------------------------------------------------
// Center column
// ---------------------------------------------------------------------------

/** The center column: unified chronological stream with step groups (spec §27-34). */
export function CommitteeStream(props: CommitteeStreamProps) {
  const { run, groups, events, invocations, delegates, live, omniscient, followLatest, selectedActivityId, selectedEventId, historicalBanner, onFollowLatest, onSelectActivity, onSelectPublicEvent, onSelectDelegate, onOpenControls } = props;

  const regionRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<{ focusInput: () => void }>(null);
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const prevLengthRef = useRef(groups.length);
  const programmaticScrollRef = useRef(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [flashNew, setFlashNew] = useState(false);
  const [unseenCount, setUnseenCount] = useState(0);

  const flat = useMemo(() => flattenGroups(groups), [groups]);
  const focusable = flat.filter((row) => row.kind !== 'step-header' && row.kind !== 'private-sub' && row.kind !== 'committed-sub');
  const focusableKeys = useMemo(() => new Set(focusable.map((row) => row.key)), [focusable]);

  // Roving tabindex over the DOM order: focusedIndex is a DOM index into the
  // flat row list; focusable rows are the subset that may hold tabindex 0.
  const keyIndex = useMemo(() => new Map(flat.map((row, index) => [row.key, index])), [flat]);
  const focusDomIndices = useMemo(() => focusable.map((row) => keyIndex.get(row.key) ?? 0), [focusable, keyIndex]);

  // Keep the focus index pinned to a focusable row as rows stream in.
  useEffect(() => {
    if (focusDomIndices.length === 0) return;
    if (!focusDomIndices.includes(focusedIndex)) setFocusedIndex(focusDomIndices[0]!);
  }, [focusDomIndices, focusedIndex]);

  // Count rows appended while the user is scrolled away from the latest (§27.1).
  useEffect(() => {
    const prev = prevLengthRef.current;
    prevLengthRef.current = groups.length;
    if (groups.length <= prev) return;
    if (followLatest) {
      setFlashNew(true);
      const timer = window.setTimeout(() => setFlashNew(false), 200);
      return () => window.clearTimeout(timer);
    }
    setUnseenCount((count) => count + (groups.length - prev));
  }, [followLatest, groups.length]);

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

  /** Jump to a flat row by key; used by search and tool-node focus. */
  const jumpToRowKey = (rowKey: string) => {
    const region = regionRef.current;
    if (!region) return;
    const target = region.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(rowKey)}"]`);
    if (!target) return;
    target.scrollIntoView({ block: 'center' });
    target.classList.add('is-flash');
    window.setTimeout(() => target.classList.remove('is-flash'), 900);
  };

  const selectRow = (row: FlatRow, focusToolCallId?: string) => {
    if (row.kind === 'event') {
      const activity = omniscient ? activityForEvent(row.event, invocations) : undefined;
      if (activity) onSelectActivity(activity.id);
      else if (PUBLIC_DETAIL_TYPES.has(row.event.type)) onSelectPublicEvent(row.event.id);
      return;
    }
    if (row.kind === 'ambient') onSelectActivity(row.ambient.activityId);
    if (row.kind === 'tool') onSelectActivity(row.row.activityId, focusToolCallId);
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

  // '/' or Ctrl/Cmd+F focuses stream search (§28, §60).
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

  const renderEventRow = (row: Extract<FlatRow, { kind: 'event' }>): ReactNode => {
    const event = row.event;
    const label = eventLabel(event.type);
    if (event.type === 'speech.delivered') {
      return (
        <SpeechRecordCard
          event={event}
          delegates={delegates}
          run={run}
          omniscient={omniscient}
          invocations={invocations}
          live={live}
          selected={selectedEventId === event.id}
          onSelect={() => selectRow(row)}
          onSelectDelegate={onSelectDelegate}
        />
      );
    }
    if (event.type === 'motion.submitted') {
      return <MotionRecordCard event={event} delegates={delegates} selected={selectedEventId === event.id} onSelect={() => selectRow(row)} onSelectDelegate={onSelectDelegate} />;
    }
    if (event.type === 'point.raised' || event.type === 'point.answered') {
      return <PointOfOrderRecord event={event} delegates={delegates} selected={selectedEventId === event.id} onSelect={() => selectRow(row)} onSelectDelegate={onSelectDelegate} />;
    }
    if (event.visibility === 'system' || event.visibility === 'delegate_private') {
      return <SystemMarkerRow event={event} label={label} />;
    }
    return <PublicProcedureRow event={event} delegates={delegates} label={label} />;
  };

  const renderToolSlot = (row: ToolRow): ReactNode => {
    const index = keyIndex.get(row.id) ?? 0;
    return (
      <div
        key={row.id}
        data-row-key={row.id}
        ref={(el) => { rowRefs.current[index] = el; }}
        className="stream-slot stream-slot--tool"
        tabIndex={focusedIndex === index ? 0 : -1}
        onClick={(event) => { event.stopPropagation(); onSelectActivity(row.activityId, row.toolCallId); }}
        onFocus={() => setFocusedIndex(index)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            onSelectActivity(row.activityId, row.toolCallId);
          }
        }}
      >
        <ToolSummaryRow row={row} nested onSelect={onSelectActivity} />
        {flashNew && index === flat.length - 1 ? <span className="stream-slot__flash" aria-hidden="true" /> : null}
      </div>
    );
  };

  const renderAmbientSlot = (row: Extract<FlatRow, { kind: 'ambient' }>): ReactNode => {
    const index = keyIndex.get(row.key) ?? 0;
    const selected = selectedActivityId === row.ambient.activityId;
    return (
      <div
        key={row.key}
        data-row-key={row.key}
        ref={(el) => { rowRefs.current[index] = el; }}
        className={`stream-slot stream-slot--ambient${selected ? ' is-selected' : ''}${row.toolGroups.length > 0 ? ' has-tools' : ''}`}
        tabIndex={focusedIndex === index ? 0 : -1}
        aria-selected={selected || undefined}
        onClick={() => onSelectActivity(row.ambient.activityId)}
        onFocus={() => setFocusedIndex(index)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            onSelectActivity(row.ambient.activityId);
          }
        }}
      >
        <PrivateOperationRow
          row={row.ambient}
          run={run}
          selected={selected}
          onSelect={() => onSelectActivity(row.ambient.activityId)}
          onSelectDelegate={onSelectDelegate}
        />
        {row.toolGroups.length > 0 ? (
          <div className="stream-tools">
            {row.toolGroups.map((group) => (
              <ToolGroupRows
                key={`${row.key}-${group.name}`}
                group={group}
                nested
                renderRow={renderToolSlot}
              />
            ))}
          </div>
        ) : null}
        {selected ? <span className="stream-slot__inspecting">Inspecting</span> : null}
        {flashNew && index === flat.length - 1 ? <span className="stream-slot__flash" aria-hidden="true" /> : null}
      </div>
    );
  };

  const renderEventSlot = (row: Extract<FlatRow, { kind: 'event' }>): ReactNode => {
    const index = keyIndex.get(row.key) ?? 0;
    const selected = selectedEventId === row.event.id;
    return (
      <div
        key={row.key}
        data-row-key={row.key}
        ref={(el) => { rowRefs.current[index] = el; }}
        className={`stream-slot stream-slot--event${selected ? ' is-selected' : ''}`}
        tabIndex={focusedIndex === index ? 0 : -1}
        aria-selected={selected || undefined}
        onClick={() => selectRow(row)}
        onFocus={() => setFocusedIndex(index)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            selectRow(row);
          }
        }}
      >
        {renderEventRow(row)}
        {selected ? <span className="stream-slot__inspecting">Inspecting</span> : null}
        {flashNew && index === flat.length - 1 ? <span className="stream-slot__flash" aria-hidden="true" /> : null}
      </div>
    );
  };

  const renderGroupBody = (group: StepGroupVm): ReactNode => {
    const groupRows = flat.filter((row) => row.step === group.step);
    const parts: ReactNode[] = [];
    const consumed = new Set<string>();
    for (const row of groupRows) {
      if (consumed.has(row.key)) continue;
      if (row.kind === 'step-header') {
        parts.push(<div key={row.key} data-row-key={row.key}><StepHeaderRow step={group.step} phaseLabel={group.phaseLabel} /></div>);
      } else if (row.kind === 'private-sub') {
        parts.push(<div key={row.key} data-row-key={row.key}><GroupSubHeader label="PRIVATE EXECUTION" /></div>);
      } else if (row.kind === 'committed-sub') {
        parts.push(<div key={row.key} data-row-key={row.key}><GroupSubHeader label="COMMITTED RECORD" /></div>);
      } else if (row.kind === 'ambient') {
        parts.push(renderAmbientSlot(row));
        for (const toolGroup of row.toolGroups) {
          for (const toolRow of toolGroup.rows) consumed.add(toolRow.id);
        }
      } else if (row.kind === 'tool') {
        parts.push(renderToolSlot(row.row));
      } else {
        parts.push(renderEventSlot(row));
      }
    }
    return parts;
  };

  return (
    <section className="committee-stream" aria-label="Committee stream">
      <header className="committee-stream__header">
        <div className="committee-stream__heading">
          <h2>Committee stream</h2>
          <span className="committee-stream__count">
            {flat.length} entries · chronological
          </span>
        </div>
        <div className="committee-stream__tools">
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
        aria-busy={groups.length === 0 && events.length > 0}
        ref={regionRef}
        onScroll={handleRegionScroll}
        onKeyDown={handleListKeyDown}
      >
        {groups.length === 0 ? (
          <div className="committee-stream__empty">
            <SkeletonRowsStub />
            <div className="committee-stream__empty-text">
              <p>No committee events have been committed yet.</p>
              <p className="committee-stream__empty-sub">Start the first step from Play-by-Play Control.</p>
            </div>
          </div>
        ) : (
          groups.map((group) => renderGroupBody(group))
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
