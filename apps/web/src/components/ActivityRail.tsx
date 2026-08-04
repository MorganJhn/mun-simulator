import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  ArrowDown,
  Database,
  FileText,
  Flag,
  Gavel,
  Hand,
  ListFilter,
  Mic,
  OctagonAlert,
  PanelLeft,
  Search,
  Users,
  Vote,
  Wrench,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { EventFilter, InvocationTrace, ResolutionStep, TraceEvent } from '../types.js';
import { eventMatchesFilter, formatTime, stepFromId, title } from '../lib.js';
import { EmptyState } from './primitives.js';

export type ActivityRailProps = {
  events: TraceEvent[];
  steps: ResolutionStep[];
  filter: EventFilter;
  onFilter: (filter: EventFilter) => void;
  selectedStep?: number | undefined;
  onSelectStep: (step: number) => void;
  latestStep: number;
  omniscient: boolean;
  traces: InvocationTrace[];
  onCollapse: () => void;
  hasNew: boolean;
  onJumpLatest: () => void;
};

/** Human-readable labels for internal event types (contract §16). */
const EVENT_LABELS: Record<string, string> = {
  'run.completed': 'Run completed',
  'chair.caucus_closed': 'Caucus closed',
  'listener_batch.completed': 'Listener batch completed',
  'speech.delivered': 'Speech delivered',
  'chair.speaker_recognized': 'Speaker recognized',
  'motion.window_closed': 'Motion window closed',
  'motion.ordered': 'Motions ordered',
  'motion.ballot_closed': 'Ballot closed',
  'vote.cast': 'Vote cast',
  'chair.ballot_result': 'Ballot result',
  'chair.speech_cutoff': 'Speech cut off',
  'chair.procedural_absence': 'Procedural absence',
  'chair.fallback_caucus': 'Chair fallback caucus',
  'session.compacted': 'Session compacted',
  'preparation.completed': 'Preparation completed',
  'chair.caucus_opened': 'Caucus opened',
  'point.raised': 'Point raised',
  'point.answered': 'Point answered',
  'chair.point_ruled': 'Point ruled',
  'chair.point_rejected': 'Point rejected',
  'chair.point_unanswered': 'Point unanswered',
  'chair.no_speakers': 'No speakers',
  'caucus.time_expired': 'Caucus time expired',
  'caucus.no_speakers': 'No speakers',
  'speech.absent': 'Delegate absent',
  'speaker.recognition_ready': 'Recognition ready',
  'chair.motion_rejected': 'Motion rejected',
  'motion.no_action': 'No motions',
  'conference.reset_completed': 'Conference reset',
  'research.updated': 'Research updated',
  'preparation.research_limit': 'Research limit reached',
  'preparation.forced_closed': 'Preparation forced closed',
  'preparation.continuation': 'Preparation continuation',
  'preparation.delegate_closed': 'Delegate preparation closed',
};

/** Phase group labels match the context rail (Prepare / Motions / Caucus / Complete). */
function groupForStepType(type: string): string {
  const norm = type.toLowerCase().replace(/[ _]/g, '.');
  if (norm.startsWith('preparation') || norm.startsWith('conference.')) return 'Prepare';
  if (norm.startsWith('motion.')) return 'Motions';
  if (norm.startsWith('caucus.open') || norm.startsWith('speaker.') || norm.startsWith('speech.') || norm.startsWith('listener.') || norm.startsWith('formal.') || norm.startsWith('point.')) return 'Caucus';
  return 'Complete';
}

/** Actor label: delegate ids arrive as internal ids; show a readable short form. */
function actorLabel(actorId: string | null): string | undefined {
  if (!actorId) return undefined;
  const match = /_del_(\d+)$/.exec(actorId);
  if (match && match[1]) return `Delegate ${match[1]}`;
  return actorId.includes('_') ? undefined : actorId;
}

