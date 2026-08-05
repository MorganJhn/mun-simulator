import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import {
  ArrowDown,
  ArrowDownToLine,
  Clipboard,
  Clock3,
  Copy,
  EllipsisVertical,
  MessageSquareText,
  MicOff,
  Scissors,
  Search,
  TriangleAlert,
} from 'lucide-react';
import type { Delegate, TraceEvent } from '../types.js';
import { copyText, formatTime, stepFromId } from '../lib.js';
import { actorLabel as displayActor, eventLabel, title } from '../present.js';
import { EmptyState, Menu } from './primitives.js';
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

type EntryBody = { head?: string; text: string };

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

function entryBody(event: TraceEvent, delegates: Delegate[]): EntryBody {
  const content = event.content ?? '';
  switch (event.type) {
    case 'speech.delivered':
      return { text: event.content };
    case 'chair.speech_cutoff':
      return { text: cutoffLine(content) };
    case 'chair.procedural_absence':
      return { text: 'Delegate marked absent' };
    case 'motion.submitted':
      return { head: `Motion — ${entryActor(event, delegates)}`, text: content };
    case 'vote.cast':
      return { head: 'Vote cast', text: voteWord(content) };
    case 'chair.ballot_result':
      return { head: 'Ballot result', text: content };
    case 'chair.ballot_opened':
      return { head: 'Ballot opened', text: content };
    case 'chair.speaker_recognized':
      return { head: `Speaker recognized — ${entryActor(event, delegates)}`, text: content };
    case 'chair.caucus_opened':
      return { head: 'Caucus opened', text: content };
    case 'chair.caucus_closed':
      return { head: 'Caucus closed', text: content };
    case 'run.completed':
      return { head: 'Run completed', text: content };
    default:
      return { head: eventLabel(event.type) ?? title(event.type), text: content };
  }
}

/** Procedural annotation appended under an entry when annotations are shown. */
function annotationFor(event: TraceEvent): { icon: ReactNode; note: string; warning: boolean } {
  switch (event.type) {
    case 'chair.speech_cutoff':
      return { icon: <Scissors size={12} />, note: 'Chair cutoff recorded', warning: true };
    case 'chair.procedural_absence':
      return { icon: <MicOff size={12} />, note: 'Delegate marked absent', warning: true };
    case 'chair.motion_rejected':
      return { icon: <TriangleAlert size={12} />, note: 'Motion ruled out of order', warning: true };
    case 'motion.no_action':
      return { icon: <TriangleAlert size={12} />, note: 'No action taken on motion', warning: true };
    default:
      return { icon: <TriangleAlert size={12} />, note: `Step ${stepFromId(event.stepId)}`, warning: false };
  }
}

