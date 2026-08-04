import { useMemo } from 'react';
import { Download, Gavel, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Delegate, InspectorTab, Invocation, ProceduralState, ResolutionStep, Run, TraceEvent } from '../types.js';
import { compactId, title } from '../lib.js';
import { EmptyState, StatusDot } from './primitives.js';

/** Stage surface variants (directive §17.2) — one shell, explicit phase variants. */
export type StageVariant =
  | 'preparation'
  | 'motion_window'
  | 'motion_revealed'
  | 'ballot'
  | 'floor_window'
  | 'recognition'
  | 'speech'
  | 'listener_batch'
  | 'compaction'
  | 'error'
  | 'completed'
  | 'paused'
  | 'caucus'
  | 'empty';

export type StagePanelProps = {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  invocations?: Invocation[] | undefined;
  omniscient: boolean;
  historicalStep?: number | undefined;
  selectedStep?: ResolutionStep | undefined;
  events: TraceEvent[];
  pending?: string | undefined;
  onReadInTranscript: (eventId: string) => void;
  onInspectTab: (tab: InspectorTab) => void;
  onExport: () => void;
  onCreateRun: () => void;
};

/** Phases that sit inside the moderated caucus; used by the compaction inference. */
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
const SESSION_GENERATION_PATTERN = /^ses_(.+)_conference_\d+$/;

const EYEBROW: Record<StageVariant, string> = {
  preparation: 'Preparation',
  motion_window: 'Motions',
  motion_revealed: 'Motions',
  ballot: 'Ballot',
  floor_window: 'Floor',
  recognition: 'Recognition',
  speech: 'Speech',
  listener_batch: 'Listeners',
  compaction: 'Compaction',
  error: 'Error',
  completed: 'Complete',
  paused: 'Paused',
  caucus: 'Caucus',
  empty: '',
};

/**
 * Pure variant resolution from engine facts (directive §17.2) — never from
 * event-string inference.
 *
 * Compaction note: the authoritative signal is the last COMMITTED step type
 * `session.compacted`, which is only visible here through `selectedStep`. When
 * the parent does not pass a selected step, `run.phase` is the only reliable
 * signal, so the component additionally applies a best-effort events inference
 * (newest event is `session.compacted` AND phase is inside the caucus group).
 * `session.compacted` is a SYSTEM event, so it never appears in the
 * public-only `events` list; the events fallback is defensive for callers that
 * pass omniscient event sets.
 */
export function resolveStageVariant(
  run: Run | undefined,
  state: ProceduralState | undefined,
  selectedStep: ResolutionStep | undefined,
  pending: string | undefined,
): StageVariant {
  if (!run) return 'empty';
  // Historical snapshots resolve from the selected committed step, not the
  // run's terminal status (a completed run still shows speech at step 36).
  if (selectedStep) {
    const stepType = selectedStep.type;
    if (stepType === 'session.compacted') return 'compaction';
    if (stepType.startsWith('preparation.')) return 'preparation';
    if (stepType === 'motion.window_closed') return 'motion_window';
    if (stepType === 'motion.ordered' || stepType === 'caucus.fallback') return 'motion_revealed';
    if (stepType === 'motion.ballot_closed') return 'ballot';
    if (stepType === 'speaker.recognized' || stepType === 'speaker.recognition_ready') return 'recognition';
    if (stepType === 'speech.delivered' || stepType === 'speech.absent') return 'speech';
    if (stepType === 'listener_batch.completed') return 'listener_batch';
    if (stepType === 'run.completed') return 'completed';
    return 'caucus';
  }
  if (run.status === 'completed') return 'completed';
  if (run.status === 'failed') return 'error';
  // The pause is immediate in this engine; the directive's "pausing" window is
  // represented by the pending 'pause' command in the command bar, not the stage.
  if (run.status === 'paused' && pending === 'pause') return 'paused';
  switch (run.phase) {
    case 'preparation':
    case 'conference_reset':
      return 'preparation';
    case 'motion_window':
      return 'motion_window';
    case 'motion_validation':
      return 'motion_revealed';
    case 'motion_ballot':
      return 'ballot';
    case 'caucus_open':
    case 'floor_window':
      return state?.currentSpeaker ? 'recognition' : 'floor_window';
    case 'speaker_recognition':
      return 'recognition';
    case 'speech':
      return 'speech';
    case 'listener_batch':
      return 'listener_batch';
    case 'formal_point_window':
    case 'point_response':
      return 'caucus';
    case 'run_complete':
      return 'completed';
    default:
      return 'caucus';
  }
}

