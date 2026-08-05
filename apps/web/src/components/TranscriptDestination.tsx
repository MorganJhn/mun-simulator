import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import {
  ArrowDownToLine,
  Clipboard,
  Clock3,
  EllipsisVertical,
  MessageSquareText,
  MicOff,
  Scissors,
  Search,
  TriangleAlert,
} from 'lucide-react';
import type { Delegate, TraceEvent } from '../types.js';
import { copyText, formatTime, stepFromId } from '../lib.js';
import { actorLabel as displayActor, eventLabel } from '../present.js';
import { EmptyState, Menu, Toolbar } from './primitives.js';
import '../styles/transcript.css';

export type TranscriptDestinationProps = {
  events: TraceEvent[];
  delegates: Delegate[];
  showTimes: boolean;
  showAnnotations: boolean;
  autoFollow: boolean;
  live: boolean;
  selectedStep?: number | undefined;
  onSelectStep: (step: number) => void;
  onShowTimes: (v: boolean) => void;
  onShowAnnotations: (v: boolean) => void;
  onAutoFollow: (v: boolean) => void;
  onJumpLatest: () => void;
};

type EntryVariant =
  | 'speech'
  | 'chair'
  | 'motion'
  | 'ballot'
  | 'recognition'
  | 'absence'
  | 'caucus'
  | 'cutoff'
  | 'default';

/** Readable actor for a public transcript row: prefer country, else the short form. */
function entryActor(event: TraceEvent, delegates: Delegate[]): string {
  if (event.actorId) {
    const found = delegates.find((d) => d.id === event.actorId);
    if (found?.country) return found.country;
  }
  return displayActor(event.actorId) ?? 'Chair';
}

/** Short factual line for a chair cutoff; uses a limit number from content when present. */
function cutoffLine(content: string): string {
  const match = content.match(/(\d+)\s*(?:-?\s*second|sec\b)/i);
  if (match?.[1]) return `Speech cut off at the ${match[1]}-second limit`;
  return 'Speech cut off at the time limit';
}

/** vote.cast content is prose ("China votes yes."); surface only the vote word. */
function voteWord(content: string): string {
  const match = content.match(/\b(yes|no)\b/i);
  return match?.[0]?.toLowerCase() ?? content;
}

/** Group each public event into a typographic variant shape (redesign §10.4). */
function entryVariant(type: string): EntryVariant {
  switch (type) {
    case 'speech.delivered':
      return 'speech';
    case 'chair.speaker_recognized':
    case 'speaker.recognition_ready':
    case 'chair.no_speakers':
      return 'recognition';
    case 'chair.procedural_absence':
    case 'speech.absent':
      return 'absence';
    case 'chair.speech_cutoff':
      return 'cutoff';
    case 'chair.caucus_opened':
    case 'chair.caucus_closed':
    case 'chair.fallback_caucus':
      return 'caucus';
    case 'motion.submitted':
      return 'motion';
    case 'chair.ballot_opened':
    case 'chair.ballot_result':
    case 'vote.cast':
      return 'ballot';
    case 'run.completed':
    case 'session.compacted':
    case 'listener_batch.completed':
    case 'preparation.completed':
    case 'research.updated':
    case 'conference.reset_completed':
      return 'chair';
    default:
      return 'default';
  }
}

/** Body line of a transcript entry; the title comes from eventLabel (§11.2). */
function entryBody(event: TraceEvent): string {
  const content = event.content ?? '';
  switch (event.type) {
    case 'speech.delivered':
      return content;
    case 'chair.speech_cutoff':
      return cutoffLine(content);
    case 'chair.procedural_absence':
    case 'speech.absent':
      // Absence is carried by the annotation/status line, not a second body line.
      return '';
    case 'motion.submitted':
      return content;
    case 'vote.cast':
      return voteWord(content);
    case 'chair.ballot_opened':
    case 'chair.ballot_result':
    case 'chair.speaker_recognized':
    case 'chair.caucus_opened':
    case 'chair.caucus_closed':
    case 'run.completed':
      return content;
    default:
      return content;
  }
}