/** Short mono payload facts grounded in the real event payloads. */
function payloadFacts(type: string, payload: Record<string, unknown>): string | undefined {
  const numberAt = (key: string): number | undefined => (typeof payload[key] === 'number' ? (payload[key] as number) : undefined);
  switch (type) {
    case 'research.updated': {
      const codePoints = numberAt('codePoints');
      return codePoints === undefined ? undefined : `${codePoints.toLocaleString()} code points`;
    }
    case 'chair.speaker_recognized': {
      const requesters = payload.requesters;
      return Array.isArray(requesters) ? `${requesters.length} requester${requesters.length === 1 ? '' : 's'}` : undefined;
    }
    case 'listener_batch.completed': {
      const parts: string[] = [];
      const listeners = payload.listeners;
      const failed = payload.failed;
      if (Array.isArray(listeners)) parts.push(`${listeners.length} listener${listeners.length === 1 ? '' : 's'}`);
      if (Array.isArray(failed) && failed.length > 0) parts.push(`${failed.length} failed`);
      return parts.length > 0 ? parts.join(' · ') : undefined;
    }
    case 'chair.motion_order': {
      const motionIds = payload.motionIds;
      return Array.isArray(motionIds) ? `${motionIds.length} motion${motionIds.length === 1 ? '' : 's'}` : undefined;
    }
    case 'speech.delivered': {
      const seconds = numberAt('speakerSeconds') ?? numberAt('totalSeconds') ?? numberAt('durationSeconds') ?? numberAt('duration');
      return seconds === undefined ? undefined : `${seconds}s`;
    }
    case 'session.compacted': {
      const saved = numberAt('tokensSaved') ?? numberAt('savedTokens');
      return saved === undefined ? undefined : `${saved.toLocaleString()} tokens saved`;
    }
    default: {
      const retries = numberAt('retries') ?? numberAt('retry');
      return retries === undefined ? undefined : `${retries} retr${retries === 1 ? 'y' : 'ies'}`;
    }
  }
}

type IconSpec = { Icon: LucideIcon; mod: 'warning' | 'error' | undefined };

/** Restrained line-icon vocabulary (directive §6.4). */
function iconSpec(type: string): IconSpec {
  if (type.includes('format_failure') || /failed$/.test(type)) return { Icon: OctagonAlert, mod: 'error' };
  const warningMod = /(absence|absent|rejected|invalid)/.test(type) ? ('warning' as const) : undefined;
  const mic =
    type === 'speech.delivered' ||
    type === 'speech.absent' ||
    type === 'chair.speech_cutoff' ||
    type === 'chair.speaker_recognized' ||
    type === 'chair.procedural_absence';
  if (mic) return { Icon: Mic, mod: warningMod };
  if (type === 'chair.no_speakers') return { Icon: Hand, mod: warningMod };
  if (type.startsWith('chair.')) return { Icon: Gavel, mod: warningMod };
  if (type === 'motion.submitted' || type === 'motion.no_action') return { Icon: FileText, mod: warningMod };
  if (type === 'vote.cast') return { Icon: Vote, mod: warningMod };
  if (type === 'listener_batch.completed') return { Icon: Users, mod: warningMod };
  if (type === 'point.raised' || type === 'point.answered') return { Icon: Hand, mod: warningMod };
  if (type === 'research.updated' || type.startsWith('preparation.')) return { Icon: FileText, mod: warningMod };
  if (type === 'session.compacted') return { Icon: Database, mod: warningMod };
  if (type === 'run.completed') return { Icon: Flag, mod: warningMod };
  return { Icon: FileText, mod: warningMod };
}

/** Concise accessible name for a row (keeps long speech excerpts out of announcements). */
function rowLabel(actor: string | undefined, label: string, line2: string, step: number): string {
  const headline = [actor, label].filter(Boolean).join(' — ');
  const excerpt = line2.length > 140 ? `${line2.slice(0, 140)}…` : line2;
  return `${headline}${excerpt ? `: ${excerpt}` : ''}. Step ${step}.`;
}

const WINDOW_BEFORE = 40;
const WINDOW_SIZE = 120;