function plural(count: number, singular: string, other: string): string {
  return `${count} ${count === 1 ? singular : other}`;
}

function delegateCountry(delegates: Delegate[], id: string | null | undefined): string {
  if (!id) return '—';
  return delegates.find((delegate) => delegate.id === id)?.country ?? id;
}

export function StagePanel({
  run,
  state,
  delegates,
  invocations,
  omniscient,
  historicalStep,
  selectedStep,
  events,
  pending,
  onReadInTranscript,
  onInspectTab,
  onExport,
  onCreateRun,
}: StagePanelProps) {
  const inv = useMemo(() => {
    const motionSettled = new Set<string>();
    const floorRequested = new Set<string>();
    const listenDone = new Set<string>();
    const listenRunning = new Set<string>();
    const listenFailed = new Set<string>();
    let failedCount = 0;
    for (const item of invocations ?? []) {
      if (item.status === 'failed') failedCount += 1;
      switch (item.reason) {
        case 'motion_intent':
          if (item.status === 'validated') motionSettled.add(item.delegate_id);
          break;
        case 'floor_intent':
          if (item.status === 'validated') floorRequested.add(item.delegate_id);
          break;
        case 'listen_to_utterance':
          if (item.status === 'failed') listenFailed.add(item.delegate_id);
          else if (item.status === 'running') listenRunning.add(item.delegate_id);
          else if (item.status === 'validated' || item.status === 'completed') listenDone.add(item.delegate_id);
          break;
      }
    }
    return { motionSettled, floorRequested, listenDone, listenRunning, listenFailed, failedCount };
  }, [invocations]);

  const ev = useMemo(() => {
    let speechEvent: TraceEvent | undefined;
    let ballotResultEvent: TraceEvent | undefined;
    let compactEvent: TraceEvent | undefined;
    let speechCount = 0;
    let motionCount = 0;
    for (const event of events) {
      if (event.type === 'motion.submitted') {
        motionCount += 1;
      } else if (event.type === 'speech.delivered') {
        speechEvent = event;
        speechCount += 1;
      } else if (event.type === 'chair.ballot_result') {
        ballotResultEvent = event;
      } else if (event.type === 'session.compacted') {
        compactEvent = event;
      }
    }
    return { speechEvent, ballotResultEvent, compactEvent, speechCount, motionCount };
  }, [events]);

  if (!run) {
    return (
      <section className="stage stage--empty" aria-label="No active committee">
        <EmptyState icon={<Gavel size={22} />} title="No active committee" text="Create or open a run from the Runs page." />
        <button type="button" className="btn btn--primary" onClick={onCreateRun}><Plus size={15} />Create a run</button>
      </section>
    );
  }

  // Compaction inference (documented above): the newest event is a
  // `session.compacted` entry AND the phase is inside the caucus group.
  const newestEvent = events.length > 0 ? events[events.length - 1] : undefined;
  const baseVariant = resolveStageVariant(run, state, selectedStep, pending);
  const variant: StageVariant =
    baseVariant === 'compaction' ||
    (baseVariant !== 'error' &&
      baseVariant !== 'completed' &&
      baseVariant !== 'paused' &&
      newestEvent?.type === 'session.compacted' &&
      CAUCUS_GROUP_PHASES[run.phase] === true)
      ? 'compaction'
      : baseVariant;

  const step = historicalStep ?? run.stepSeq;
  const motion = state?.selectedMotion;
  const speakerSeconds = motion?.speakerSeconds;
  const speakerId = state?.currentSpeaker ?? state?.priorSpeaker ?? undefined;
  const speakerCountry = speakerId ? delegateCountry(delegates, speakerId) : '—';

  let explanation: string | undefined;
  let actions: ReactNode = null;
  let meta: string[] = [];

  switch (variant) {
    case 'preparation': {
      const prepared = state?.prepared ?? [];
      const preparedCount = delegates.filter((delegate) => prepared.includes(delegate.id)).length;
      const count = delegates.length;
      explanation = `${preparedCount} of ${count} ${count === 1 ? 'delegate' : 'delegates'} ${count === 1 ? 'has' : 'have'} completed preparation.`;
      meta = [`Step ${step}`];
      break;
    }
    case 'motion_window': {
      const settled = inv.motionSettled.size;
      explanation = omniscient
        ? `${settled} of ${delegates.length} delegates settled · proposals remain hidden until the window commits.`
        : 'Motion attempts remain hidden until the window commits.';
      meta = [`Step ${step}`];
      break;
    }
    case 'motion_revealed': {
      explanation = motion
        ? `Voting order is committed. ${motion.speakerSeconds}s speaker slots · ${motion.totalSeconds}s caucus.`
        : 'Voting order is committed.';
      meta = [];
      if (motion?.speakerSeconds !== undefined) meta.push(`${motion.speakerSeconds}s slots`);
      if (motion?.totalSeconds !== undefined) meta.push(`${motion.totalSeconds}s caucus`);
      meta.push(`Step ${step}`);
      break;
    }
    case 'ballot': {
      explanation = motion
        ? `${motion.totalSeconds}s moderated caucus · ${motion.speakerSeconds}s per speaker · majority vote`
        : 'Majority vote';
      const resultEvent = ev.ballotResultEvent;
      const resultFailed = resultEvent !== undefined && /fails/i.test(resultEvent.content);
      if (resultEvent) {
        explanation = resultFailed
          ? `Ballot failed: ${resultEvent.content}`
          : `Ballot passed: ${resultEvent.content}`;
      }
      meta = [];
      if (motion?.totalSeconds !== undefined) meta.push(`${motion.totalSeconds}s caucus`);
      meta.push(`Step ${step}`);
      break;
    }
    case 'floor_window': {
      explanation = omniscient
        ? `${inv.floorRequested.size} of ${delegates.length} ${delegates.length === 1 ? 'delegate has' : 'delegates have'} requested the floor.`
        : 'Waiting for floor requests.';
      meta = [`Step ${step}`];
      break;
    }
    case 'recognition': {
      explanation =
        speakerSeconds !== undefined
          ? `The Chair recognized the delegate for a ${speakerSeconds}s speech slot.`
          : 'The Chair recognized the delegate for a speech slot.';
      meta = [`Step ${step}`];
      break;
    }
    case 'speech': {
      const speechEvent = ev.speechEvent;
      const speechText = speechEvent?.content;
      const isLong = speechText !== undefined && speechText.length > 600;
      explanation = isLong ? 'The delegate is delivering the speech.' : undefined;
      if (isLong && speechEvent) {
        actions = (
          <button type="button" className="btn btn--sm" onClick={() => onReadInTranscript(speechEvent.id)}>
            Read in transcript
          </button>
        );
      }
      meta = [`Step ${step}`];
      break;
    }
    case 'listener_batch': {
      const totalListeners = Math.max(0, delegates.length - 1);
      explanation = omniscient
        ? `${inv.listenDone.size} of ${totalListeners} ${totalListeners === 1 ? 'delegate' : 'delegates'} complete.`
        : 'The listener batch is running.';
      meta = [`Step ${step}`];
      break;
    }
    case 'compaction': {
      const compactEvent = ev.compactEvent;
      const payload: Record<string, unknown> = compactEvent?.payload ?? {};
      const fromGeneration = typeof payload.fromGeneration === 'string' ? payload.fromGeneration : undefined;
      const briefLength = typeof payload.briefLength === 'number' ? payload.briefLength : undefined;
      let affectedCountry: string | undefined;
      if (compactEvent?.actorId) {
        affectedCountry = delegateCountry(delegates, compactEvent.actorId);
      } else if (fromGeneration) {
        const match = SESSION_GENERATION_PATTERN.exec(fromGeneration);
        const delegateId = match?.[1];
        if (delegateId) affectedCountry = delegateCountry(delegates, delegateId);
      }
      explanation = compactEvent
        ? `${affectedCountry ?? 'A delegate'} received a compacted conference session.${fromGeneration ? ` Session ${compactId(fromGeneration)} was replaced.` : ''}${briefLength !== undefined ? ` The ${briefLength.toLocaleString()}-character brief is preserved.` : ''} Authoritative memories remain preserved.`
        : 'A delegate received a compacted conference session. Authoritative memories remain preserved.';
      actions = (
        <button type="button" className="btn" onClick={() => onInspectTab('context')}>Context inspector</button>
      );
      meta = [`Step ${step}`];
      break;
    }
    case 'error': {
      explanation = 'The run can be resumed from the last safe step.';
      actions = (
        <>
          <button type="button" className="btn" onClick={() => onInspectTab('calls')}>Inspect error</button>
          <button type="button" className="btn" onClick={() => onInspectTab('overview')}>Open run details</button>
        </>
      );
      meta = [`Step ${run.stepSeq}`];
      break;
    }
    case 'completed': {
      const speechCount = ev.speechCount;
      const motionCount = ev.motionCount;
      const failedCount = omniscient ? inv.failedCount : 0;
      explanation = `${plural(run.stepSeq, 'committed step', 'committed steps')} · ${plural(speechCount, 'speech', 'speeches')} · ${plural(motionCount, 'motion', 'motions')} · ${plural(failedCount, 'unresolved error', 'unresolved errors')}`;
      actions = (
        <>
          <button type="button" className="btn" onClick={onExport}><Download size={15} />Export trace</button>
          <button type="button" className="btn" onClick={() => onInspectTab('overview')}>View run summary</button>
        </>
      );
      meta = [`Step ${run.stepSeq}`];
      break;
    }
    case 'paused': {
      const displayedStep = historicalStep ?? run.stepSeq;
      const phaseLabel = title(run.phase);
      const phaseSummary = phaseLabel ? phaseLabel.charAt(0).toUpperCase() + phaseLabel.slice(1) : phaseLabel;
      explanation = `Last committed step: ${displayedStep} · ${phaseSummary} · ${run.status}`;
      meta = [`Step ${displayedStep}`];
      break;
    }
    case 'caucus': {
      const point = state?.pendingPoint;
      explanation = point
        ? `A point of ${title(point.pointType)} is pending from ${delegateCountry(delegates, point.delegateId)}.`
        : `The caucus is in ${title(run.phase)}.`;
      meta = [`Step ${step}`];
      break;
    }
    case 'empty':
      break;
  }

  // Historical navigation is observational: show the cursor position in the
  // meta line, never styled as an error.
  if (historicalStep !== undefined) {
    meta = [`Step ${historicalStep} of ${run.stepSeq}`];
  }

  return (
    <section className={`stage stage--${variant}`} aria-label="Run status">
      <span className="stage__eyebrow"><StatusDot status={run.status} />{EYEBROW[variant]}</span>
      <h2 className="stage__headline" id="stage-title">{stageHeadline(variant, run, motion, speakerCountry)}</h2>
      {explanation ? <p className="stage__explanation">{explanation}</p> : null}
      <span className="stage__spacer" aria-hidden="true" />
      {meta.length > 0 ? (
        <div className="stage__meta">
          {meta.map((item, index) => <span key={index}>{item}</span>)}
        </div>
      ) : null}
      {actions ? <div className="stage__actions">{actions}</div> : null}
    </section>
  );
}

