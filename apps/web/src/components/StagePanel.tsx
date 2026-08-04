import { useMemo } from 'react';
import { Check, Download, Gavel, Plus, Quote, Scissors, X } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Delegate, InspectorTab, Invocation, ProceduralState, ResolutionStep, Run, ScenarioSummary, TraceEvent } from '../types.js';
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
  scenario?: ScenarioSummary | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  invocations?: Invocation[] | undefined;
  omniscient: boolean;
  historicalStep?: number | undefined;
  selectedStep?: ResolutionStep | undefined;
  events: TraceEvent[];
  pending?: string | undefined;
  onSelectDelegate: (id: string) => void;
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

function formatClock(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function formatDuration(startIso: string, endIso: string): string {
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—';
  return formatClock(Math.round((end - start) / 1000));
}

function delegateCountry(delegates: Delegate[], id: string | null | undefined): string {
  if (!id) return '—';
  return delegates.find((delegate) => delegate.id === id)?.country ?? id;
}

/** `vote.cast` content is `"{Country} votes {choice}."` — choice is yes/no, else invalid. */
function extractVote(content: string): 'yes' | 'no' | 'invalid' {
  const match = /votes\s+(\w+)/i.exec(content);
  const choice = match?.[1]?.toLowerCase();
  if (choice === 'yes' || choice === 'no') return choice;
  return 'invalid';
}

function speechExcerpt(content: string, maxLines = 6): string {
  const lines = content.split('\n');
  if (lines.length <= maxLines) return content;
  return lines.slice(0, maxLines).join('\n');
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
  onSelectDelegate,
  onReadInTranscript,
  onInspectTab,
  onExport,
  onCreateRun,
}: StagePanelProps) {
  const inv = useMemo(() => {
    const prepResearchRunning = new Set<string>();
    const prepFinalizeRunning = new Set<string>();
    const motionSettled = new Set<string>();
    let motionRetries = 0;
    const floorRequested = new Set<string>();
    const listenDone = new Set<string>();
    const listenRunning = new Set<string>();
    const listenFailed = new Set<string>();
    let failedCount = 0;
    for (const item of invocations ?? []) {
      if (item.status === 'failed') failedCount += 1;
      switch (item.reason) {
        case 'preparation_research':
          if (item.status === 'running') prepResearchRunning.add(item.delegate_id);
          break;
        case 'preparation_finalize':
          if (item.status === 'running') prepFinalizeRunning.add(item.delegate_id);
          break;
        case 'motion_intent':
          if (item.status === 'validated') motionSettled.add(item.delegate_id);
          else if (item.status === 'format_failure') motionRetries += 1;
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
    return { prepResearchRunning, prepFinalizeRunning, motionSettled, motionRetries, floorRequested, listenDone, listenRunning, listenFailed, failedCount };
  }, [invocations]);

  const ev = useMemo(() => {
    const motionSubmitted: TraceEvent[] = [];
    const rejectedMotionIds = new Set<string>();
    const votes = new Map<string, TraceEvent>();
    let speechEvent: TraceEvent | undefined;
    let cutoffAfterSpeech = false;
    let ballotResultEvent: TraceEvent | undefined;
    let compactEvent: TraceEvent | undefined;
    let speechCount = 0;
    let motionCount = 0;
    for (const event of events) {
      if (event.type === 'motion.submitted') {
        motionSubmitted.push(event);
        motionCount += 1;
      } else if (event.type === 'chair.motion_rejected') {
        const motionId = event.payload?.motionId;
        if (typeof motionId === 'string') rejectedMotionIds.add(motionId);
      } else if (event.type === 'vote.cast' && event.actorId) {
        votes.set(event.actorId, event);
      } else if (event.type === 'speech.delivered') {
        speechEvent = event;
        speechCount += 1;
        cutoffAfterSpeech = false;
      } else if (event.type === 'chair.speech_cutoff' && speechEvent) {
        cutoffAfterSpeech = true;
      } else if (event.type === 'chair.ballot_result') {
        ballotResultEvent = event;
      } else if (event.type === 'session.compacted') {
        compactEvent = event;
      }
    }
    return { motionSubmitted, rejectedMotionIds, votes, speechEvent, cutoffAfterSpeech, ballotResultEvent, compactEvent, speechCount, motionCount };
  }, [events]);

  if (!run) {
    return (
      <section className="stage stage--empty" aria-label="No active committee">
        <div className="stage__body">
          <EmptyState icon={<Gavel size={22} />} title="No active committee" text="Create or open a run from the Runs page." />
          <button type="button" className="btn btn--primary" onClick={onCreateRun}><Plus size={15} />Create a run</button>
        </div>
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
  const wordBudget = speakerSeconds !== undefined ? Math.round((speakerSeconds / 60) * run.config.limits.speechRate) : undefined;
  const speakerId = state?.currentSpeaker ?? state?.priorSpeaker ?? undefined;
  const speakerCountry = speakerId ? delegateCountry(delegates, speakerId) : '—';

  let explanation: string | undefined;
  let body: ReactNode = null;
  let actions: ReactNode = null;
  let meta: string[] = [];

  switch (variant) {
    case 'preparation': {
      const prepared = state?.prepared ?? [];
      const preparedCount = delegates.filter((delegate) => prepared.includes(delegate.id)).length;
      const count = delegates.length;
      explanation = `${preparedCount} of ${count} ${count === 1 ? 'delegate' : 'delegates'} ${count === 1 ? 'has' : 'have'} completed preparation.`;
      body = (
        <div className="prep-rows">
          {delegates.map((delegate) => {
            const done = prepared.includes(delegate.id);
            const active = omniscient && (inv.prepResearchRunning.has(delegate.id) || inv.prepFinalizeRunning.has(delegate.id));
            let status = done ? 'Complete' : 'Pending';
            if (!done && omniscient) {
              if (inv.prepFinalizeRunning.has(delegate.id)) status = 'Finalizing';
              else if (inv.prepResearchRunning.has(delegate.id)) status = 'Researching';
            }
            const continuations = state?.preparationContinuations?.[delegate.id] ?? 0;
            const reads = state?.preparationSourceReads?.[delegate.id] ?? 0;
            return (
              <div className="prep-row" key={delegate.id}>
                <span className="prep-row__name">
                  <i className={`${done ? 'is-done' : ''}${active ? ' is-active' : ''}`} aria-hidden="true" />
                  {delegate.country}
                </span>
                <span className="prep-row__status">{status}</span>
                <span className="prep-row__counts">{continuations} continuations</span>
                <span className="prep-row__bank">{reads} source reads</span>
              </div>
            );
          })}
        </div>
      );
      meta = [`Step ${step}`];
      break;
    }
    case 'motion_window': {
      const settled = inv.motionSettled.size;
      explanation = omniscient
        ? `${settled} of ${delegates.length} delegates settled · proposals remain hidden until the window commits.`
        : 'Motion attempts remain hidden until the window commits.';
      body = omniscient ? (
        <div className="settle-line">
          <span className="mono">{settled} settled · {inv.motionRetries} retries</span>
        </div>
      ) : null;
      meta = [`Step ${step}`];
      break;
    }
    case 'motion_revealed': {
      explanation = motion
        ? `Voting order is committed. ${motion.speakerSeconds}s speaker slots · ${motion.totalSeconds}s caucus.`
        : 'Voting order is committed.';
      body =
        ev.motionSubmitted.length === 0 ? (
          <p className="motion-row__sub">No motions were submitted.</p>
        ) : (
          <div className="motion-rows">
            {ev.motionSubmitted.map((event) => {
              const motionId = typeof event.payload?.motionId === 'string' ? event.payload.motionId : undefined;
              const invalid = motionId !== undefined && ev.rejectedMotionIds.has(motionId);
              const inForce = motionId !== undefined && motion?.id === motionId;
              return (
                <div className={`motion-row${invalid ? ' is-invalid' : ''}`} key={event.id}>
                  <span aria-hidden="true">{inForce ? <Check size={15} /> : null}</span>
                  <div>
                    <div className="motion-row__topic">{event.content}</div>
                    <div className="motion-row__sub">{delegateCountry(delegates, event.actorId)} · <span className="mono">{event.type}</span></div>
                  </div>
                  <span className="motion-row__ruling">{inForce ? 'In force' : invalid ? 'Rejected' : ''}</span>
                </div>
              );
            })}
          </div>
        );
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
      const closed = ev.ballotResultEvent !== undefined;
      const resultFailed = ev.ballotResultEvent !== undefined && /fails/i.test(ev.ballotResultEvent.content);
      body = (
        <>
          <div className="ballot-rows">
            {delegates.map((delegate) => {
              const voteEvent = ev.votes.get(delegate.id);
              const choice = voteEvent ? extractVote(voteEvent.content) : undefined;
              let pillClass = 'vote-pill--awaiting';
              let label = 'Awaiting';
              if (choice === 'yes') {
                pillClass = 'vote-pill--yes';
                label = 'Yes';
              } else if (choice === 'no') {
                pillClass = 'vote-pill--no';
                label = 'No';
              } else if (choice === 'invalid') {
                pillClass = 'vote-pill--invalid';
                label = 'Invalid';
              } else if (closed) {
                pillClass = 'vote-pill--empty';
                label = '—';
              }
              return (
                <button type="button" className="ballot-row" key={delegate.id} style={{ textAlign: 'left' }} onClick={() => onSelectDelegate(delegate.id)}>
                  <span className="ballot-row__name">{delegate.country}</span>
                  <span className={`vote-pill ${pillClass}`}>{label}</span>
                </button>
              );
            })}
          </div>
          {ev.ballotResultEvent ? (
            <div className={`ballot-result ballot-result--${resultFailed ? 'failed' : 'passed'}`}>
              {resultFailed ? <X size={15} /> : <Check size={15} />}
              {ev.ballotResultEvent.content}
            </div>
          ) : null}
        </>
      );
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
      body = (
        <div className="slot-facts">
          {speakerSeconds !== undefined ? <b>{speakerSeconds}s slot</b> : null}
          {wordBudget !== undefined ? <b>target {wordBudget} words</b> : null}
          <b>Step {step}</b>
        </div>
      );
      meta = [`Step ${step}`];
      break;
    }
    case 'speech': {
      const speechEvent = ev.speechEvent;
      const speechText = speechEvent?.content;
      const isLong = speechText !== undefined && speechText.length > 600;
      const excerpt = isLong && speechText !== undefined ? speechExcerpt(speechText) : speechText;
      const excerptTruncated = excerpt !== undefined && speechText !== undefined && excerpt !== speechText;
      const listeners = Math.max(0, delegates.length - 1);
      body = (
        <>
          {speechText ? (
            <div className={`speech-quote${ev.cutoffAfterSpeech ? ' speech-quote--cutoff' : ''}`}>
              <p className={isLong ? 'speech-excerpt' : undefined}>
                <Quote size={14} aria-hidden="true" style={{ verticalAlign: '-2px', marginRight: '0.4em' }} />
                {excerpt}
                {excerptTruncated ? '…' : ''}
              </p>
              {isLong && speechEvent ? (
                <button type="button" className="btn btn--sm" onClick={() => onReadInTranscript(speechEvent.id)}>Read in transcript</button>
              ) : null}
            </div>
          ) : null}
          {ev.cutoffAfterSpeech ? (
            <span className="speech-annot">
              <Scissors size={14} aria-hidden="true" />
              {speakerSeconds !== undefined ? `Speech cut off at the ${speakerSeconds}s limit` : 'Speech cut off at the time limit'}
            </span>
          ) : null}
          <div className="slot-facts">
            <b>{formatClock(state?.caucusRemaining)}</b> remaining
          </div>
          <p>
            {omniscient
              ? `Listening follows for ${plural(listeners, 'delegate', 'delegates')}.`
              : 'Listening follows.'}
          </p>
        </>
      );
      meta = [`Step ${step}`];
      break;
    }
    case 'listener_batch': {
      const totalListeners = Math.max(0, delegates.length - 1);
      explanation = omniscient
        ? `${inv.listenDone.size} of ${totalListeners} ${totalListeners === 1 ? 'delegate' : 'delegates'} complete.`
        : 'The listener batch is running.';
      body = omniscient ? (
        <div className="listener-rows">
          {delegates
            .filter((delegate) => delegate.id !== speakerId)
            .map((delegate) => {
              let stateClass = '';
              let label = 'Pending';
              if (inv.listenFailed.has(delegate.id)) {
                stateClass = 'is-failed';
                label = 'Failed';
              } else if (inv.listenRunning.has(delegate.id)) {
                stateClass = 'is-running';
                label = 'Processing';
              } else if (inv.listenDone.has(delegate.id)) {
                stateClass = 'is-done';
                label = 'Complete';
              }
              return (
                <div className="listener-row" key={delegate.id}>
                  <span className="listener-row__name">{delegate.country}</span>
                  <span className={`listener-row__state ${stateClass}`}>{label}</span>
                </div>
              );
            })}
        </div>
      ) : null;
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
      body = (
        <div className="summary-grid">
          <div className="summary-item"><b>{formatDuration(run.createdAt, run.updatedAt)}</b><span>Duration</span></div>
          <div className="summary-item"><b>{run.stepSeq}</b><span>Committed steps</span></div>
          <div className="summary-item"><b>{speechCount}</b><span>Public speeches</span></div>
          <div className="summary-item"><b>{failedCount}</b><span>Warnings/errors</span></div>
        </div>
      );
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
    <section className={`stage stage--${variant}`} aria-labelledby="stage-title">
      <div className="stage__top">
        <div>
          <span className="stage__eyebrow"><StatusDot status={run.status} />{EYEBROW[variant]}</span>
          <h2 className="stage__headline" id="stage-title">{stageHeadline(variant, run, motion, speakerCountry)}</h2>
          {explanation ? <p className="stage__explanation">{explanation}</p> : null}
        </div>
        {meta.length > 0 ? (
          <div className="stage__meta">
            {meta.map((item, index) => <span key={index}>{item}</span>)}
          </div>
        ) : null}
      </div>
      {body ? <div className="stage__body">{body}</div> : null}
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