/** Split text on (case-insensitive) term and wrap hits in a highlight span. Safe, no HTML. */
function highlight(text: string, term: string): ReactNode {
  const q = term.trim();
  if (!q) return text;
  const parts = text.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'));
  return parts.map((part, i) =>
    part.toLowerCase() === q.toLowerCase() ? <mark className="tx-hit" key={i}>{part}</mark> : part,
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
  const listRef = useRef<HTMLDivElement>(null);
  const entryRefs = useRef<(HTMLElement | null)[]>([]);
  const prevLengthRef = useRef(events.length);
  const suppressScrollRef = useRef(false);

  const [focusedIndex, setFocusedIndex] = useState(0);
  const [flashNew, setFlashNew] = useState(false);
  const [hasNew, setHasNew] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [highlightIndex, setHighlightIndex] = useState<number | undefined>(undefined);

  const selectedIndex = useMemo<number | undefined>(() => {
    if (selectedStep === undefined) return undefined;
    return events.findIndex((event) => stepFromId(event.stepId) === selectedStep);
  }, [events, selectedStep]);

  const selectedEntry = selectedIndex !== undefined && selectedIndex >= 0 ? events[selectedIndex] : undefined;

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

  // Scroll the selected entry into view when it changes externally.
  useEffect(() => {
    if (selectedIndex === undefined || autoFollow) return;
    if (suppressScrollRef.current) {
      suppressScrollRef.current = false;
      return;
    }
    entryRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, autoFollow]);

  // Track growth once: flash the newest entry while following, else raise the float.
  useEffect(() => {
    const prev = prevLengthRef.current;
    prevLengthRef.current = events.length;
    if (events.length <= prev) return;
    if (autoFollow) {
      setFlashNew(true);
      const timer = window.setTimeout(() => setFlashNew(false), 200);
      return () => window.clearTimeout(timer);
    }
    setHasNew(true);
  }, [autoFollow, events.length]);

  // Follow the live edge: stick to the bottom on growth and when follow is enabled.
  useEffect(() => {
    if (!autoFollow) return;
    setHasNew(false);
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [autoFollow, events.length]);

  const handleListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    if (atBottom) setHasNew(false);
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
    const body = entryBody(event, delegates);
    const seq = String(event.publicSeq ?? event.eventSeq).padStart(2, '0');
    const prefix = body.head ? `${body.head}: ` : '';
    return `${seq} ${entryActor(event, delegates)} — ${prefix}${body.text}`;
  };

  const copyVisible = () => {
    if (events.length === 0) return;
    void copyText(events.map(entryLine).join('\n\n')).catch(() => undefined);
  };

  const copySelected = () => {
    if (!selectedEntry) return;
    void copyText(entryLine(selectedEntry)).catch(() => undefined);
  };

  const q = searchTerm.trim();
  const historical = !live;
  const selectedIdx = selectedIndex !== undefined ? selectedIndex : -1;

  return (
    <section className="dest-scroll transcript-dest" aria-labelledby="transcript-title">
      <header className="transcript__header">
        <div className="transcript__heading">
          <h2 id="transcript-title">Transcript</h2>
          <span className="transcript__count">
            {events.length} public entries · chronological
          </span>
        </div>
        <div className="transcript__toolbar">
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
              { label: 'Copy visible transcript', icon: <Clipboard size={14} />, disabled: events.length === 0, onClick: copyVisible },
              { label: 'Copy selected entry', icon: <Copy size={14} />, disabled: selectedEntry === undefined, onClick: copySelected },
              { label: showAnnotations ? 'Hide annotations' : 'Show annotations', onClick: () => onShowAnnotations(!showAnnotations) },
              { label: showTimes ? 'Hide timestamps' : 'Show timestamps', onClick: () => onShowTimes(!showTimes) },
            ]}
          />
        </div>
      </header>
      <div className="transcript__list" ref={listRef} onScroll={handleListScroll} onKeyDown={handleListKeyDown}>
        {events.length === 0 ? (
          <EmptyState
            icon={<MessageSquareText size={20} />}
            title="No public statements are committed."
            text="The transcript opens as soon as the first public event commits."
          />
        ) : (
          events.map((event, index) => {
            const body = entryBody(event, delegates);
            const actor = entryActor(event, delegates);
            const variant = entryVariant(event.type);
            const step = stepFromId(event.stepId);
            const compact = variant === 'absence' || variant === 'recognition';
            const selected = index === selectedIdx;
            const annot = showAnnotations ? annotationFor(event) : undefined;
            const past = historical && selectedStep !== undefined && step > selectedStep;
            const contentText = body.text ?? '';
            const headText = body.head ?? '';
            return (
              <article
                key={event.id}
                role="button"
                tabIndex={focusedIndex === index ? 0 : -1}
                aria-label={`Step ${step}: ${actor} — ${headText || eventLabel(event.type) || title(event.type)}`}
                className={`tx-entry tx-entry--${variant}${selected ? ' is-selected' : ''}${compact ? ' is-compact' : ''}${flashNew && index === events.length - 1 ? ' is-new' : ''}${past ? ' is-future' : ''}${highlightIndex === index ? ' is-highlight' : ''}`}
                onClick={() => selectEntry(event, index)}
                ref={(el) => {
                  entryRefs.current[index] = el;
                }}
              >
                <span className="tx-seq">{String(event.publicSeq ?? event.eventSeq).padStart(2, '0')}</span>
                <span className="tx-actor">{q ? highlight(actor, q) : actor}</span>
                <div className="tx-content">
                  {body.head ? (
                    <div className="tx-content__head">{q ? highlight(headText, q) : headText}</div>
                  ) : null}
                  {contentText ? (
                    <div className="tx-content__text">
                      {q ? highlight(contentText, q) : contentText}
                    </div>
                  ) : null}
                  {annot ? (
                    <div className={`tx-annot${annot.warning ? ' tx-annot--warning' : ''}`} title={event.type}>
                      {annot.icon}
                      {annot.note}
                    </div>
                  ) : null}
                </div>
                {showTimes ? (
                  <time className="tx-time" dateTime={event.createdAt}>
                    {formatTime(event.createdAt)}
                  </time>
                ) : null}
              </article>
            );
          })
        )}
      </div>
      {hasNew ? (
        <div className="tx-float">
          <button type="button" className="tx-follow" onClick={() => { setHasNew(false); onAutoFollow(true); }}>
            <ArrowDown size={14} />New entries
          </button>
        </div>
      ) : null}
    </section>
  );
}
