import { useMemo } from 'react';
import { Download, Gavel, ListChecks, MicOff, Plus, ScrollText, Wrench } from 'lucide-react';
import type { ReactNode } from 'react';
import type {
  Delegate,
  Invocation,
  InvocationTrace,
  ProceduralState,
  ResolutionStep,
  Run,
  TraceEvent,
} from '../types.js';
import { compactId, formatTime, stepFromId } from '../lib.js';
import {
  actorLabel,
  eventLabel,
  phaseLabel,
  statusTone,
  title,
} from '../present.js';
import { Badge, DefinitionList, EmptyState, Metric, Section, StatusIndicator, Surface, Tip } from './primitives.js';
import '../styles/committee.css';

export type CommitteePanelProps = {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  events: TraceEvent[];
  traces: InvocationTrace[];
  invocations: Invocation[];
  selectedStep?: ResolutionStep | undefined;
  historicalStep?: number | undefined;
  live: boolean;
  displayedStep: number;
  latestStep: number;
  omniscient: boolean;
  pending?: string | undefined;
  onReadInTranscript: (eventId: string) => void;
  onOpenEvent: (step: number) => void;
  onInspectCalls: () => void;
  onInspectState: () => void;
  onExport: () => void;
  onCreateRun: () => void;
};

/**
 * Phase-aware procedural surface (Sol directive §8). The Committee is the
 * procedural surface: every state renders engine meaning (phase headline,
 * support line, actions) without depending on provider-call presence. Provider
 * invocations are evidence, never the headline.
 */
