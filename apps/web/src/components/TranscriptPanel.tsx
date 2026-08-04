import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import {
  ArrowDown,
  ArrowDownToLine,
  Clipboard,
  Clock3,
  Copy,
  EllipsisVertical,
  Hash,
  MessageSquareText,
  MicOff,
  Scissors,
  TriangleAlert,
} from 'lucide-react';
import type { Delegate, TraceEvent } from '../types.js';
import { copyText, formatTime, stepFromId, title } from '../lib.js';
import { EmptyState, Menu } from './primitives.js';

/** Human-readable labels (design doc §16). Internal keys never render as primary copy. */
const EVENT_LABELS: Record<string, string> = {
  'chair.ballot_opened': 'Ballot opened',
  'chair.ballot_result': 'Ballot result',
  'chair.caucus_closed': 'Caucus closed',
  'chair.caucus_opened': 'Caucus opened',
  'chair.fallback_caucus': 'Chair fallback caucus',
  'chair.motion_order': 'Motions ordered',
  'chair.motion_rejected': 'Motion rejected',
  'chair.point_answered': 'Point answered',
  'chair.point_ruled': 'Point ruled',
  'chair.procedural_absence': 'Procedural absence',
  'chair.speaker_recognized': 'Speaker recognized',
  'chair.speech_cutoff': 'Speech cut off',
  'listener_batch.completed': 'Listener batch completed',
  'motion.no_action': 'No action on motion',
  'motion.submitted': 'Motion submitted',
  'point.answered': 'Point answered',
  'point.raised': 'Point raised',
  'preparation.completed': 'Preparation completed',
  'research.updated': 'Research updated',
  'run.completed': 'Run completed',
  'session.compacted': 'Session compacted',
  'speech.delivered': 'Speech delivered',
  'vote.cast': 'Vote cast',
};

type EntryBody = { head?: string; text: string };

export type TranscriptPanelProps = {
  events: TraceEvent[];
  delegates: Delegate[];
  showTimes: boolean;
  showAnnotations: boolean;
  autoFollow: boolean;
  live: boolean;
  /** When true the panel keeps its own selection and never calls onSelectStep. */
  standalone?: boolean;
  /** Compact header labels for narrow hosts (inspector drawer). */
  compact?: boolean;
  selectedStep?: number | undefined;
  onSelectStep: (step: number) => void;
  onShowTimes: (value: boolean) => void;
  onShowAnnotations: (value: boolean) => void;
  onAutoFollow: (value: boolean) => void;
  onJumpLatest: () => void;
};

function actorLabel(event: TraceEvent, delegates: Delegate[]): string {
  if (!event.actorId) return 'Chair';
  return delegates.find((delegate) => delegate.id === event.actorId)?.country ?? 'Chair';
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
      return { head: `Motion — ${actorLabel(event, delegates)}`, text: content };
    case 'vote.cast':
      return { head: 'Vote cast', text: voteWord(content) };
    case 'chair.ballot_result':
      return { head: 'Ballot result', text: content };
    case 'chair.speaker_recognized':
      return { head: `Speaker recognized — ${actorLabel(event, delegates)}`, text: content };
    case 'run.completed':
      return { head: 'Run completed', text: content };
    default:
      return { head: EVENT_LABELS[event.type] ?? title(event.type), text: content };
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
      return { icon: <Hash size={12} />, note: `Step ${stepFromId(event.stepId)}`, warning: false };
  }
}

