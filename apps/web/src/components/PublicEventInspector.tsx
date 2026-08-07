import { X } from 'lucide-react';
import type { Delegate, TraceEvent } from '../types.js';
import { formatClock } from '../lib.js';
import { eventLabel, title } from '../present.js';
import { FlagAvatar } from './workspace/ProceedingsStream.js';
import '../styles/workspace.css';

export type PublicEventInspectorProps = {
  event: TraceEvent;
  delegates: Delegate[];
  onClose: () => void;
  overlay?: boolean;
};

/**
 * Public-event detail panel (spec §49): opens in Public View for committed
 * public events such as motions, votes, and speech transcripts. Uses only
 * committed public data; never private traces.
 */
export function PublicEventInspector({ event, delegates, onClose, overlay = false }: PublicEventInspectorProps) {
  const delegate = delegates.find((item) => item.id === event.actorId);
  const country = delegate?.country ?? 'Chair';
  const kind = event.type === 'speech.delivered' ? 'Speech transcript' : event.type === 'motion.submitted' ? 'Motion record' : event.type === 'vote.cast' ? 'Vote record' : event.type === 'point.raised' || event.type === 'point.answered' ? 'Point record' : 'Public record';

  return (
    <section className="inspector" aria-label="Public event inspector">
      {!overlay ? (
        <header className="inspector__header">
          <span className="inspector__eyebrow">SELECTED PUBLIC EVENT</span>
          <button type="button" className="btn btn--icon" aria-label="Close inspector" onClick={onClose}><X size={16} /></button>
        </header>
      ) : null}

      <div className="inspector__summary">
        <FlagAvatar country={country} size={28} />
        <div className="inspector__summary-main">
          <span className="inspector__country">{country}</span>
          <span className="inspector__title">{eventLabel(event.type)}</span>
        </div>
      </div>
      <p className="inspector__meta mono">
        {kind} · Committed {formatClock(event.createdAt)} · Step {stepOf(event)}
      </p>

      <div className="inspector__body">
        <div className="public-event__content">{(event.content ?? '').split('\n\n').map((paragraph, index) => <p key={index}>{paragraph}</p>)}</div>
        <dl className="public-event__meta">
          <div><dt>Type</dt><dd className="mono">{event.type}</dd></div>
          <div><dt>Visibility</dt><dd>{title(event.visibility)}</dd></div>
          {event.actorId ? <div><dt>Delegate</dt><dd>{country}</dd></div> : null}
        </dl>
      </div>
    </section>
  );
}

function stepOf(event: TraceEvent): string {
  const match = /_step_(\d{6})|_evt_(\d{6})/.exec(event.stepId);
  if (match?.[1]) return String(Number(match[1]));
  if (match?.[2]) return String(Number(match[2]));
  return String(event.stepId.slice(-6)) || '—';
}
