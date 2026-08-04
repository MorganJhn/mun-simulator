import { useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { AlertTriangle, Bot, ChevronDown, ChevronRight, Gavel, MessageSquareText, Radio, Vote } from 'lucide-react';
import type { ContextReading, Delegate, EventFilter, ResolutionStep, TraceEvent } from '../types.js';
import { compactId, eventMatchesFilter, formatTime, title } from '../lib.js';

const phaseGroups = [
  { label: 'Prepare', phases: ['preparation', 'preparation_finalization', 'conference_reset'] },
  { label: 'Motions', phases: ['motion_window', 'motion_validation', 'motion_ballot'] },
  { label: 'Caucus', phases: ['caucus_open', 'floor_window', 'speaker_recognition', 'speech', 'listener_batch', 'formal_point_window', 'point_response'] },
  { label: 'Close', phases: ['caucus_closed', 'run_complete'] },
];

export function PhaseProgress({ phase }: { phase: string | undefined }) {
  const activeIndex = phaseGroups.findIndex((group) => phase !== undefined && group.phases.includes(phase));
  return (
    <ol className="phase-progress" aria-label="Procedure progress">
      {phaseGroups.map((group, index) => (
        <li key={group.label} className={index < activeIndex ? 'is-complete' : index === activeIndex ? 'is-current' : ''}>
          <span>{index + 1}</span>
          <strong>{group.label}</strong>
        </li>
      ))}
    </ol>
  );
}

function phaseForStep(type: string): string {
  const norm = type.toLowerCase().replace(/[ _]/g, '.');
  if (norm.startsWith('preparation') || norm.startsWith('conference.')) return 'prepare';
  if (norm.startsWith('motion.')) return 'motions';
  if (norm.startsWith('caucus.open') || norm.startsWith('speaker.') || norm.startsWith('speech.') || norm.startsWith('listener.') || norm.startsWith('formal.') || norm.startsWith('point.')) return 'caucus';
  return 'close';
}

export function ProcedureTimeline({ steps, selectedStep, currentStep, eventCounts, onSelect }: {
  steps: ResolutionStep[];
  selectedStep?: number | undefined;
  currentStep: number;
  eventCounts?: Map<number, number>;
  onSelect: (step: number) => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const trackRef = useRef<HTMLDivElement>(null);
  if (steps.length === 0) {
    return <div className="timeline-empty"><span>0</span><p>The procedure has no committed steps.</p></div>;
  }
  const groups = phaseGroups.map((group) => ({ phase: group.label.toLowerCase(), label: group.label, steps: steps.filter((step) => phaseForStep(step.type) === group.label.toLowerCase()) })).filter((group) => group.steps.length > 0);
  const togglePhase = (phase: string) => setCollapsed((current) => ({ ...current, [phase]: !current[phase] }));
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const container = trackRef.current;
    if (!container) return;
    const items = Array.from(container.querySelectorAll<HTMLElement>('[data-timeline-nav]'));
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (event.key === 'ArrowRight') next = index < 0 ? 0 : Math.min(index + 1, items.length - 1);
    else if (event.key === 'ArrowLeft') next = index < 0 ? 0 : Math.max(index - 1, 0);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    const target = next >= 0 ? items[next] : undefined;
    if (target) {
      event.preventDefault();
      target.focus();
    }
  };
  return (
    <div className="procedure-timeline" aria-label="Committed step timeline" ref={trackRef} onKeyDown={onKeyDown}>
      <ol className="procedure-timeline__groups">
        {groups.map((group) => (
          <li key={group.phase} className={`phase-group${collapsed[group.phase] ? ' is-collapsed' : ''}`} data-phase={group.phase}>
            <button type="button" className="phase-group__header" data-timeline-nav aria-expanded={!collapsed[group.phase]} onClick={() => togglePhase(group.phase)} title={collapsed[group.phase] ? `Expand ${group.label}` : `Collapse ${group.label}`}>
              {collapsed[group.phase] ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
              <span className="phase-group__swatch" aria-hidden="true" />
              <strong>{group.label}</strong>
              <small>{group.steps[0]!.stepSeq}–{group.steps[group.steps.length - 1]!.stepSeq}</small>
            </button>
            {!collapsed[group.phase] ? (
              <ol className="phase-group__chips">
                {group.steps.map((step) => {
                  const selected = (selectedStep ?? currentStep) === step.stepSeq;
                  const count = eventCounts?.get(step.stepSeq) ?? 0;
                  return (
                    <li key={step.id}>
                      <button type="button" data-timeline-nav data-phase={phaseForStep(step.type)} aria-current={selected ? 'step' : undefined} onClick={() => onSelect(step.stepSeq)} title={`${step.type}: ${step.summary}${count > 1 ? ` (${count} events)` : ''}`}>
                        <span>{step.stepSeq}{count > 1 ? <em>{count}</em> : null}</span>
                        <small>{title(step.type)}</small>
                      </button>
                    </li>
                  );
                })}
              </ol>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function eventIcon(type: string) {
  if (/(ballot|vote)/.test(type)) return Vote;
  if (type.startsWith('chair.') || type.startsWith('motion.')) return Gavel;
  if (type.includes('speech') || type.includes('point')) return MessageSquareText;
  if (/(failed|error|absence|rejected)/.test(type)) return AlertTriangle;
  if (/(listener|session|preparation)/.test(type)) return Bot;
  return Radio;
}

export function EventRail({ events, delegates, filter, selectedStep, publicView, onFilter, onSelect }: {
  events: TraceEvent[];
  delegates: Delegate[];
  filter: EventFilter;
  selectedStep?: number | undefined;
  publicView: boolean;
  onFilter: (filter: EventFilter) => void;
  onSelect: (step: number) => void;
}) {
  const filters: EventFilter[] = publicView ? ['all', 'public', 'procedure', 'errors'] : ['all', 'public', 'procedure', 'agent', 'errors'];
  const actorName = (id: string | null) => id === null ? 'System' : delegates.find((delegate) => delegate.id === id)?.country ?? compactId(id);
  const visible = events.filter((event) => eventMatchesFilter(event, filter)).slice().reverse();
  const counts = filters.map((item) => ({ item, count: events.filter((event) => eventMatchesFilter(event, item)).length }));
  const listRef = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const list = listRef.current;
    if (!list) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>('.event-row'));
    if (rows.length === 0) return;
    const index = rows.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (event.key === 'ArrowDown') next = index < 0 ? 0 : Math.min(index + 1, rows.length - 1);
    else if (event.key === 'ArrowUp') next = index < 0 ? 0 : Math.max(index - 1, 0);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = rows.length - 1;
    const target = next >= 0 ? rows[next] : undefined;
    if (target) {
      event.preventDefault();
      target.focus();
    }
  };
  return (
    <>
      <div className="rail-summary" aria-label="Event category totals">
        {counts.map(({ item, count }) => <button type="button" key={item} aria-pressed={filter === item} onClick={() => onFilter(item)}><strong>{count}</strong><span>{item}</span></button>)}
      </div>
      <div className="event-list" aria-label="Event feed" ref={listRef} onKeyDown={onKeyDown}>
        {visible.length === 0 ? <div className="empty-state compact"><Radio size={18} /><p>No events match this view.</p></div> : visible.map((event) => {
          const Icon = eventIcon(event.type);
          const step = Number(event.stepId.slice(-6));
          return (
            <button type="button" className={`event-row${selectedStep === step ? ' is-selected' : ''}`} key={event.id} onClick={() => onSelect(step)}>
              <span className="event-row__icon"><Icon size={14} /></span>
              <span className="event-row__body">
                <span className="event-row__meta"><b>{actorName(event.actorId)}</b><time>{formatTime(event.createdAt)}</time></span>
                <strong>{title(event.type)}</strong>
                <p>{event.content}</p>
              </span>
              <span className="event-row__step">{String(step).padStart(2, '0')}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

export function ContextLoadChart({ readings, delegates, selectedDelegateId, onSelect }: {
  readings: ContextReading[];
  delegates: Delegate[];
  selectedDelegateId?: string | undefined;
  onSelect: (delegateId: string) => void;
}) {
  const latestByDelegate = new Map<string, ContextReading>();
  for (const reading of readings) latestByDelegate.set(reading.delegateId, reading);
  return (
    <div className="context-profile" aria-label="Delegate context utilization">
      <div className="context-profile__axis" aria-hidden="true"><span>0</span><span>70%</span><span>80%</span><span>90%</span><span>100%</span></div>
      {delegates.map((delegate) => {
        const reading = latestByDelegate.get(delegate.id);
        const tokens = reading?.estimatedTokens ?? 0;
        const percent = Math.min(100, (tokens / 300000) * 100);
        return (
          <button type="button" key={delegate.id} className={selectedDelegateId === delegate.id ? 'is-selected' : ''} onClick={() => onSelect(delegate.id)}>
            <span className="context-profile__name">{delegate.country}</span>
            <span className="context-profile__bar"><i style={{ '--context-width': `${percent}%` } as CSSProperties} /><b className="at-70" /><b className="at-80" /><b className="at-90" /></span>
            <span className="context-profile__value">{tokens.toLocaleString()}</span>
          </button>
        );
      })}
    </div>
  );
}