export function TranscriptPanel({
  events,
  delegates,
  showTimes,
  showAnnotations,
  autoFollow,
  live,
  standalone,
  compact,
  selectedStep,
  onSelectStep,
  onShowTimes,
  onShowAnnotations,
  onAutoFollow,
  onJumpLatest,
}: TranscriptPanelProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const entryRefs = useRef<(HTMLElement | null)[]>([]);
  const clickedRef = useRef<TraceEvent | null>(null);
  const prevLengthRef = useRef(events.length);

  const [focusedIndex, setFocusedIndex] = useState(0);
  const [flashNew, setFlashNew] = useState(false);
  const [hasNew, setHasNew] = useState(false);
  const [localStep, setLocalStep] = useState<number | undefined>(undefined);

  const selectedEntry = useMemo(() => {
    const effective = standalone ? localStep : selectedStep;
    if (effective === undefined) return undefined;
    const clicked = clickedRef.current;
    if (clicked && stepFromId(clicked.stepId) === effective) return clicked;
    return events.find((event) => stepFromId(event.stepId) === effective);
  }, [events, localStep, selectedStep, standalone]);

  // Keep the roving focus index inside the list when entries disappear.
  useEffect(() => {
    if (events.length === 0) return;
    setFocusedIndex((prev) => Math.min(prev, events.length - 1));
  }, [events.length]);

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
    clickedRef.current = event;
    setFocusedIndex(index);
    if (standalone) setLocalStep(stepFromId(event.stepId));
    else onSelectStep(stepFromId(event.stepId));
  };

  // Roving tabindex navigation. The handler lives on the list, so it only runs
  // while focus is inside the transcript entries.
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

  const entryLine = (event: TraceEvent): string => {
    const body = entryBody(event, delegates);
    const seq = String(event.publicSeq ?? event.eventSeq).padStart(2, '0');
    const prefix = body.head ? `${body.head}: ` : '';
    return `${seq} ${actorLabel(event, delegates)} — ${prefix}${body.text}`;
  };

  const copyVisible = () => {
    if (events.length === 0) return;
    void copyText(events.map(entryLine).join('\n\n')).catch(() => undefined);
  };

  const copySelected = () => {
    if (!selectedEntry) return;
    void copyText(entryLine(selectedEntry)).catch(() => undefined);
  };

  return (
    <section className="transcript" aria-labelledby="transcript-title" style={{ position: 'relative' }}>
      <header className="transcript__header">
        <h2 id="transcript-title">Transcript</h2>
        <span className="transcript__count">{events.length} entries</span>
        <button
          type="button"
          className="btn btn--ghost"
          aria-pressed={showTimes}
          aria-label="Toggle timestamps"
          title="Toggle timestamps"
          onClick={() => onShowTimes(!showTimes)}
        >
          <Clock3 size={14} />{compact ? null : 'Times'}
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
            <ArrowDownToLine size={14} />{compact ? null : 'Follow'}
          </button>
        ) : (
          <button type="button" className="btn btn--ghost" onClick={onJumpLatest} title="Jump to latest">
            <ArrowDownToLine size={14} />{compact ? null : 'Jump to latest'}
          </button>
        )}
        <Menu
          label="More"
          icon={<EllipsisVertical size={14} />}
          items={[
            { label: 'Copy visible transcript', icon: <Clipboard size={14} />, disabled: events.length === 0, onClick: copyVisible },
            { label: showAnnotations ? 'Hide annotations' : 'Show annotations', onClick: () => onShowAnnotations(!showAnnotations) },
            { label: showTimes ? 'Hide timestamps' : 'Show timestamps', onClick: () => onShowTimes(!showTimes) },
            { label: 'Copy selected entry', icon: <Copy size={14} />, disabled: selectedEntry === undefined, onClick: copySelected },
          ]}
        />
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
            const actor = actorLabel(event, delegates);
            const step = stepFromId(event.stepId);
            const selected = standalone ? (localStep !== undefined && step === localStep) : (selectedStep !== undefined && step === selectedStep);
            const annot = showAnnotations ? annotationFor(event) : undefined;
            return (
              <article
                key={event.id}
                role="button"
                tabIndex={focusedIndex === index ? 0 : -1}
                aria-label={`Step ${step}: ${actor} — ${body.head ?? EVENT_LABELS[event.type] ?? title(event.type)}`}
                className={`tx-entry${selected ? ' is-selected' : ''}${flashNew && index === events.length - 1 ? ' is-new' : ''}`}
                onClick={() => selectEntry(event, index)}
                ref={(el) => {
                  entryRefs.current[index] = el;
                }}
              >
                <div className="tx-meta">
                  <span className="tx-meta__seq">{String(event.publicSeq ?? event.eventSeq).padStart(2, '0')}</span>
                  <span className="tx-meta__actor">{actor}</span>
                  {showTimes ? (
                    <time className="tx-meta__time" dateTime={event.createdAt}>
                      {formatTime(event.createdAt)}
                    </time>
                  ) : null}
                </div>
                <div className="tx-content">
                  {body.head ? <div className="tx-content__head">{body.head}</div> : null}
                  {body.text ? <div className="tx-content__text">{body.text}</div> : null}
                  {annot ? (
                    <div className={`tx-annot${annot.warning ? ' tx-annot--warning' : ''}`} title={event.type}>
                      {annot.icon}
                      {annot.note}
                    </div>
                  ) : null}
                </div>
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