function stageHeadline(
  variant: StageVariant,
  run: Run,
  motion: ProceduralState['selectedMotion'],
  currentSpeakerCountry: string,
): string {
  switch (variant) {
    case 'preparation':
      return 'Delegates are building research banks';
    case 'motion_window':
      return 'Collecting motions';
    case 'motion_revealed':
      return 'Motions ordered for ballot';
    case 'ballot':
      return motion?.topic ?? 'Procedural ballot';
    case 'floor_window':
      return 'Collecting floor requests';
    case 'recognition':
    case 'speech':
      return currentSpeakerCountry === '—' ? 'A delegate has the floor' : `${currentSpeakerCountry} has the floor`;
    case 'listener_batch':
      return currentSpeakerCountry === '—'
        ? 'Delegates are processing the speech'
        : `Delegates are processing ${currentSpeakerCountry}'s speech`;
    case 'compaction':
      return 'Session compacted';
    case 'error':
      return `The run failed at committed step ${run.stepSeq}`;
    case 'completed':
      return 'Moderated caucus concluded';
    case 'paused':
      return 'The run is ready for the next observer command';
    case 'caucus': {
      const phaseLabel = title(run.phase);
      return phaseLabel ? phaseLabel.charAt(0).toUpperCase() + phaseLabel.slice(1) : phaseLabel;
    }
    case 'empty':
      return '';
  }
}