export function CommitteePanel(props: CommitteePanelProps) {
  const { run, state, delegates, events, traces, invocations, selectedStep, historicalStep, live, displayedStep, latestStep, omniscient, pending, onReadInTranscript, onOpenEvent, onInspectCalls, onInspectState, onExport, onCreateRun } = props;

  const ev = useMemo(() => buildEventFacts(events), [events]);
  const inv = useMemo(() => buildInvocationFacts(invocations), [invocations]);

  if (!run) {
    return (
      <section className="dest-scroll committee" aria-label="Committee">
        <h1 className="sr-only">Committee</h1>
        <div className="committee__inner">
          <EmptyState
            icon={<Gavel size={22} />}
            title="No active committee"
            text="Create or open a run from the Runs page."
            action={
              <button type="button" className="btn btn--primary" onClick={onCreateRun}>
                <Plus size={15} />Create a run
              </button>
            }
          />
        </div>
      </section>
    );
  }

  const phase = resolveCommitteePhase(run, state, pending, events);

  return (
    <section className="dest-scroll committee" aria-label="Committee">
      <h1 className="sr-only">Committee</h1>
      <div className="committee__inner">
        {historicalStep !== undefined ? (
          <SelectedEventView
            events={events}
            traces={traces}
            delegates={delegates}
            state={state}
            step={historicalStep}
            latestStep={latestStep}
            live={live}
            omniscient={omniscient}
            onReadInTranscript={onReadInTranscript}
            onInspectCalls={onInspectCalls}
            onInspectState={onInspectState}
            onExport={onExport}
          />
        ) : (
          <PhaseView
            phase={phase}
            run={run}
            state={state}
            delegates={delegates}
            events={events}
            traces={traces}
            inv={inv}
            ev={ev}
            selectedStep={selectedStep}
            displayedStep={displayedStep}
            latestStep={latestStep}
            live={live}
            omniscient={omniscient}
            onReadInTranscript={onReadInTranscript}
            onOpenEvent={onOpenEvent}
            onInspectCalls={onInspectCalls}
            onInspectState={onInspectState}
            onExport={onExport}
          />
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Phase resolution (pure engine facts; directive §8, §17.2)
// ---------------------------------------------------------------------------

export type CommitteePhase =
  | 'preparation'
  | 'motion_collecting'
  | 'motion_revealed'
  | 'ballot'
  | 'floor_requests'
  | 'recognition'
  | 'speech'
  | 'listener_batch'
  | 'caucus'
  | 'paused'
  | 'pausing'
  | 'failed'
  | 'compaction'
  | 'complete'
  | 'empty';

const CAUCUS_GROUP_PHASES: Readonly<Record<string, true>> = {
  caucus_open: true,
  floor_window: true,
  speaker_recognition: true,
  speech: true,
  listener_batch: true,
  formal_point_window: true,
  point_response: true,
  caucus_closed: true,
};

/** Engine session ids look like `ses_<delegateId>_conference_<generation>`. */
const SESSION_GENERATION_PATTERN = /^ses_(.+)_conference_(\d+)$/;

/**
 * Pure variant resolution from engine facts — never from event-string
 * inference. Historical snapshots are handled by the selected-event view; this
 * resolution drives the live phase surface. `session.compacted` is a SYSTEM
 * event so it never appears in the public-only list; the events fallback is
 * defensive for omniscient event sets.
 */
export function resolveCommitteePhase(
  run: Run | undefined,
  state: ProceduralState | undefined,
  pending: string | undefined,
  events: TraceEvent[],
): CommitteePhase {
  if (!run) return 'empty';
  if (run.status === 'completed') return 'complete';
  if (run.status === 'failed') return 'failed';
  if (run.status === 'paused') return pending === 'pause' ? 'pausing' : 'paused';
  const newestEvent = events.length > 0 ? events[events.length - 1] : undefined;
  if (newestEvent?.type === 'session.compacted' && CAUCUS_GROUP_PHASES[run.phase] === true) return 'compaction';
  switch (run.phase) {
    case 'preparation':
    case 'conference_reset':
      return 'preparation';
    case 'motion_window':
      return 'motion_collecting';
    case 'motion_validation':
      return 'motion_revealed';
    case 'motion_ballot':
      return 'ballot';
    case 'caucus_open':
    case 'floor_window':
      return state?.currentSpeaker ? 'recognition' : 'floor_requests';
    case 'speaker_recognition':
      return 'recognition';
    case 'speech':
      return 'speech';
    case 'listener_batch':
      return 'listener_batch';
    case 'formal_point_window':
    case 'point_response':
      return 'caucus';
    default:
      return 'caucus';
  }
}

const EYEBROW: Record<CommitteePhase, string> = {
  preparation: 'Preparation',
  motion_collecting: 'Collecting motions',
  motion_revealed: 'Collecting motions',
  ballot: 'Ballot',
  floor_requests: 'Floor requests',
  recognition: 'Recognition',
  speech: 'Speech',
  listener_batch: 'Listeners',
  caucus: 'Caucus',
  paused: 'Paused',
  pausing: 'Pausing',
  failed: 'Failed',
  compaction: 'Compaction',
  complete: 'Complete',
  empty: '',
};

function plural(count: number, singular: string, other: string): string {
  return `${count} ${count === 1 ? singular : other}`;
}

function delegateCountry(delegates: Delegate[], id: string | null | undefined): string {
  if (!id) return '—';
  return delegates.find((delegate) => delegate.id === id)?.country ?? id;
}

function payloadNumber(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  return typeof value === 'number' ? value : undefined;
}

function payloadString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' ? value : undefined;
}

function payloadArray(payload: Record<string, unknown>, key: string): string[] | undefined {
  const value = payload[key];
  return Array.isArray(value) ? (value.filter((item): item is string => typeof item === 'string')) : undefined;
}

/** Speech text: the last `speech.delivered` event at or before a step. */
function speechAtOrBefore(events: TraceEvent[], step: number): TraceEvent | undefined {
  let found: TraceEvent | undefined;
  for (const event of events) {
    if (event.type === 'speech.delivered' && stepFromId(event.stepId) <= step) found = event;
  }
  return found;
}

/** Newest public event at or before a step (the "latest public record"). */
function newestPublicAtOrBefore(events: TraceEvent[], step: number): TraceEvent | undefined {
  let found: TraceEvent | undefined;
  for (const event of events) {
    if (event.visibility === 'public' && stepFromId(event.stepId) <= step) found = event;
  }
  return found;
}

/** Newest event whose step is exactly `step` (selected-event composition §8.5). */
function newestEventAtStep(events: TraceEvent[], step: number): TraceEvent | undefined {
  let found: TraceEvent | undefined;
  for (const event of events) {
    if (stepFromId(event.stepId) === step) found = event;
  }
  return found;
}

/** Traces committed at a step (related evidence). */
function tracesAtStep(traces: InvocationTrace[], step: number): InvocationTrace[] {
  return traces.filter((trace) => trace.stepSeq === step);
}

type EventFacts = {
  speechEvent: TraceEvent | undefined;
  ballotResultEvent: TraceEvent | undefined;
  compactEvent: TraceEvent | undefined;
  speechCount: number;
  motionCount: number;
};

function buildEventFacts(events: TraceEvent[]): EventFacts {
  let speechEvent: TraceEvent | undefined;
  let ballotResultEvent: TraceEvent | undefined;
  let compactEvent: TraceEvent | undefined;
  let speechCount = 0;
  let motionCount = 0;
  for (const event of events) {
    if (event.type === 'motion.submitted') motionCount += 1;
    else if (event.type === 'speech.delivered') {
      speechEvent = event;
      speechCount += 1;
    } else if (event.type === 'chair.ballot_result') ballotResultEvent = event;
    else if (event.type === 'session.compacted') compactEvent = event;
  }
  return { speechEvent, ballotResultEvent, compactEvent, speechCount, motionCount };
}

type InvocationFacts = {
  motionSettled: Set<string>;
  floorRequested: Set<string>;
  listenDone: Set<string>;
  listenRunning: Set<string>;
  listenFailed: Set<string>;
  votesCast: Set<string>;
  failedCount: number;
};

function buildInvocationFacts(invocations: Invocation[]): InvocationFacts {
  const motionSettled = new Set<string>();
  const floorRequested = new Set<string>();
  const listenDone = new Set<string>();
  const listenRunning = new Set<string>();
  const listenFailed = new Set<string>();
  const votesCast = new Set<string>();
  let failedCount = 0;
  for (const item of invocations) {
    if (item.status === 'failed') failedCount += 1;
    switch (item.reason) {
      case 'motion_intent':
        if (item.status === 'validated') motionSettled.add(item.delegate_id);
        break;
      case 'floor_intent':
        if (item.status === 'validated') floorRequested.add(item.delegate_id);
        break;
      case 'procedural_vote':
        if (item.status === 'validated' || item.status === 'completed') votesCast.add(item.delegate_id);
        break;
      case 'listen_to_utterance':
        if (item.status === 'failed') listenFailed.add(item.delegate_id);
        else if (item.status === 'running') listenRunning.add(item.delegate_id);
        else if (item.status === 'validated' || item.status === 'completed') listenDone.add(item.delegate_id);
        break;
      default:
        break;
    }
  }
  return { motionSettled, floorRequested, listenDone, listenRunning, listenFailed, votesCast, failedCount };
}

// ---------------------------------------------------------------------------
// Phase surface (§8.3 / §8.4)
// ---------------------------------------------------------------------------

function PhaseView(props: {
  phase: CommitteePhase;
  run: Run;
  state: ProceduralState | undefined;
  delegates: Delegate[];
  events: TraceEvent[];
  traces: InvocationTrace[];
  inv: InvocationFacts;
  ev: EventFacts;
  selectedStep: ResolutionStep | undefined;
  displayedStep: number;
  latestStep: number;
  live: boolean;
  omniscient: boolean;
  onReadInTranscript: (eventId: string) => void;
  onOpenEvent: (step: number) => void;
  onInspectCalls: () => void;
  onInspectState: () => void;
  onExport: () => void;
}) {
  const { phase, run, state, delegates, events, traces, inv, ev, displayedStep, latestStep, live, omniscient, onReadInTranscript, onOpenEvent, onInspectCalls, onInspectState, onExport } = props;

  const motion = state?.selectedMotion;
  const speakerId = state?.currentSpeaker ?? state?.priorSpeaker ?? undefined;
  const speakerCountry = speakerId ? delegateCountry(delegates, speakerId) : '—';

  let headline = '';
  let support: string | undefined;
  let metaRight: string | undefined;
  let body: ReactNode = null;
  let actions: ReactNode = null;

  switch (phase) {
    case 'preparation': {
      const prepared = state?.prepared ?? [];
      const preparedCount = delegates.filter((delegate) => prepared.includes(delegate.id)).length;
      headline = 'Delegates are building research banks';
      support = `${preparedCount} of ${delegates.length} ${delegates.length === 1 ? 'delegate has' : 'delegates have'} completed preparation.`;
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      body = <PreparationBody delegates={delegates} state={state} />;
      break;
    }
    case 'motion_collecting': {
      const settled = inv.motionSettled.size;
      headline = 'Collecting motions';
      support = omniscient
        ? `${settled} of ${delegates.length} delegates settled · proposals remain hidden until the window commits.`
        : 'Motion attempts remain hidden until the window commits.';
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      if (omniscient) {
        body = (
          <Surface className="committee__block">
            <MotionCollectionBody delegates={delegates} inv={inv} />
          </Surface>
        );
      }
      break;
    }
    case 'motion_revealed': {
      headline = 'Motions ordered for ballot';
      const fallback = motion?.fallback === true;
      support = fallback
        ? 'The Chair fell back to the procedural default after the motion window closed.'
        : motion
          ? `Voting order is committed · ${motion.speakerSeconds}s speaker slots · ${motion.totalSeconds}s caucus.`
          : 'Voting order is committed.';
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      const orderingEvent = lastEventOfType(events, 'motion.ordered', 'caucus.fallback');
      body = (
        <Surface className="committee__block">
          <DefinitionList
            items={[
              { term: 'Motion', detail: motion?.topic ?? 'Procedural default', wide: true },
              ...(motion?.speakerSeconds !== undefined ? [{ term: 'Speaker slot', detail: `${motion.speakerSeconds}s` }] : []),
              ...(motion?.totalSeconds !== undefined ? [{ term: 'Caucus duration', detail: `${motion.totalSeconds}s` }] : []),
              { term: 'Fallback', detail: fallback ? 'Yes — procedural default' : 'No — delegate proposal' },
            ]}
          />
        </Surface>
      );
      actions = orderingEvent ? (
        <button type="button" className="btn" onClick={() => onReadInTranscript(orderingEvent.id)}>
          <ScrollText size={15} />View the ordering in Transcript
        </button>
      ) : null;
      break;
    }
    case 'ballot': {
      const resultEvent = ev.ballotResultEvent;
      const resultFailed = resultEvent !== undefined && /fails/i.test(resultEvent.content);
      headline = motion?.topic ?? 'Procedural ballot';
      support = resultEvent
        ? resultFailed
          ? `Ballot failed: ${resultEvent.content}`
          : `Ballot passed: ${resultEvent.content}`
        : `${motion?.totalSeconds ?? '—'}s moderated caucus · ${motion?.speakerSeconds ?? '—'}s per speaker · majority vote`;
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      body = <BallotBody delegates={delegates} state={state} inv={inv} resultEvent={resultEvent} omniscient={omniscient} />;
      break;
    }
    case 'floor_requests': {
      const requested = inv.floorRequested.size;
      headline = 'Collecting floor requests';
      support = omniscient
        ? `${requested} of ${delegates.length} ${delegates.length === 1 ? 'delegate has' : 'delegates have'} requested the floor.`
        : 'Waiting for floor requests.';
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      break;
    }
    case 'recognition': {
      const seconds = motion?.speakerSeconds;
      headline = speakerCountry === '—' ? 'A delegate has the floor' : `${speakerCountry} has the floor`;
      support =
        seconds !== undefined
          ? `The Chair recognized the delegate for a ${seconds}s speech slot.`
          : 'The Chair recognized the delegate for a speech slot.';
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      break;
    }
    case 'speech': {
      const speechEvent = speechAtOrBefore(events, displayedStep);
      const seconds = motion?.speakerSeconds;
      headline = speakerCountry === '—' ? 'A delegate is speaking' : speakerCountry;
      support = seconds !== undefined ? `${seconds}s speech slot` : 'Speech slot';
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      body = (
        <SpeechBody
          speechEvent={speechEvent}
          delegates={delegates}
          speakerCountry={speakerCountry}
          onReadInTranscript={onReadInTranscript}
        />
      );
      break;
    }
    case 'listener_batch': {
      const sourceSpeech = speechAtOrBefore(events, displayedStep);
      const totalListeners = Math.max(0, delegates.length - 1);
      headline = speakerCountry === '—' ? 'Delegates are processing the speech' : `Delegates are processing ${speakerCountry}'s speech`;
      support = omniscient
        ? `${inv.listenDone.size} of ${totalListeners} ${totalListeners === 1 ? 'delegate' : 'delegates'} complete.`
        : 'The listener batch is running.';
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      body = <ListenerBody delegates={delegates} sourceSpeech={sourceSpeech} inv={inv} omniscient={omniscient} speakerCountry={speakerCountry} />;
      break;
    }
    case 'caucus': {
      const point = state?.pendingPoint;
      headline = title(run.phase);
      support = point
        ? `A point of ${title(point.pointType)} is pending from ${delegateCountry(delegates, point.delegateId)}.`
        : `The caucus is in ${title(run.phase)}.`;
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      break;
    }
    case 'paused': {
      headline = 'The run is ready for the next observer command';
      support = `Last committed step: ${displayedStep} · ${phaseLabel(run.phase)}`;
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      break;
    }
    case 'pausing': {
      headline = 'Pausing after the current step';
      support = 'The run will pause once the current step is committed.';
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      break;
    }
    case 'failed': {
      headline = `The run failed at committed step ${run.stepSeq}`;
      support = 'The run can be resumed from the last safe step.';
      metaRight = `Step ${run.stepSeq}`;
      actions = (
        <>
          <button type="button" className="btn" onClick={onInspectCalls}>Inspect error</button>
          <ActionButton label="Export diagnostics" icon={<Download size={15} />} live={live} onAction={onExport} />
        </>
      );
      break;
    }
    case 'compaction': {
      const compactEvent = ev.compactEvent;
      headline = 'Session compacted';
      const affected = compactAffected(compactEvent, delegates);
      const generation = compactGeneration(compactEvent);
      const briefLength = compactEvent ? payloadNumber(compactEvent.payload, 'briefLength') : undefined;
      support = compactEvent
        ? `${affected} received a compacted conference session.${generation ? ` Session ${compactId(generation.old)} was replaced.` : ''} Authoritative memories remain preserved.`
        : 'A delegate received a compacted conference session. Authoritative memories remain preserved.';
      metaRight = `Step ${displayedStep} of ${latestStep}`;
      body = (
        <CompactionBody
          compactEvent={compactEvent}
          affected={affected}
          generation={generation}
          briefLength={briefLength}
          traces={traces}
          onInspectState={onInspectState}
        />
      );
      break;
    }
    case 'complete': {
      const speechCount = ev.speechCount;
      const motionCount = ev.motionCount;
      const failedCount = omniscient ? inv.failedCount : 0;
      headline = 'Moderated caucus concluded';
      support = `${plural(run.stepSeq, 'committed step', 'committed steps')} · ${plural(speechCount, 'speech', 'speeches')} · ${plural(motionCount, 'motion', 'motions')} · ${plural(failedCount, 'unresolved error', 'unresolved errors')}`;
      const finalPublic = newestPublicAtOrBefore(events, displayedStep);
      actions = (
        <>
          {finalPublic ? (
            <button type="button" className="btn" onClick={() => onReadInTranscript(finalPublic.id)}>
              <ScrollText size={15} />View final transcript
            </button>
          ) : null}
          <button type="button" className="btn" onClick={onInspectState}>Open run summary</button>
          <ActionButton label="Export trace" icon={<Download size={15} />} live={live} onAction={onExport} />
        </>
      );
      body = finalPublic ? (
        <Surface className="committee__block">
          <PublicEntry event={finalPublic} delegates={delegates} />
        </Surface>
      ) : null;
      break;
    }
    case 'empty':
      break;
  }

  const excerpt = newestPublicAtOrBefore(events, displayedStep);

  return (
    <div className="committee__surface">
      <header className="committee__head">
        <div className="committee__head-main">
          <span className="committee__eyebrow">{EYEBROW[phase]}</span>
          <h2 className="committee__headline">{headline}</h2>
          {support ? <p className="committee__support">{support}</p> : null}
        </div>
        {metaRight ? <div className="committee__head-right"><span className="committee__clock">{metaRight}</span></div> : null}
        {actions ? <div className="committee__actions">{actions}</div> : null}
      </header>
      {excerpt && !(phase === 'complete' && live) ? (
        <section className="committee__excerpt" aria-label="Latest public record">
          <div className="committee__excerpt-head">
            <span className="committee__excerpt-label">Latest public record</span>
            <button type="button" className="committee__excerpt-open" onClick={() => onOpenEvent(stepFromId(excerpt.stepId))}>
              Open step {stepFromId(excerpt.stepId)}
            </button>
          </div>
          <PublicEntry event={excerpt} delegates={delegates} />
        </section>
      ) : null}
      {body ? <div className="committee__body">{body}</div> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Phase bodies
// ---------------------------------------------------------------------------

function PreparationBody(props: { delegates: Delegate[]; state: ProceduralState | undefined }) {
  const { delegates, state } = props;
  const prepared = state?.prepared ?? [];
  const sourceReads = state?.preparationSourceReads ?? {};
  const continuations = state?.preparationContinuations ?? {};
  const totalReads = Object.values(sourceReads).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
  const totalContinuations = Object.values(continuations).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
  const retries = delegates.filter((delegate) => {
    const count = continuations[delegate.id];
    return typeof count === 'number' && count > 0;
  }).length;

  return (
    <>
      <div className="committee__metrics">
        <Metric label="Delegates prepared" value={`${prepared.length} of ${delegates.length}`} />
        <Metric label="Source reads" value={totalReads.toLocaleString()} />
        <Metric label="Research continuations" value={totalContinuations.toLocaleString()} />
        <Metric label="Delegates on continuation" value={String(retries)} tone={retries > 0 ? 'warning' : 'neutral'} />
      </div>
      <Surface className="committee__block">
        <DefinitionList
          items={delegates.map((delegate) => ({
            term: delegate.country,
            detail: <StatusIndicator tone={statusTone(preparedStatus(delegate.id, prepared, state))} label={preparedLabel(delegate.id, prepared, state)} />,
          }))}
        />
      </Surface>
    </>
  );
}

function preparedStatus(delegateId: string, prepared: string[], state: ProceduralState | undefined): string {
  if (prepared.includes(delegateId)) return 'prepared';
  const reads = state?.preparationSourceReads?.[delegateId];
  const cont = state?.preparationContinuations?.[delegateId];
  if (typeof reads === 'number' || typeof cont === 'number') return 'preparing';
  return 'created';
}

function preparedLabel(delegateId: string, prepared: string[], state: ProceduralState | undefined): string {
  if (prepared.includes(delegateId)) return 'Prepared';
  const reads = state?.preparationSourceReads?.[delegateId];
  const cont = state?.preparationContinuations?.[delegateId];
  const parts: string[] = [];
  if (typeof reads === 'number' && reads > 0) parts.push(`${reads} source reads`);
  if (typeof cont === 'number' && cont > 0) parts.push(`${cont} continuations`);
  return parts.length > 0 ? `Preparing · ${parts.join(' · ')}` : 'Preparing';
}

function MotionCollectionBody(props: { delegates: Delegate[]; inv: InvocationFacts }) {
  const { delegates, inv } = props;
  const pending = delegates.filter((delegate) => inv.motionSettled.has(delegate.id));
  return (
    <DefinitionList
      items={[
        { term: 'Settled', detail: `${inv.motionSettled.size} of ${delegates.length}` },
        { term: 'Submissions', detail: 'Hidden until the window commits' },
        ...(pending.length > 0 ? [{ term: 'Settled delegates', detail: pending.map((delegate) => delegate.country).join(', ') }] : []),
      ]}
    />
  );
}

function BallotBody(props: {
  delegates: Delegate[];
  state: ProceduralState | undefined;
  inv: InvocationFacts;
  resultEvent: TraceEvent | undefined;
  omniscient: boolean;
}) {
  const { delegates, inv, resultEvent, omniscient } = props;
  const motion = props.state?.selectedMotion;
  if (resultEvent) {
    const outcome = /fails/i.test(resultEvent.content) ? 'failed' : 'passed';
    return (
      <>
        <div className="committee__metrics">
          <Metric label="Ballot" value={outcome} tone={outcome === 'passed' ? 'success' : 'danger'} />
          <Metric label="Votes committed" value={`${inv.votesCast.size} of ${delegates.length}`} />
        </div>
        <p className="committee__result">{resultEvent.content}</p>
      </>
    );
  }
  const rows = delegates.map((delegate) => {
    const voted = inv.votesCast.has(delegate.id);
    return { delegate, voted };
  });
  return (
    <>
      <div className="committee__metrics">
        <Metric label="Votes committed" value={`${inv.votesCast.size} of ${delegates.length}`} />
        <Metric label="Rule" value="Majority vote" />
        {motion?.totalSeconds !== undefined ? <Metric label="Caucus duration" value={`${motion.totalSeconds}s`} /> : null}
      </div>
      {omniscient ? (
        <Surface className="committee__block">
          <div className="committee__rows" role="list" aria-label="Committed votes">
            {rows.map(({ delegate, voted }) => (
              <div className="committee__row" role="listitem" key={delegate.id}>
                <span className="committee__row-term">{delegate.country}</span>
                <StatusIndicator
                  tone={voted ? 'success' : 'neutral'}
                  label={voted ? 'Vote committed' : 'Vote pending'}
                />
              </div>
            ))}
          </div>
        </Surface>
      ) : (
        <p className="committee__note">Individual votes are private; the committed count is shown.</p>
      )}
    </>
  );
}

function SpeechBody(props: {
  speechEvent: TraceEvent | undefined;
  delegates: Delegate[];
  speakerCountry: string;
  onReadInTranscript: (eventId: string) => void;
}) {
  const { speechEvent, delegates, speakerCountry, onReadInTranscript } = props;
  const text = speechEvent?.content;
  const isLong = text !== undefined && text.length > 600;
  return (
    <Surface className="committee__block committee__speech">
      {text ? (
        <p className="committee__speech-text">{text}</p>
      ) : (
        <EmptyState
          icon={<MicOff size={18} />}
          title={`${speakerCountry} is at the rostrum`}
          text="The delivered speech will appear here once the step commits."
        />
      )}
      {isLong && speechEvent ? (
        <div className="committee__speech-actions">
          <button type="button" className="btn btn--sm" onClick={() => onReadInTranscript(speechEvent.id)}>
            <ScrollText size={14} />Read full entry in Transcript
          </button>
        </div>
      ) : null}
      <p className="committee__note">
        Speech by {speakerCountry} · {speechEvent ? `recorded at step ${stepFromId(speechEvent.stepId)}` : 'no delivered speech yet'}
      </p>
    </Surface>
  );
}

function ListenerBody(props: {
  delegates: Delegate[];
  sourceSpeech: TraceEvent | undefined;
  inv: InvocationFacts;
  omniscient: boolean;
  speakerCountry: string;
}) {
  const { delegates, sourceSpeech, inv, omniscient, speakerCountry } = props;
  const totalListeners = Math.max(0, delegates.length - 1);
  return (
    <>
      {sourceSpeech ? (
        <Surface className="committee__block committee__speech">
          <span className="committee__block-label">Source speech · {delegateCountry(delegates, sourceSpeech.actorId)}</span>
          <p className="committee__speech-text committee__speech-text--source">{sourceSpeech.content}</p>
        </Surface>
      ) : null}
      <div className="committee__metrics">
        <Metric label="Listeners complete" value={`${inv.listenDone.size} of ${totalListeners}`} />
        <Metric label="Listening" value={String(inv.listenRunning.size)} tone={inv.listenRunning.size > 0 ? 'active' : 'neutral'} />
        <Metric label="Retries" value={String(inv.listenFailed.size)} tone={inv.listenFailed.size > 0 ? 'warning' : 'neutral'} />
      </div>
      {omniscient ? (
        <Surface className="committee__block">
          <DefinitionList
            items={delegates
              .filter((delegate) => delegate.id !== sourceSpeakerId(delegates, sourceSpeech))
              .map((delegate) => ({
                term: delegate.country,
                detail: (
                  <StatusIndicator
                    tone={inv.listenFailed.has(delegate.id) ? 'danger' : inv.listenRunning.has(delegate.id) ? 'active' : inv.listenDone.has(delegate.id) ? 'success' : 'neutral'}
                    label={inv.listenFailed.has(delegate.id) ? 'Failed — retrying' : inv.listenRunning.has(delegate.id) ? 'Listening' : inv.listenDone.has(delegate.id) ? 'Complete' : 'Waiting'}
                  />
                ),
              }))}
          />
        </Surface>
      ) : (
        <p className="committee__note">Per-delegate listener state is private while the batch runs.</p>
      )}
      <p className="committee__note">Source: {speakerCountry}</p>
    </>
  );
}

function sourceSpeakerId(delegates: Delegate[], sourceSpeech: TraceEvent | undefined): string | undefined {
  if (!sourceSpeech?.actorId) return undefined;
  return delegates.some((delegate) => delegate.id === sourceSpeech.actorId) ? sourceSpeech.actorId : undefined;
}

function CompactionBody(props: {
  compactEvent: TraceEvent | undefined;
  affected: string;
  generation: { old: string; next: string } | undefined;
  briefLength: number | undefined;
  traces: InvocationTrace[];
  onInspectState: () => void;
}) {
  const { compactEvent, affected, generation, briefLength, traces, onInspectState } = props;
  const affectedTraces = compactEvent?.actorId ? traces.filter((trace) => trace.delegateId === compactEvent.actorId) : [];
  const latestReading = [...affectedTraces].reverse().find((trace) => trace.context !== null)?.context;
  const tokens = latestReading?.estimatedTokens;
  const status = latestReading?.level ?? (compactEvent ? 'compact' : undefined);
  return (
    <>
      <div className="committee__metrics">
        <Metric label="Affected delegate" value={affected} />
        {generation ? <Metric label="Generation" value={`${generation.old.slice(-4)} → ${generation.next}`} /> : null}
        {briefLength !== undefined ? <Metric label="Preserved brief" value={`${briefLength.toLocaleString()} chars`} /> : null}
        {tokens !== undefined ? <Metric label="Context before compact" value={tokens.toLocaleString()} /> : null}
      </div>
      {status ? (
        <p className="committee__note">
          Trigger: context at the {status === 'hard_stop' ? '90%' : '80%'} threshold · status: {status === 'hard_stop' ? 'hard stop' : 'compact'}
        </p>
      ) : null}
      <p className="committee__note">
        Authoritative memories remain preserved; the affected session's brief is retained and reloaded on the next opportunity.
      </p>
      <div className="committee__actions">
        <button type="button" className="btn" onClick={onInspectState}>
          <Wrench size={15} />Inspect context in Diagnostics
        </button>
      </div>
    </>
  );
}

function compactAffected(compactEvent: TraceEvent | undefined, delegates: Delegate[]): string {
  if (!compactEvent) return 'A delegate';
  if (compactEvent.actorId) return delegateCountry(delegates, compactEvent.actorId);
  const generation = compactGeneration(compactEvent);
  if (!generation) return 'A delegate';
  const match = SESSION_GENERATION_PATTERN.exec(generation.old);
  const delegateId = match?.[1];
  return delegateId ? delegateCountry(delegates, delegateId) : 'A delegate';
}

function compactGeneration(compactEvent: TraceEvent | undefined): { old: string; next: string } | undefined {
  const from = compactEvent ? payloadString(compactEvent.payload, 'fromGeneration') : undefined;
  if (!from) return undefined;
  const match = SESSION_GENERATION_PATTERN.exec(from);
  const next = match?.[2] ? String(Number(match[2]) + 1) : '—';
  return { old: from, next };
}

// ---------------------------------------------------------------------------
// Selected-event composition (§8.5)
// ---------------------------------------------------------------------------

function SelectedEventView(props: {
  events: TraceEvent[];
  traces: InvocationTrace[];
  delegates: Delegate[];
  state: ProceduralState | undefined;
  step: number;
  latestStep: number;
  live: boolean;
  omniscient: boolean;
  onReadInTranscript: (eventId: string) => void;
  onInspectCalls: () => void;
  onInspectState: () => void;
  onExport: () => void;
}) {
  const { events, traces, delegates, state, step, latestStep, live, omniscient, onReadInTranscript, onInspectCalls, onInspectState, onExport } = props;
  const event = newestEventAtStep(events, step);
  const related = tracesAtStep(traces, step);
  const relatedCalls = related.length;
  const tools = related.reduce((sum, trace) => sum + trace.summary.toolCallCount, 0);
  const publicAtStep = events.filter((item) => item.visibility === 'public' && stepFromId(item.stepId) === step).length;
  const delta = event ? stateDeltaFor(event, state, delegates) : [];
  const hasErrors = event !== undefined && /(failed|rejected|absence|error|invalid|cutoff)/i.test(`${event.type} ${event.content}`);

  return (
    <div className="committee__surface">
      <header className="committee__head">
        <div className="committee__head-main">
          <span className="committee__eyebrow">Selected step {step}</span>
          <h2 className="committee__headline">{event ? eventLabel(event.type) : `Step ${step}`}</h2>
          <p className="committee__support">
            {event ? `Resolved at step ${step} of ${latestStep}` : 'No resolved event is available for this step.'}
          </p>
        </div>
        <div className="committee__head-right"><span className="committee__clock">Step {step} of {latestStep}</span></div>
        <div className="committee__actions">
          <ActionButton label="Export trace" icon={<Download size={15} />} live={live} onAction={onExport} />
        </div>
      </header>

      {event ? (
        <>
          <Surface className="committee__block">
            <DefinitionList
              items={[
                { term: 'Actor', detail: actorLabel(event.actorId) ?? 'Chair' },
                { term: 'Step', detail: String(step) },
                { term: 'Conference time', detail: formatTime(event.createdAt) },
                { term: 'Visibility', detail: <Badge kind={event.visibility === 'public' ? 'public' : 'debug'}>{visibilityLabel(event.visibility)}</Badge> },
              ]}
            />
          </Surface>

          {event.content ? (
            <Section title="Result">
              <Surface className="committee__block">
                <p className="committee__result">{event.content}</p>
              </Surface>
            </Section>
          ) : null}

          <Section title="Public transcript entry">
            {event.visibility === 'public' ? (
              <Surface className="committee__block">
                <PublicEntry event={event} delegates={delegates} />
              </Surface>
            ) : (
              <Surface className="committee__block">
                <p className="committee__note">
                  This is an internal {visibilityLabel(event.visibility).toLowerCase()} record.
                  <button type="button" className="btn btn--sm committee__inline-action" onClick={() => onReadInTranscript(event.id)}>
                    <ScrollText size={14} />Open transcript entry
                  </button>
                </p>
              </Surface>
            )}
          </Section>

          <Section title="State delta">
            {delta.length > 0 ? (
              <Surface className="committee__block">
                <DefinitionList items={delta} />
              </Surface>
            ) : (
              <EmptyState icon={<ListChecks size={18} />} title="No state change was recorded for this step." />
            )}
          </Section>

          <Section title="Evidence">
            <div className="committee__metrics">
              {delta.length > 0 ? (
                <button type="button" className="committee__metric-btn" onClick={onInspectState}>
                  <Metric label="State delta" value={`${delta.length} ${delta.length === 1 ? 'field' : 'fields'}`} />
                </button>
              ) : null}
              {relatedCalls > 0 ? (
                <button type="button" className="committee__metric-btn" onClick={onInspectCalls}>
                  <Metric label="Related calls" value={String(relatedCalls)} />
                </button>
              ) : null}
              {tools > 0 ? (
                <button type="button" className="committee__metric-btn" onClick={onInspectCalls}>
                  <Metric label="Tools" value={String(tools)} />
                </button>
              ) : null}
              {publicAtStep > 0 ? (
                <button type="button" className="committee__metric-btn" onClick={() => onReadInTranscript(event.id)}>
                  <Metric label="Public entry" value={String(publicAtStep)} />
                </button>
              ) : null}
            </div>
            {relatedCalls === 0 && omniscient ? (
              <p className="committee__tertiary">
                No provider invocation for this step. The selected event was resolved by deterministic procedure.
              </p>
            ) : null}
          </Section>

          {hasErrors ? (
            <Section title="Warnings / errors">
              <p className="committee__note committee__note--danger">
                This step recorded {eventLabel(event.type)}. Inspect the calls for the failure detail.
              </p>
            </Section>
          ) : null}

          <p className="committee__rawkey">
            <span className="mono">{event.type}</span> <span className="committee__rawkey-id">· {event.id}</span>
          </p>
        </>
      ) : (
        <EmptyState
          icon={<Gavel size={20} />}
          title={`No resolved event at step ${step}.`}
          text="The activity rail lists only resolved steps; pick a step with a recorded event."
        />
      )}
    </div>
  );
}

function visibilityLabel(visibility: TraceEvent['visibility']): string {
  switch (visibility) {
    case 'public':
      return 'Public';
    case 'delegate_private':
      return 'Delegate private';
    case 'system':
      return 'System';
    case 'debug':
      return 'Debug';
    default:
      return title(visibility);
  }
}

/** A few changed facts derived from the selected step's event and procedural state. */
function stateDeltaFor(event: TraceEvent, state: ProceduralState | undefined, delegates: Delegate[]): Array<{ term: string; detail: string }> {
  const items: Array<{ term: string; detail: string }> = [];
  const payload = event.payload ?? {};
  const push = (term: string, detail: string | number | undefined | null) => {
    if (detail !== undefined && detail !== null && detail !== '') items.push({ term, detail: String(detail) });
  };
  switch (event.type) {
    case 'speech.delivered': {
      push('Speaker', delegateCountry(delegates, event.actorId));
      push('Timeslot', payloadNumber(payload, 'speakerSeconds') ?? payloadNumber(payload, 'totalSeconds'));
      push('Words', payloadNumber(payload, 'wordCount'));
      break;
    }
    case 'chair.speaker_recognized': {
      push('Recognized', delegateCountry(delegates, event.actorId));
      push('Requesters', payloadNumber(payload, 'requesters'));
      break;
    }
    case 'speaker.recognition_ready': {
      push('Requesters', payloadNumber(payload, 'requesters'));
      break;
    }
    case 'motion.submitted': {
      push('Motions submitted', payloadNumber(payload, 'count'));
      push('Motion', payloadString(payload, 'topic'));
      break;
    }
    case 'motion.window_closed': {
      push('Motions collected', payloadNumber(payload, 'count') ?? state?.motionIds?.length);
      break;
    }
    case 'motion.ordered': {
      const ordered = payloadArray(payload, 'motionIds') ?? state?.orderedMotionIds;
      push('Motions ordered', ordered?.length);
      push('Motion', state?.selectedMotion?.topic);
      break;
    }
    case 'caucus.fallback': {
      push('Fallback', 'Procedural default caucus');
      push('Speaker slot', state?.selectedMotion?.speakerSeconds);
      break;
    }
    case 'motion.ballot_closed': {
      push('Motions under vote', payloadNumber(payload, 'count'));
      break;
    }
    case 'chair.ballot_opened': {
      push('Ballot', event.content);
      break;
    }
    case 'chair.ballot_result': {
      push('Ballot outcome', /fails/i.test(event.content) ? 'Failed' : 'Passed');
      break;
    }
    case 'vote.cast': {
      const voteMatch = /\b(yes|no|abstain|present)\b/i.exec(event.content);
      push('Vote', voteMatch?.[1]?.toLowerCase());
      break;
    }
    case 'listener_batch.completed': {
      push('Listeners', payloadArray(payload, 'listeners')?.length);
      push('Failed', payloadArray(payload, 'failed')?.length);
      break;
    }
    case 'speech.absent':
    case 'chair.procedural_absence': {
      push('Absent', delegateCountry(delegates, event.actorId));
      break;
    }
    case 'session.compacted': {
      push('Replaced session', payloadString(payload, 'fromGeneration'));
      push('Preserved brief', payloadNumber(payload, 'briefLength'));
      break;
    }
    case 'preparation.completed': {
      push('Prepared', delegateCountry(delegates, event.actorId));
      break;
    }
    case 'preparation.research_limit': {
      push('Research limit', payloadNumber(payload, 'sourceReads'));
      break;
    }
    case 'research.updated': {
      push('Code points', payloadNumber(payload, 'codePoints'));
      break;
    }
    default: {
      push('Change', event.content);
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// Public record / shared entry rendering
// ---------------------------------------------------------------------------

function PublicEntry(props: { event: TraceEvent; delegates: Delegate[] }) {
  const { event, delegates } = props;
  const actor = actorLabel(event.actorId) ?? (event.actorId ? delegateCountry(delegates, event.actorId) : undefined);
  if (event.type === 'speech.delivered') {
    return (
      <div className="public-entry public-entry--speech">
        <div className="public-entry__head">
          <span className="public-entry__type">{eventLabel(event.type)}</span>
          {actor ? <span className="public-entry__actor">{actor}</span> : null}
          <span className="public-entry__step">Step {stepFromId(event.stepId)}</span>
        </div>
        <p className="public-entry__speech">{event.content}</p>
      </div>
    );
  }
  return (
    <div className="public-entry">
      <div className="public-entry__head">
        <span className="public-entry__type">{eventLabel(event.type)}</span>
        {actor ? <span className="public-entry__actor">{actor}</span> : null}
        <span className="public-entry__step">Step {stepFromId(event.stepId)}</span>
      </div>
      {event.content ? <p className="public-entry__text">{event.content}</p> : null}
    </div>
  );
}

function lastEventOfType(events: TraceEvent[], ...types: string[]): TraceEvent | undefined {
  const wanted = new Set(types);
  let found: TraceEvent | undefined;
  for (const event of events) {
    if (wanted.has(event.type)) found = event;
  }
  return found;
}

/** Action button that explains its disablement when viewing committed history. */
function ActionButton(props: { label: string; icon?: ReactNode; live: boolean; onAction: () => void }) {
  const { label, icon, live, onAction } = props;
  const button = (
    <button type="button" className="btn" disabled={!live} onClick={onAction}>
      {icon}{label}
    </button>
  );
  if (live) return button;
  return (
    <Tip label="Execution controls are unavailable while viewing committed history." down align="right">
      {button}
    </Tip>
  );
}