/** Procedural annotation appended under an entry when annotations are shown. */
function annotationFor(event: TraceEvent): { icon: ReactNode; note: string; warning: boolean } | undefined {
  switch (event.type) {
    case 'chair.speech_cutoff':
      return { icon: <Scissors size={12} />, note: 'Chair cutoff recorded', warning: true };
    case 'chair.procedural_absence':
    case 'speech.absent':
      return { icon: <MicOff size={12} />, note: 'Delegate marked absent', warning: true };
    case 'chair.motion_rejected':
      return { icon: <TriangleAlert size={12} />, note: 'Motion ruled out of order', warning: true };
    case 'motion.no_action':
      return { icon: <TriangleAlert size={12} />, note: 'No action taken on motion', warning: true };
    default:
      return undefined;
  }
}

/** Split text on (case-insensitive) term and wrap hits in a highlight span. Safe, no HTML. */
function highlight(text: string, term: string): ReactNode {
  const q = term.trim();
  if (!q) return text;
  const parts = text.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'));
  return parts.map((part, i) =>
    part.toLowerCase() === q.toLowerCase() ? <mark className="transcript-hit" key={i}>{part}</mark> : part,
  );
}

export function TranscriptDestination({
  events,
  delegates,
  showTimes,
  showAnnotations,
  autoFollow,
  live,
  selectedStep,
  onSelectStep,
  onShowTimes,
  onShowAnnotations,
  onAutoFollow,
  onJumpLatest,
}: TranscriptDestinationProps) {
  const regionRef = useRef<HTMLElement>(null);
  const entryRefs = useRef<(HTMLElement | null)[]>([]);
  const prevLengthRef = useRef(events.length);
  const suppressScrollRef = useRef(false);
  const programmaticScrollRef = useRef(false);

  const [focusedIndex, setFocusedIndex] = useState(0);
  const [flashNew, setFlashNew] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [highlightIndex, setHighlightIndex] = useState<number | undefined>(undefined);

  // The cursor entry is the newest committed entry at-or-before the selected
  // step (same boundary the activity rail anchors on); everything after it is
  // a "future" entry (§11.3).
  const cursorIndex = useMemo<number | undefined>(() => {
    if (selectedStep === undefined) return undefined;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event && stepFromId(event.stepId) <= selectedStep) return i;
    }
    return undefined;
  }, [events, selectedStep]);

  const foundIndices = useMemo<number[]>(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return [];
    return events
      .map((event, index) => ({ index, matches: event.content.toLowerCase().includes(q) || entryActor(event, delegates).toLowerCase().includes(q) }))
      .filter((row) => row.matches)
      .map((row) => row.index);
  }, [events, delegates, searchTerm]);

  // Keep the roving focus index inside the list when entries disappear.
  useEffect(() => {
    if (events.length === 0) return;
    setFocusedIndex((prev) => Math.min(prev, events.length - 1));
  }, [events.length]);

  // Scroll the cursor entry into view when it changes externally (rail, dock).
  useEffect(() => {
    if (cursorIndex === undefined || (live && autoFollow)) return;
    if (suppressScrollRef.current) {
      suppressScrollRef.current = false;
      return;
    }
    entryRefs.current[cursorIndex]?.scrollIntoView({ block: 'nearest' });
  }, [cursorIndex, live, autoFollow]);

  // Track growth once: flash the newest entry while following at the live edge.
  useEffect(() => {
    const prev = prevLengthRef.current;
    prevLengthRef.current = events.length;
    if (events.length <= prev) return;
    if (autoFollow && live) {
      setFlashNew(true);
      const timer = window.setTimeout(() => setFlashNew(false), 200);
      return () => window.clearTimeout(timer);
    }
  }, [autoFollow, events.length, live]);

  // Follow the live edge: stick to the bottom on growth and when follow is enabled.
  // Instant scroll so the completion scroll event arrives at the final position;
  // the handler re-arms the suppression flag there (the timer is only a fallback
  // for the already-at-bottom case, where no scroll event fires).
  useEffect(() => {
    if (!autoFollow || !live) return;
    const el = regionRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    const timer = window.setTimeout(() => { programmaticScrollRef.current = false; }, 300);
    el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    return () => window.clearTimeout(timer);
  }, [autoFollow, events.length, live]);

  // Manual upward scroll disables Follow (§11.4); ignore programmatic scrolling.
  const handleRegionScroll = () => {
    const el = regionRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (programmaticScrollRef.current) {
      if (atBottom) programmaticScrollRef.current = false;
      return;
    }
    if (!atBottom && autoFollow && live) onAutoFollow(false);
  };

  const selectEntry = (event: TraceEvent, index: number) => {
    const step = stepFromId(event.stepId);
    if (step !== selectedStep) suppressScrollRef.current = true;
    setFocusedIndex(index);
    onSelectStep(step);
  };

  // Roving tabindex navigation while focus is inside the transcript list.
  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (events.length === 0) return;
    const current = focusedIndex >= 0 && focusedIndex < events.length ? focusedIndex : 0;
    let next: number | undefined;
    switch (event.key) {
      case 'ArrowDown':
        next = Math.min(current + 1, events.length - 1);
        break;
      case 'ArrowUp':
        next = Math.max(current - 1, 0);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = events.length - 1;
        break;
      case 'Enter':
      case ' ': {
        const target = events[current];
        if (target) selectEntry(target, current);
        event.preventDefault();
        return;
      }
      default:
        return;
    }
    event.preventDefault();
    if (next === undefined) return;
    setFocusedIndex(next);
    entryRefs.current[next]?.focus();
  };

  const runSearch = () => {
    const first = foundIndices[0];
    if (first === undefined) return;
    setHighlightIndex(first);
    setFocusedIndex(first);
    entryRefs.current[first]?.scrollIntoView({ block: 'center' });
    window.setTimeout(() => setHighlightIndex(undefined), 900);
  };

  const entryLine = (event: TraceEvent): string => {
    const actor = entryActor(event, delegates);
    const label = eventLabel(event.type);
    const body = entryBody(event);
    const seq = String(event.publicSeq ?? event.eventSeq);
    return `#${seq} ${actor} — ${label}${body ? `: ${body}` : ''}`;
  };

  const copyTranscript = () => {
    if (events.length === 0) return;
    void copyText(events.map(entryLine).join('\n\n')).catch(() => undefined);
  };

  const q = searchTerm.trim();
  const historical = !live;

  return (
    <section
      className="dest-scroll transcript-dest"
      aria-labelledby="transcript-title"
      ref={regionRef}
      onScroll={handleRegionScroll}
    >
      <header className="transcript__header">
        <div className="transcript__heading">
          <h2 id="transcript-title">Transcript</h2>
          <span className="transcript__count">
            {events.length} public entries · chronological
          </span>
        </div>
        <Toolbar>
          <div className="transcript__search" role="search">
            <Search size={14} className="transcript__search-icon" />
            <input
              type="search"
              className="transcript__search-input"
              placeholder="Search transcript"
              aria-label="Search transcript"
              value={searchTerm}
              onChange={(event) => setSearchTerm(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  runSearch();
                }
              }}
            />
          </div>
          <button
            type="button"
            className="btn btn--ghost"
            aria-pressed={showTimes}
            aria-label="Toggle timestamps"
            title="Toggle timestamps"
            onClick={() => onShowTimes(!showTimes)}
          >
            <Clock3 size={14} />Times
          </button>
          <button
            type="button"
            className="btn btn--ghost"
            aria-pressed={showAnnotations}
            aria-label="Toggle annotations"
            title="Toggle annotations"
            onClick={() => onShowAnnotations(!showAnnotations)}
          >
            <TriangleAlert size={14} />Annotations
          </button>
          {live ? (
            <button
              type="button"
              className="btn btn--ghost"
              aria-pressed={autoFollow}
              aria-label={autoFollow ? 'Pause following' : 'Follow live'}
              title={autoFollow ? 'Pause following' : 'Follow live'}
              onClick={() => onAutoFollow(!autoFollow)}
            >
              <ArrowDownToLine size={14} />Follow
            </button>
          ) : (
            <button type="button" className="btn btn--ghost" onClick={onJumpLatest} title="Jump to latest">
              <ArrowDownToLine size={14} />Jump to latest
            </button>
          )}
          <Menu
            label="More"
            icon={<EllipsisVertical size={14} />}
            items={[
              { label: 'Copy transcript', icon: <Clipboard size={14} />, disabled: events.length === 0, onClick: copyTranscript },
            ]}
          />
        </Toolbar>
      </header>
      <div className="transcript__list" onKeyDown={handleListKeyDown}>
        {events.length === 0 ? (
          <EmptyState
            icon={<MessageSquareText size={20} />}
            title="No public statements are committed."
            text="The transcript opens as soon as the first public event commits."
          />
        ) : (
          events.map((event, index) => {
            const actor = entryActor(event, delegates);
            const label = eventLabel(event.type);
            const body = entryBody(event);
            const step = stepFromId(event.stepId);
            const variant = entryVariant(event.type);
            const annot = showAnnotations ? annotationFor(event) : undefined;
            const cursor = cursorIndex !== undefined && index === cursorIndex;
            const future = cursorIndex !== undefined && index > cursorIndex;
            const emphasis = variant === 'speech' || variant === 'motion' || annot?.warning === true;
            const rowClass = [
              'transcript-row',
              emphasis ? 'transcript-row--emphasis' : '',
              annot?.warning ? 'transcript-row--warning' : '',
              cursor ? 'is-cursor' : '',
              future ? 'is-future' : '',
              flashNew && index === events.length - 1 ? 'is-new' : '',
              highlightIndex === index ? 'is-highlight' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <article
                key={event.id}
                role="button"
                tabIndex={focusedIndex === index ? 0 : -1}
                aria-label={`Step ${step}: ${actor} — ${label}`}
                className={rowClass}
                onClick={() => selectEntry(event, index)}
                ref={(el) => {
                  entryRefs.current[index] = el;
                }}
              >
                <span className="transcript-row__seq">#{event.publicSeq ?? event.eventSeq}</span>
                <span className="transcript-row__actor">{q ? highlight(actor, q) : actor}</span>
                <div className="transcript-row__content">
                  <div className="transcript-row__title">
                    {future ? <span className="transcript-row__future">Future</span> : null}
                    {q ? highlight(label, q) : label}
                  </div>
                  {body ? (
                    <div className="transcript-row__text">{q ? highlight(body, q) : body}</div>
                  ) : null}
                  {annot ? (
                    <div
                      className={`transcript-row__annot${annot.warning ? ' transcript-row__annot--warning' : ''}`}
                      title={event.type}
                    >
                      {annot.icon}
                      {annot.note}
                    </div>
                  ) : null}
                  {showTimes ? (
                    <div className="transcript-row__meta">
                      Step {step} · {formatTime(event.createdAt)}
                    </div>
                  ) : null}
                </div>
              </article>
            );
          })
        )}
      </div>
      {live && !autoFollow ? (
        <div className="transcript__float">
          <button type="button" className="btn btn--sm transcript__jump" onClick={onJumpLatest}>
            <ArrowDownToLine size={14} />Jump to latest
          </button>
        </div>
      ) : null}
    </section>
  );
}