/** Left activity rail: newest-first event list with filters, search, and roving keyboard focus. */
export function ActivityRail({
  events,
  steps,
  filter,
  onFilter,
  selectedStep,
  onSelectStep,
  omniscient,
  traces,
  onCollapse,
  hasNew,
  onJumpLatest,
}: ActivityRailProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [focusIndex, setFocusIndex] = useState(0);
  // True between an interaction in the rail (click / arrow) and the next effect
  // run, so the anchor effect never overrides a user-driven focus move.
  const interactionRef = useRef(false);
  const listRef = useRef<HTMLOListElement>(null);
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusRef = useRef<number | null>(null);
  const searchId = useId();

  const filtered = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    const matches = (event: TraceEvent): boolean => {
      if (query === '') return true;
      return (
        event.content.toLowerCase().includes(query) ||
        (event.actorId ?? '').toLowerCase().includes(query) ||
        event.type.toLowerCase().includes(query)
      );
    };
    return events.filter((event) => eventMatchesFilter(event, filter) && matches(event)).sort((a, b) => b.eventSeq - a.eventSeq);
  }, [events, filter, searchText]);

  const counts = useMemo(() => {
    const result: Record<EventFilter, number> = { all: 0, public: 0, procedure: 0, agent: 0, errors: 0 };
    for (const event of events) {
      result.all += 1;
      if (eventMatchesFilter(event, 'public')) result.public += 1;
      if (eventMatchesFilter(event, 'procedure')) result.procedure += 1;
      if (eventMatchesFilter(event, 'agent')) result.agent += 1;
      if (eventMatchesFilter(event, 'errors')) result.errors += 1;
    }
    return result;
  }, [events]);

  const stepTypeBySeq = useMemo(() => new Map(steps.map((step) => [step.stepSeq, step.type])), [steps]);

  // Invocation traces keyed by delegate: each card shows the reasoning and tool
  // calls of the delegate that produced its event (omniscient view only).
  const tracesByActor = useMemo(() => {
    const map = new Map<string, InvocationTrace[]>();
    for (const trace of traces) {
      const list = map.get(trace.delegateId);
      if (list) list.push(trace);
      else map.set(trace.delegateId, [trace]);
    }
    return map;
  }, [traces]);

  const selectedIndex = useMemo(
    () => (selectedStep === undefined ? -1 : filtered.findIndex((event) => stepFromId(event.stepId) === selectedStep)),
    [filtered, selectedStep],
  );

  // Boundary row in historical view: the newest visible event at or before the
  // historical step. Future events stay in the list; the boundary is the anchor
  // when the step is selected from outside the rail.
  const boundaryIndex = useMemo(
    () => (selectedStep === undefined ? -1 : filtered.findIndex((event) => stepFromId(event.stepId) <= selectedStep)),
    [filtered, selectedStep],
  );

  // The active card is the roving focus: exactly one card is highlighted and it
  // follows clicks and vertical arrow navigation. The selection anchors to the
  // step boundary only when the step changes from outside the rail (phase rail,
  // Jump to Step N, Return Live); rail interactions are left alone.
  const prevSelectedRef = useRef<number | undefined>(undefined);
  // Set by keyboard navigation and by external step anchors; the scroll effect
  // moves the pane only for these, never for click-driven focus (a click must
  // not slide the card away from the cursor).
  const scrollReasonRef = useRef<'keyboard' | 'anchor' | null>(null);
  useEffect(() => {
    const prev = prevSelectedRef.current;
    prevSelectedRef.current = selectedStep;
    if (interactionRef.current) {
      interactionRef.current = false;
      return;
    }
    if (selectedStep === undefined) {
      // Returning live (via the banner/header, not a rail click) anchors the
      // active card to the live edge and restores the newest edge at the top;
      // otherwise keep a valid focus.
      if (prev !== undefined) {
        const list = listRef.current;
        if (list && list.scrollTop > 0) list.scrollTo({ top: 0 });
        scrollReasonRef.current = 'anchor';
        setFocusIndex(0);
      } else if (focusIndex < 0 || focusIndex >= filtered.length) {
        scrollReasonRef.current = 'anchor';
        setFocusIndex(0);
      }
      return;
    }
    const focusEvent = filtered[focusIndex];
    if (focusEvent && stepFromId(focusEvent.stepId) === selectedStep) return;
    if (boundaryIndex >= 0) {
      scrollReasonRef.current = 'anchor';
      setFocusIndex(boundaryIndex);
    }
  }, [selectedStep, boundaryIndex, selectedIndex, filter, searchText, focusIndex, filtered]);

  // Scroll policy: never move the pane while the highlighted card is fully
  // visible; when it leaves the pane (arrow navigation past the fold, external
  // step jump), scroll so the card is centered back in view. Click-driven focus
  // never scrolls.
  useEffect(() => {
    if (scrollReasonRef.current === null) return;
    scrollReasonRef.current = null;
    const list = listRef.current;
    if (!list) return;
    const row = list.querySelector<HTMLElement>(`[data-row-index="${focusIndex}"]`);
    if (!row) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom) return;
    list.scrollTop += rowRect.top - listRect.top - (listRect.height - rowRect.height) / 2;
  }, [focusIndex]);

  // Move DOM focus to the target row after a keyboard navigation step.
  useEffect(() => {
    if (pendingFocusRef.current === null) return;
    const target = pendingFocusRef.current;
    pendingFocusRef.current = null;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-row-index="${target}"]`);
    if (row) row.focus();
  }, [focusIndex]);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchText('');
    searchToggleRef.current?.focus();
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLOListElement>) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !listRef.current?.contains(active)) return;
    const row = active.closest<HTMLElement>('[data-row-index]');
    if (!row) return;
    event.preventDefault();
    if (filtered.length === 0) return;
    const current = Number(row.dataset.rowIndex);
    let next = current;
    if (event.key === 'ArrowDown') next = Math.min(current + 1, filtered.length - 1);
    else if (event.key === 'ArrowUp') next = Math.max(current - 1, 0);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = filtered.length - 1;
    if (next !== current) {
      interactionRef.current = true;
      scrollReasonRef.current = 'keyboard';
      pendingFocusRef.current = next;
      setFocusIndex(next);
    }
  };

  const anchor = focusIndex >= 0 ? focusIndex : selectedIndex >= 0 ? selectedIndex : 0;
  const windowStart = Math.max(0, anchor - WINDOW_BEFORE);
  const windowEnd = Math.min(filtered.length, windowStart + WINDOW_SIZE);

  const rows: Array<{ kind: 'divider'; key: string; label: string } | { kind: 'row'; key: string; event: TraceEvent; index: number }> = [];
  let previousGroup: string | undefined;
  for (let i = windowStart; i < windowEnd; i++) {
    const event = filtered[i];
    if (!event) continue;
    const stepType = stepTypeBySeq.get(stepFromId(event.stepId));
    const group = stepType === undefined ? undefined : groupForStepType(stepType);
    if (group !== undefined && group !== previousGroup) rows.push({ kind: 'divider', key: `div-${i}`, label: group });
    if (group !== undefined) previousGroup = group;
    rows.push({ kind: 'row', key: event.id, event, index: i });
  }

  const tabs: Array<{ key: EventFilter; label: string }> = [
    { key: 'all', label: 'All' },
    { key: 'public', label: 'Public' },
    { key: 'procedure', label: 'Procedure' },
    ...(omniscient ? [{ key: 'agent' as const, label: 'Agent' }] : []),
    { key: 'errors', label: 'Errors' },
  ];

  return (
    <>
      <div className="activity-rail">
        <h2>Activity</h2>
        <button
          type="button"
          className="btn btn--icon"
          aria-label="Search activity"
          aria-expanded={searchOpen}
          aria-controls={searchId}
          ref={searchToggleRef}
          onClick={() => setSearchOpen((open) => !open)}
        >
          <Search size={16} />
        </button>
        <button type="button" className="btn btn--icon" aria-label="Collapse activity" onClick={onCollapse}>
          <PanelLeft size={16} />
        </button>
      </div>
      <div className="activity__filters" role="group" aria-label="Filter events">
        {tabs.map((tab) => (
          <button
            type="button"
            key={tab.key}
            className={`filter-tab${filter === tab.key ? ' is-active' : ''}`}
            aria-pressed={filter === tab.key}
            onClick={() => onFilter(tab.key)}
          >
            {tab.label}
            <span className="filter-tab__count">{counts[tab.key]}</span>
          </button>
        ))}
      </div>
      {searchOpen ? (
        <div className="activity__search is-open">
          <input
            id={searchId}
            ref={searchInputRef}
            type="search"
            placeholder="Search events…"
            aria-label="Search events"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') closeSearch();
            }}
          />
        </div>
      ) : null}
      {hasNew ? (
        <button type="button" className="new-live-btn" onClick={onJumpLatest}>
          New live step
          <ArrowDown size={14} />
        </button>
      ) : null}
      {events.length === 0 ? (
        <div className="activity__list">
          <EmptyState icon={<ListFilter size={20} />} title="No resolved steps yet." text="Advance the run to begin preparation." />
        </div>
      ) : filtered.length === 0 ? (
        <div className="activity__list">
          <EmptyState icon={<ListFilter size={20} />} title={filter === 'errors' ? 'No error events in this run.' : 'No matching events.'} />
        </div>
      ) : (
        <ol className="activity__list" ref={listRef} aria-label="Resolved steps" onKeyDown={handleListKeyDown}>
          {rows.map((row) => {
            if (row.kind === 'divider') {
              return (
                <li key={row.key} className="phase-divider">
                  <span>{row.label}</span>
                </li>
              );
            }
            const active = row.index === focusIndex;
            const actorTraces = tracesByActor.get(row.event.actorId ?? '') ?? [];
            return (
              <li key={row.key} className={`activity-card${active ? ' is-selected' : ''}`}>
                <EventRow event={row.event} index={row.index} focusIndex={focusIndex} onFocusIndex={setFocusIndex} onSelectStep={onSelectStep} />
                {omniscient ? <CardTraceBody traces={actorTraces} /> : null}
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}

function EventRow({ event, index, focusIndex, onFocusIndex, onSelectStep }: {
  event: TraceEvent;
  index: number;
  focusIndex: number;
  onFocusIndex: (index: number) => void;
  onSelectStep: (step: number) => void;
}) {
  const { Icon, mod } = iconSpec(event.type);
  const actor = actorLabel(event.actorId);
  const label = EVENT_LABELS[event.type] ?? title(event.type);
  let line2 = event.content;
  if (event.type === 'vote.cast') {
    const voteMatch = /\b(yes|no|abstain|present)\b/i.exec(event.content);
    if (voteMatch && voteMatch[1]) line2 = `Vote: ${voteMatch[1].toLowerCase()}`;
  }
  const facts = payloadFacts(event.type, event.payload);
  const step = stepFromId(event.stepId);
  // Only the active card is highlighted - the roving focus - not every card of
  // the selected step.
  const active = index === focusIndex;
  const rowClass = `event-row${active ? ' is-selected' : ''}${mod ? ` event-row--${mod}` : ''}`;

  return (
    <button
      type="button"
      className={rowClass}
      tabIndex={index === focusIndex ? 0 : -1}
      data-row-index={index}
      aria-label={rowLabel(actor, label, line2, step)}
      onClick={() => {
        onFocusIndex(index);
        onSelectStep(step);
      }}
      onFocus={() => onFocusIndex(index)}
    >
      <span className="ev-icon">
        <Icon size={16} />
      </span>
      <span className="ev-main">
        <span className="ev-line1">
          {actor ? (
            <>
              <span className="ev-actor">{actor}</span>
              <span aria-hidden="true">·</span>
            </>
          ) : null}
          <span className="ev-label">{label}</span>
        </span>
        <span className="ev-line2">{line2}</span>
        <span className="ev-line3">{`${event.type}${facts ? ` · ${facts}` : ''}`}</span>
      </span>
      <span className="ev-side">
        <span>{formatTime(event.createdAt)}</span>
        <span>#{step}</span>
      </span>
    </button>
  );
}

/** First non-empty line of a reasoning block, trimmed for the disclosure header. */
function reasoningHeadline(reasoning: string): string {
  const first = reasoning.split('\n').find((line) => line.trim() !== '') ?? reasoning;
  const trimmed = first.trim();
  return trimmed.length > 110 ? `${trimmed.slice(0, 110)}…` : trimmed;
}

/**
 * Trace body under a delegate card (omniscient view only): the delegate's tool
 * calls as chips and its provider reasoning in a disclosure. Cards of
 * procedure events carry no traces and render nothing.
 */
function CardTraceBody({ traces }: { traces: InvocationTrace[] }) {
  const tools = useMemo(() => {
    const seen = new Map<string, { name: string; status: string; count: number }>();
    for (const trace of traces) {
      for (const call of trace.toolCalls) {
        const existing = seen.get(call.name);
        if (existing) {
          existing.count += 1;
          if (existing.status === 'validated' && call.status !== 'validated') existing.status = call.status;
        } else {
          seen.set(call.name, { name: call.name, status: call.status, count: 1 });
        }
      }
    }
    return [...seen.values()];
  }, [traces]);

  const reasoning = useMemo(() => {
    const chunks: string[] = [];
    for (const trace of traces) {
      for (const message of trace.messages) {
        if (message.reasoning) chunks.push(message.reasoning);
      }
    }
    return chunks.join('\n\n');
  }, [traces]);

  if (tools.length === 0 && reasoning === '') return null;
  return (
    <div className="event-row__traces">
      {tools.length > 0 ? (
        <div className="event-row__tools">
          <Wrench size={13} aria-hidden="true" />
          {tools.slice(0, 5).map((tool) => (
            <span
              key={tool.name}
              className={`tool-chip${tool.status === 'failed' ? ' tool-chip--failed' : ''}`}
              title={`${tool.count} call${tool.count === 1 ? '' : 's'} · ${tool.status}`}
            >
              {tool.name}
              {tool.count > 1 ? ` ×${tool.count}` : ''}
            </span>
          ))}
          {tools.length > 5 ? <span className="tool-chip tool-chip--more">+{tools.length - 5} more</span> : null}
        </div>
      ) : null}
      {reasoning !== '' ? (
        <details className="event-row__reasoning">
          <summary>{reasoningHeadline(reasoning)}</summary>
          <div className="event-row__reasoning-body">{reasoning}</div>
        </details>
      ) : null}
    </div>
  );
}
