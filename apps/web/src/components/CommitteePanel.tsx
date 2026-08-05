import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, Gavel, ListChecks, Plus, ScrollText, Wrench } from 'lucide-react';
import type { ReactNode } from 'react';
import type {
  ContextReading,
  Delegate,
  Invocation,
  ProceduralState,
  ResolutionStep,
  Run,
  TraceEvent,
} from '../types.js';
import { compactId, formatDate, request, stepFromId } from '../lib.js';
import {
  actorLabel,
  clockText,
  delegateStatus,
  eventLabel,
  phaseLabel,
  prettyJson,
  statusTone,
  title,
} from '../present.js';
import { Badge, DataTable, DefinitionList, EmptyState, Metric, Section, StatusIndicator, Surface, Tip } from './primitives.js';
import type { DefItem, TableColumn } from './primitives.js';
import '../styles/committee.css';

export type CommitteePanelProps = {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  events: TraceEvent[];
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
  onOpenRunDetails: () => void;
  onViewTranscript: () => void;
  onExport: () => void;
  onInspectCalls: () => void;
  onInspectState: () => void;
  onCreateRun: () => void;
};

/**
 * Committee destination (Sol directive §9). The operational procedural surface:
 * four state layouts (completed, paused, active live, historical record) driven
 * by engine facts only — provider invocations are never rendered as detail.
 */
export function CommitteePanel(props: CommitteePanelProps) {
  const { run, state, delegates, events, invocations, selectedStep, historicalStep, live, displayedStep, latestStep, omniscient, pending, onReadInTranscript, onOpenEvent, onOpenRunDetails, onViewTranscript, onExport, onInspectState, onCreateRun } = props;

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

  let view: ReactNode;
  if (historicalStep !== undefined) {
    view = (
      <HistoricalRecord
        run={run}
        state={state}
        delegates={delegates}
        events={events}
        selectedStep={selectedStep}
        step={historicalStep}
        latestStep={latestStep}
        live={live}
        omniscient={omniscient}
        onReadInTranscript={onReadInTranscript}
        onExport={onExport}
      />
    );
  } else if (phase === 'complete') {
    view = (
      <CompletedView
        run={run}
        state={state}
        delegates={delegates}
        events={events}
        invocations={invocations}
        ev={ev}
        displayedStep={displayedStep}
        omniscient={omniscient}
        onOpenRunDetails={onOpenRunDetails}
        onViewTranscript={onViewTranscript}
        onExport={onExport}
      />
    );
  } else if (phase === 'failed') {
    view = (
      <FailedView
        run={run}
        delegates={delegates}
        events={events}
        displayedStep={displayedStep}
        omniscient={omniscient}
      />
    );
  } else if (phase === 'paused') {
    view = (
      <PausedView
        run={run}
        delegates={delegates}
        events={events}
        displayedStep={displayedStep}
        latestStep={latestStep}
        omniscient={omniscient}
        onOpenEvent={onOpenEvent}
      />
    );
  } else {
    view = (
      <LiveView
        phase={phase}
        run={run}
        state={state}
        delegates={delegates}
        events={events}
        inv={inv}
        ev={ev}
        displayedStep={displayedStep}
        latestStep={latestStep}
        omniscient={omniscient}
        onReadInTranscript={onReadInTranscript}
        onInspectState={onInspectState}
      />
    );
  }

  return (
    <section className="dest-scroll committee" aria-label="Committee">
      <h1 className="sr-only">Committee</h1>
      <div className="committee__inner">{view}</div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Phase resolution (pure engine facts; directive §9)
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
 * inference. Historical snapshots are handled by the record view; this
 * resolution drives the live/terminal surface. `session.compacted` is a SYSTEM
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

// ---------------------------------------------------------------------------
// Shared header (§9.1)
// ---------------------------------------------------------------------------

function CommitteeHeader(props: {
  eyebrow: string;
  headline: string;
  summary?: string | undefined;
  position?: string | undefined;
  actions?: ReactNode;
}) {
  return (
    <header className="committee__header">
      <div className="committee__header-main">
        <span className="committee__eyebrow">{props.eyebrow}</span>
        <h2 className="committee__headline">{props.headline}</h2>
        {props.summary ? <p className="committee__summary">{props.summary}</p> : null}
      </div>
      {props.position || props.actions ? (
        <div className="committee__header-side">
          {props.position ? <span className="committee__position">{props.position}</span> : null}
          {props.actions ? <div className="committee__actions">{props.actions}</div> : null}
        </div>
      ) : null}
    </header>
  );
}

// ---------------------------------------------------------------------------
// Completed state (§9.2)
// ---------------------------------------------------------------------------

function CompletedView(props: {
  run: Run;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  events: TraceEvent[];
  invocations: Invocation[];
  ev: EventFacts;
  displayedStep: number;
  omniscient: boolean;
  onOpenRunDetails: () => void;
  onViewTranscript: () => void;
  onExport: () => void;
}) {
  const { run, state, delegates, events, invocations, ev, displayedStep, omniscient, onOpenRunDetails, onViewTranscript, onExport } = props;

  // Context readings are utilization facts for the outcome table (omniscient only).
  const contextQuery = useQuery({
    queryKey: ['committee-context', run.id],
    queryFn: () => request<ContextReading[]>(`/api/v1/runs/${run.id}/context`),
    enabled: omniscient,
  });
  const contextByDelegate = useMemo(() => latestContextByDelegate(contextQuery.data ?? []), [contextQuery.data]);
  const callsByDelegate = useMemo(() => countByDelegate(invocations), [invocations]);

  const failedCount = omniscient ? invocations.filter((item) => item.status === 'failed').length : 0;
  const summary = `${plural(run.stepSeq, 'committed step', 'committed steps')} · ${plural(ev.speechCount, 'speech', 'speeches')} · ${plural(ev.motionCount, 'motion', 'motions')} · ${plural(failedCount, 'unresolved error', 'unresolved errors')}`;

  // Final public record: the final system state plus, when the final entry is
  // system-only, the prior public outcome (§9.2).
  const finalEvent = events[events.length - 1];
  const lastPublic = newestPublicAtOrBefore(events, displayedStep);
  const records: TraceEvent[] = [];
  if (finalEvent) {
    records.push(finalEvent);
    if (finalEvent.visibility !== 'public' && lastPublic && lastPublic.id !== finalEvent.id) records.push(lastPublic);
  } else if (lastPublic) {
    records.push(lastPublic);
  }

  const outcomeColumns: TableColumn<Delegate>[] = [
    { key: 'seat', header: 'Seat', width: '72px', render: (d) => `Seat ${String(d.rosterPosition).padStart(2, '0')}` },
    { key: 'delegate', header: 'Delegate', width: 'minmax(140px, 1fr)', render: (d) => d.country },
    {
      key: 'status',
      header: 'Status',
      width: 'minmax(120px, 0.9fr)',
      render: (d) => {
        const status = delegateStatus(d, run, state, invocations);
        return <StatusIndicator tone={statusTone(status)} label={title(status)} />;
      },
    },
    { key: 'speeches', header: 'Speeches', width: '88px', align: 'right', render: (d) => String(d.speakingCount) },
    ...(omniscient
      ? ([
          {
            key: 'calls',
            header: 'Calls',
            width: '72px',
            align: 'right',
            hide: 'md',
            render: (d) => String(callsByDelegate.get(d.id) ?? 0),
          },
          {
            key: 'context',
            header: 'Context state',
            width: 'minmax(120px, 0.9fr)',
            hide: 'md',
            render: (d) => {
              const reading = contextByDelegate.get(d.id);
              return reading ? <StatusIndicator tone={statusTone(reading.level)} label={title(reading.level)} /> : '—';
            },
          },
        ] as TableColumn<Delegate>[])
      : []),
  ];

  return (
    <>
      <CommitteeHeader
        eyebrow="COMPLETE"
        headline="Moderated caucus concluded"
        summary={summary}
        actions={
          <>
            <button type="button" className="btn" onClick={onOpenRunDetails}>Open run summary</button>
            <button type="button" className="btn" onClick={onViewTranscript}>View transcript</button>
            <button type="button" className="btn" onClick={onExport}><Download size={15} />Export trace</button>
          </>
        }
      />
      <div className="committee__grid">
        <Surface className="committee__panel">
          <Section title="Final public record">
            {records.length > 0 ? (
              records.map((record) => <PublicEntry key={record.id} event={record} delegates={delegates} />)
            ) : (
              <p className="committee__note">No public record was committed.</p>
            )}
          </Section>
        </Surface>
        <Surface className="committee__panel">
          <Section title="Run facts">
            <DefinitionList
              items={[
                { term: 'Status', detail: <StatusIndicator tone={statusTone(run.status)} label={title(run.status)} /> },
                { term: 'Phase', detail: phaseLabel(run.phase) },
                { term: 'Final step', detail: String(run.stepSeq), mono: true },
                { term: 'Elapsed time', detail: elapsedLabel(run, state) },
                { term: 'Execution mode', detail: title(run.mode) },
                { term: 'Unresolved errors', detail: String(failedCount), mono: true },
              ]}
            />
          </Section>
        </Surface>
      </div>
      <div className="committee__full">
        <Section title="Delegate outcome">
          <DataTable columns={outcomeColumns} rows={delegates} rowKey={(d) => d.id} />
        </Section>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Paused state (§9.3)
// ---------------------------------------------------------------------------

function PausedView(props: {
  run: Run;
  delegates: Delegate[];
  events: TraceEvent[];
  displayedStep: number;
  latestStep: number;
  omniscient: boolean;
  onOpenEvent: (step: number) => void;
}) {
  const { run, delegates, events, displayedStep, latestStep, omniscient, onOpenEvent } = props;
  const excerpt = newestPublicAtOrBefore(events, displayedStep);
  const excerptStep = excerpt ? stepFromId(excerpt.stepId) : displayedStep;
  const stepEvents = events.filter((event) => stepFromId(event.stepId) === displayedStep);

  const stepColumns: TableColumn<TraceEvent>[] = [
    {
      key: 'actor',
      header: 'Actor',
      width: 'minmax(120px, 0.8fr)',
      render: (e) => actorLabel(e.actorId) ?? (e.type.startsWith('chair.') ? 'Chair' : '—'),
    },
    { key: 'event', header: 'Event', width: 'minmax(160px, 1.1fr)', render: (e) => eventLabel(e.type) },
    { key: 'summary', header: 'Summary', width: 'minmax(220px, 1.5fr)', render: (e) => e.content || '—' },
    {
      key: 'visibility',
      header: 'Visibility',
      width: '120px',
      render: (e) => <Badge kind={e.visibility === 'public' ? 'public' : 'debug'}>{visibilityLabel(e.visibility)}</Badge>,
    },
    {
      key: 'artifacts',
      header: 'Artifacts',
      width: 'minmax(140px, 0.9fr)',
      render: (e) => {
        const artifacts = payloadArtifacts(e);
        return artifacts.length > 0 ? <span className="mono committee__artifacts">{artifacts.join(' · ')}</span> : '—';
      },
    },
  ];

  return (
    <>
      <CommitteeHeader
        eyebrow="PAUSED"
        headline={phaseLabel(run.phase)}
        summary={`Paused after committed step ${displayedStep}`}
        position={`Step ${displayedStep} of ${latestStep}`}
      />
      <div className="committee__grid">
        <Surface className="committee__panel">
          <Section
            title="Latest public record"
            trailing={
              excerpt ? (
                <button type="button" className="committee__tertiary" onClick={() => onOpenEvent(excerptStep)}>
                  Open step {excerptStep}
                </button>
              ) : undefined
            }
          >
            {excerpt ? <PublicEntry event={excerpt} delegates={delegates} /> : <p className="committee__note">No public record yet at the committed step.</p>}
          </Section>
        </Surface>
        <Surface className="committee__panel">
          <Section title="Run facts">
            <DefinitionList
              items={[
                { term: 'Status', detail: <StatusIndicator tone="neutral" label="Paused" /> },
                { term: 'Phase', detail: phaseLabel(run.phase) },
                { term: 'Committed step', detail: String(run.stepSeq), mono: true },
                { term: 'Execution mode', detail: title(run.mode) },
                { term: 'Visibility mode', detail: omniscient ? 'Omniscient Debug' : 'Public View' },
                { term: 'Last updated', detail: formatDate(run.updatedAt) },
              ]}
            />
          </Section>
        </Surface>
      </div>
      <div className="committee__full">
        <Section title="Current-step events">
          {stepEvents.length > 0 ? (
            <DataTable columns={stepColumns} rows={stepEvents} rowKey={(e) => e.id} dense />
          ) : (
            <p className="committee__note">No events were recorded at step {displayedStep}.</p>
          )}
        </Section>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Active live procedure (§9.4)
// ---------------------------------------------------------------------------

function LiveView(props: {
  phase: CommitteePhase;
  run: Run;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  events: TraceEvent[];
  inv: InvocationFacts;
  ev: EventFacts;
  displayedStep: number;
  latestStep: number;
  omniscient: boolean;
  onReadInTranscript: (eventId: string) => void;
  onInspectState: () => void;
}) {
  const { phase, run, state, delegates, events, inv, ev, displayedStep, latestStep, omniscient, onReadInTranscript, onInspectState } = props;

  const motion = state?.selectedMotion;
  const speakerId = state?.currentSpeaker ?? state?.priorSpeaker ?? undefined;
  const speakerCountry = speakerId ? delegateCountry(delegates, speakerId) : '—';

  let headline = phaseLabel(run.phase);
  let summary: string | undefined;
  let procedure: ReactNode = null;
  let full: ReactNode = null;

  switch (phase) {
    case 'preparation': {
      const prepared = state?.prepared ?? [];
      const preparedCount = delegates.filter((delegate) => prepared.includes(delegate.id)).length;
      const sourceReads = state?.preparationSourceReads ?? {};
      const continuations = state?.preparationContinuations ?? {};
      const totalReads = Object.values(sourceReads).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
      const totalContinuations = Object.values(continuations).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
      const retries = delegates.filter((delegate) => {
        const count = continuations[delegate.id];
        return typeof count === 'number' && count > 0;
      }).length;
      if (run.phase === 'conference_reset') {
        headline = 'Conference reset';
        const resetEvent = newestEventAtStep(events, displayedStep);
        summary = resetEvent?.content ?? 'Preparation archives were committed; conference sessions started with empty notebooks.';
      } else {
        summary = `${preparedCount} of ${delegates.length} ${delegates.length === 1 ? 'delegate has' : 'delegates have'} completed preparation.`;
      }
      procedure = (
        <div className="committee__metrics">
          <Metric label="Delegates prepared" value={`${preparedCount} of ${delegates.length}`} />
          <Metric label="Source reads" value={totalReads.toLocaleString()} />
          <Metric label="Research continuations" value={totalContinuations.toLocaleString()} />
          <Metric label="Delegates on continuation" value={String(retries)} tone={retries > 0 ? 'warning' : 'neutral'} />
        </div>
      );
      full = (
        <Section title="Delegate preparation">
          <DataTable
            columns={[
              { key: 'delegate', header: 'Delegate', width: 'minmax(160px, 1fr)', render: (d) => d.country },
              {
                key: 'status',
                header: 'Status',
                width: 'minmax(220px, 1.4fr)',
                render: (d) => <StatusIndicator tone={statusTone(preparedStatus(d.id, prepared, state))} label={preparedLabel(d.id, prepared, state)} />,
              },
            ]}
            rows={delegates}
            rowKey={(d) => d.id}
          />
        </Section>
      );
      break;
    }
    case 'motion_collecting': {
      const settled = inv.motionSettled.size;
      const settledList = delegates.filter((delegate) => inv.motionSettled.has(delegate.id));
      headline = 'Collecting motions';
      summary = omniscient
        ? `${settled} of ${delegates.length} delegates settled · proposals remain hidden until the window commits.`
        : 'Motion attempts remain hidden until the window commits.';
      procedure = (
        <DefinitionList
          items={[
            { term: 'Settled', detail: `${settled} of ${delegates.length}` },
            { term: 'Submissions', detail: 'Hidden until the window commits' },
            ...(omniscient && settledList.length > 0 ? [{ term: 'Settled delegates', detail: settledList.map((d) => d.country).join(', '), wide: true }] : []),
          ]}
        />
      );
      if (omniscient) {
        full = (
          <Section title="Motion submissions">
            <DataTable
              columns={[
                { key: 'delegate', header: 'Delegate', width: 'minmax(160px, 1fr)', render: (d) => d.country },
                {
                  key: 'status',
                  header: 'Status',
                  width: 'minmax(200px, 1.2fr)',
                  render: (d) => (
                    <StatusIndicator
                      tone={inv.motionSettled.has(d.id) ? 'success' : 'neutral'}
                      label={inv.motionSettled.has(d.id) ? 'Settled' : 'Pending'}
                    />
                  ),
                },
              ]}
              rows={delegates}
              rowKey={(d) => d.id}
            />
          </Section>
        );
      }
      break;
    }
    case 'motion_revealed': {
      const fallback = motion?.fallback === true;
      const orderingEvent = lastEventOfType(events, 'motion.ordered', 'caucus.fallback');
      headline = 'Motions ordered';
      summary = fallback
        ? 'The Chair fell back to the procedural default after the motion window closed.'
        : motion
          ? `Voting order is committed · ${motion.speakerSeconds}s speaker slots · ${motion.totalSeconds}s caucus.`
          : 'Voting order is committed.';
      procedure = (
        <>
          <DefinitionList
            items={[
              { term: 'Motion', detail: motion?.topic ?? 'Procedural default', wide: true },
              ...(motion?.speakerSeconds !== undefined ? [{ term: 'Speaker slot', detail: `${motion.speakerSeconds}s` }] : []),
              ...(motion?.totalSeconds !== undefined ? [{ term: 'Caucus duration', detail: `${motion.totalSeconds}s` }] : []),
              { term: 'Fallback', detail: fallback ? 'Yes — procedural default' : 'No — delegate proposal' },
            ]}
          />
          {orderingEvent ? (
            <button type="button" className="btn" onClick={() => onReadInTranscript(orderingEvent.id)}>
              <ScrollText size={15} />View the ordering in Transcript
            </button>
          ) : null}
        </>
      );
      break;
    }
    case 'ballot': {
      const resultEvent = ev.ballotResultEvent;
      const resultFailed = resultEvent !== undefined && /fails/i.test(resultEvent.content);
      headline = 'Ballot';
      summary = resultEvent
        ? resultFailed
          ? `Ballot failed: ${resultEvent.content}`
          : `Ballot passed: ${resultEvent.content}`
        : `${motion?.topic ?? 'The selected motion'} · majority vote`;
      procedure = (
        <>
          <div className="committee__metrics">
            <Metric label="Votes committed" value={`${inv.votesCast.size} of ${delegates.length}`} />
            <Metric label="Rule" value="Majority vote" />
            {motion?.totalSeconds !== undefined ? <Metric label="Caucus duration" value={`${motion.totalSeconds}s`} /> : null}
          </div>
          {resultEvent ? <p className="committee__result">{resultEvent.content}</p> : null}
        </>
      );
      full = (
        <Section title="Active ballot">
          <Surface>
            {motion?.topic ? <p className="committee__motion-topic">{motion.topic}</p> : null}
            {omniscient ? (
              <DataTable
                columns={[
                  { key: 'delegate', header: 'Delegate', width: 'minmax(160px, 1fr)', render: (d) => d.country },
                  {
                    key: 'vote',
                    header: 'Vote',
                    width: 'minmax(180px, 1fr)',
                    render: (d) => (
                      <StatusIndicator
                        tone={inv.votesCast.has(d.id) ? 'success' : 'neutral'}
                        label={inv.votesCast.has(d.id) ? 'Vote committed' : 'Vote pending'}
                      />
                    ),
                  },
                ]}
                rows={delegates}
                rowKey={(d) => d.id}
                dense
              />
            ) : (
              <p className="committee__note">Individual votes are private; the committed count is shown.</p>
            )}
          </Surface>
        </Section>
      );
      break;
    }
    case 'floor_requests': {
      const requested = inv.floorRequested.size;
      const requestedList = delegates.filter((delegate) => inv.floorRequested.has(delegate.id));
      headline = 'Floor requests';
      summary = omniscient
        ? `${requested} of ${delegates.length} ${delegates.length === 1 ? 'delegate has' : 'delegates have'} requested the floor.`
        : 'Waiting for floor requests.';
      procedure = (
        <DefinitionList
          items={[
            { term: 'Requests', detail: `${requested} of ${delegates.length}` },
            ...(omniscient && requestedList.length > 0 ? [{ term: 'Requested', detail: requestedList.map((d) => d.country).join(', '), wide: true }] : []),
          ]}
        />
      );
      break;
    }
    case 'recognition': {
      const seconds = motion?.speakerSeconds;
      headline = speakerCountry === '—' ? 'Recognition' : `${speakerCountry} has the floor`;
      summary = seconds !== undefined ? `The Chair recognized the delegate for a ${seconds}s speech slot.` : 'The Chair recognized the delegate for a speech slot.';
      procedure = (
        <DefinitionList
          items={[
            { term: 'Recognized', detail: speakerCountry },
            ...(seconds !== undefined ? [{ term: 'Speech slot', detail: `${seconds}s` }] : []),
          ]}
        />
      );
      break;
    }
    case 'speech': {
      const speechEvent = speechAtOrBefore(events, displayedStep);
      const seconds = motion?.speakerSeconds;
      headline = speakerCountry === '—' ? 'Speech' : `${speakerCountry} is speaking`;
      summary = seconds !== undefined ? `${seconds}s speech slot` : 'Speech slot';
      procedure = (
        <div className="committee__metrics">
          <Metric label="Speaker" value={speakerCountry} />
          {seconds !== undefined ? <Metric label="Speech slot" value={`${seconds}s`} /> : null}
        </div>
      );
      full = (
        <Section title="Active speech">
          <Surface className="committee__speech">
            {speechEvent?.content ? (
              <p className="committee__speech-text">{speechEvent.content}</p>
            ) : (
              <p className="committee__note">The delivered speech will appear here once the step commits.</p>
            )}
            {speechEvent && speechEvent.content.length > 600 ? (
              <button type="button" className="btn btn--sm" onClick={() => onReadInTranscript(speechEvent.id)}>
                <ScrollText size={14} />Read full entry in Transcript
              </button>
            ) : null}
            <p className="committee__note">
              Speech by {speakerCountry} · {speechEvent ? `recorded at step ${stepFromId(speechEvent.stepId)}` : 'no delivered speech yet'}
            </p>
          </Surface>
        </Section>
      );
      break;
    }
    case 'listener_batch': {
      const sourceSpeech = speechAtOrBefore(events, displayedStep);
      const totalListeners = Math.max(0, delegates.length - 1);
      const sourceId = sourceSpeech?.actorId && delegates.some((delegate) => delegate.id === sourceSpeech.actorId) ? sourceSpeech.actorId : undefined;
      headline = speakerCountry === '—' ? 'Listeners' : `Delegates are processing ${speakerCountry}'s speech`;
      summary = omniscient
        ? `${inv.listenDone.size} of ${totalListeners} ${totalListeners === 1 ? 'delegate' : 'delegates'} complete.`
        : 'The listener batch is running.';
      procedure = (
        <div className="committee__metrics">
          <Metric label="Listeners complete" value={`${inv.listenDone.size} of ${totalListeners}`} />
          <Metric label="Listening" value={String(inv.listenRunning.size)} tone={inv.listenRunning.size > 0 ? 'active' : 'neutral'} />
          <Metric label="Retries" value={String(inv.listenFailed.size)} tone={inv.listenFailed.size > 0 ? 'warning' : 'neutral'} />
        </div>
      );
      full = (
        <Section title="Listener batch">
          {sourceSpeech?.content ? (
            <Surface className="committee__speech">
              <span className="committee__block-label">Source speech · {delegateCountry(delegates, sourceSpeech.actorId)}</span>
              <p className="committee__speech-text committee__speech-text--source">{sourceSpeech.content}</p>
            </Surface>
          ) : null}
          {omniscient ? (
            <DataTable
              columns={[
                { key: 'delegate', header: 'Delegate', width: 'minmax(160px, 1fr)', render: (d) => d.country },
                {
                  key: 'status',
                  header: 'Status',
                  width: 'minmax(200px, 1.2fr)',
                  render: (d) => (
                    <StatusIndicator
                      tone={inv.listenFailed.has(d.id) ? 'danger' : inv.listenRunning.has(d.id) ? 'active' : inv.listenDone.has(d.id) ? 'success' : 'neutral'}
                      label={inv.listenFailed.has(d.id) ? 'Failed — retrying' : inv.listenRunning.has(d.id) ? 'Listening' : inv.listenDone.has(d.id) ? 'Complete' : 'Waiting'}
                    />
                  ),
                },
              ]}
              rows={delegates.filter((delegate) => delegate.id !== sourceId)}
              rowKey={(d) => d.id}
            />
          ) : (
            <p className="committee__note">Per-delegate listener state is private while the batch runs.</p>
          )}
        </Section>
      );
      break;
    }
    case 'caucus': {
      const point = state?.pendingPoint;
      headline = 'Points';
      summary = point
        ? `A point of ${title(point.pointType)} is pending from ${delegateCountry(delegates, point.delegateId)}.`
        : `The caucus is in ${title(run.phase)}.`;
      procedure = point ? (
        <DefinitionList
          items={[
            { term: 'Point type', detail: title(point.pointType) },
            { term: 'From', detail: delegateCountry(delegates, point.delegateId) },
            { term: 'Target', detail: point.target || '—' },
            { term: 'Content', detail: point.content || '—', wide: true },
          ]}
        />
      ) : (
        <p className="committee__note">No point is pending; the caucus is in {title(run.phase)}.</p>
      );
      break;
    }
    case 'compaction': {
      const compactEvent = ev.compactEvent;
      const affected = compactAffected(compactEvent, delegates);
      const generation = compactGeneration(compactEvent);
      const briefRaw = compactEvent?.payload.briefLength;
      const briefLength = typeof briefRaw === 'number' ? briefRaw : undefined;
      headline = 'Session compacted';
      summary = compactEvent
        ? `${affected} received a compacted conference session.${generation ? ` Session ${compactId(generation.old)} was replaced.` : ''} Authoritative memories remain preserved.`
        : 'A delegate received a compacted conference session. Authoritative memories remain preserved.';
      procedure = (
        <>
          <div className="committee__metrics">
            <Metric label="Affected delegate" value={affected} />
            {generation ? <Metric label="Generation" value={`${generation.old.slice(-4)} → ${generation.next}`} /> : null}
            {briefLength !== undefined ? <Metric label="Preserved brief" value={`${briefLength.toLocaleString()} chars`} /> : null}
          </div>
          <p className="committee__note">
            Authoritative memories remain preserved; the affected session's brief is retained and reloaded on the next opportunity.
          </p>
          <button type="button" className="btn" onClick={onInspectState}>
            <Wrench size={15} />Inspect context in Diagnostics
          </button>
        </>
      );
      break;
    }
    case 'pausing': {
      headline = 'Pausing after the current step';
      summary = 'The run will pause once the current step is committed.';
      procedure = <p className="committee__note">The pause command was accepted; the run finishes the active step before stopping.</p>;
      break;
    }
    case 'empty':
    case 'complete':
    case 'failed':
    case 'paused':
      break;
  }

  return (
    <>
      <CommitteeHeader eyebrow="LIVE" headline={headline} summary={summary} position={`Step ${displayedStep} of ${latestStep}`} />
      <div className="committee__grid">
        <Surface className="committee__panel">
          <Section title="Current procedure">{procedure}</Section>
        </Surface>
        <Surface className="committee__panel">
          <Section title="Run facts">
            <DefinitionList items={liveRunFacts(run, state, delegates, omniscient, phase)} />
          </Section>
        </Surface>
      </div>
      {full ? <div className="committee__full">{full}</div> : null}
    </>
  );
}

function liveRunFacts(
  run: Run,
  state: ProceduralState | undefined,
  delegates: Delegate[],
  omniscient: boolean,
  phase: CommitteePhase,
): DefItem[] {
  const pausing = phase === 'pausing';
  const items: DefItem[] = [
    { term: 'Status', detail: <StatusIndicator tone={pausing ? 'active' : statusTone(run.status)} label={pausing ? 'Pausing' : title(run.status)} /> },
    { term: 'Phase', detail: phaseLabel(run.phase) },
    { term: 'Committed step', detail: String(run.stepSeq), mono: true },
    { term: 'Execution mode', detail: title(run.mode) },
    { term: 'Visibility mode', detail: omniscient ? 'Omniscient Debug' : 'Public View' },
  ];
  if (state?.currentSpeaker && (phase === 'recognition' || phase === 'speech' || phase === 'listener_batch')) {
    items.push({ term: 'Current speaker', detail: delegateCountry(delegates, state.currentSpeaker) });
  }
  if (state?.caucusRemaining !== undefined) {
    const remaining = clockText(run, state);
    if (remaining) items.push({ term: 'Caucus remaining', detail: remaining });
  }
  if (state?.selectedMotion) {
    items.push({ term: 'Motion topic', detail: state.selectedMotion.topic, wide: true });
  }
  if (phase === 'preparation' && state) {
    items.push({ term: 'Delegates prepared', detail: `${(state.prepared ?? []).length} of ${delegates.length}` });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Failed state
// ---------------------------------------------------------------------------

function FailedView(props: {
  run: Run;
  delegates: Delegate[];
  events: TraceEvent[];
  displayedStep: number;
  omniscient: boolean;
}) {
  const { run, delegates, events, displayedStep } = props;
  const latest = newestEventAtStep(events, displayedStep) ?? events[events.length - 1];

  return (
    <>
      <CommitteeHeader
        eyebrow="FAILED"
        headline={`Run failed during ${phaseLabel(run.phase).toLowerCase()}`}
        summary={`Failure at committed step ${run.stepSeq} · the run can be resumed from the last safe step.`}
        position={`Step ${run.stepSeq}`}
      />
      <div className="committee__grid">
        <Surface className="committee__panel">
          <Section title="Latest record">
            {latest ? <PublicEntry event={latest} delegates={delegates} /> : <p className="committee__note">No record was committed before the failure.</p>}
          </Section>
        </Surface>
        <Surface className="committee__panel">
          <Section title="Run facts">
            <DefinitionList
              items={[
                { term: 'Status', detail: <StatusIndicator tone="danger" label="Failed" /> },
                { term: 'Phase', detail: phaseLabel(run.phase) },
                { term: 'Committed step', detail: String(run.stepSeq), mono: true },
                { term: 'Execution mode', detail: title(run.mode) },
                { term: 'Visibility mode', detail: props.omniscient ? 'Omniscient Debug' : 'Public View' },
                { term: 'Last updated', detail: formatDate(run.updatedAt) },
              ]}
            />
          </Section>
        </Surface>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Historical selected-step record (§9.5)
// ---------------------------------------------------------------------------

type DeltaField = { label: string; render: (state: ProceduralState, delegates: Delegate[]) => string };

/** Curated procedural fields compared between the previous and current committed state. */
const DELTA_FIELDS: DeltaField[] = [
  { label: 'Prepared delegates', render: (s) => `${(s.prepared ?? []).length}` },
  { label: 'Current speaker', render: (s, delegates) => (s.currentSpeaker ? delegateCountry(delegates, s.currentSpeaker) : '—') },
  { label: 'Prior speaker', render: (s, delegates) => (s.priorSpeaker ? delegateCountry(delegates, s.priorSpeaker) : '—') },
  { label: 'Caucus remaining', render: (s) => (s.caucusRemaining === undefined ? '—' : `${s.caucusRemaining}s`) },
  { label: 'Motion topic', render: (s) => s.selectedMotion?.topic ?? '—' },
  { label: 'Speaker slot', render: (s) => (s.selectedMotion?.speakerSeconds === undefined ? '—' : `${s.selectedMotion.speakerSeconds}s`) },
  { label: 'Caucus duration', render: (s) => (s.selectedMotion?.totalSeconds === undefined ? '—' : `${s.selectedMotion.totalSeconds}s`) },
  { label: 'Motions under consideration', render: (s) => `${s.motionIds?.length ?? 0}` },
  { label: 'Motions ordered', render: (s) => `${s.orderedMotionIds?.length ?? 0}` },
  { label: 'Motion cursor', render: (s) => (s.motionCursor === undefined ? '—' : String(s.motionCursor)) },
  { label: 'Pending point', render: (s) => (s.pendingPoint ? title(s.pendingPoint.pointType) : '—') },
];

function HistoricalRecord(props: {
  run: Run;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  events: TraceEvent[];
  selectedStep?: ResolutionStep | undefined;
  step: number;
  latestStep: number;
  live: boolean;
  omniscient: boolean;
  onReadInTranscript: (eventId: string) => void;
  onExport: () => void;
}) {
  const { run, state, delegates, events, selectedStep, step, latestStep, live, omniscient, onReadInTranscript, onExport } = props;

  const event = newestEventAtStep(events, step);
  const fallback = !event && selectedStep ? selectedStep : undefined;
  const publicAtStep = events.filter((item) => item.visibility === 'public' && stepFromId(item.stepId) === step);

  // State delta: compare the snapshot at this step against the previous one.
  const prevStep = step >= 2 ? step - 1 : null;
  const prevQuery = useQuery({
    queryKey: ['committee-prev-state', run.id, prevStep],
    queryFn: () => request<ProceduralState>(`/api/v1/runs/${run.id}/state?stepSeq=${prevStep}`),
    enabled: prevStep !== null,
  });
  const deltaRows = useMemo(() => {
    if (prevStep === null || !prevQuery.data || !state) return null;
    const rows: Array<{ field: string; before: string; after: string }> = [];
    for (const field of DELTA_FIELDS) {
      const before = field.render(prevQuery.data, delegates);
      const after = field.render(state, delegates);
      if (before !== after) rows.push({ field: field.label, before, after });
    }
    return rows;
  }, [prevQuery.data, state, delegates, prevStep]);

  const headline = event ? eventLabel(event.type) : fallback ? eventLabel(fallback.type) : `Step ${step}`;

  const metadata: Array<{ label: string; value: ReactNode }> = [];
  if (event) {
    metadata.push(
      { label: 'Step', value: <span className="mono">{step}</span> },
      { label: 'Actor', value: actorLabel(event.actorId) ?? (event.type.startsWith('chair.') ? 'Chair' : '—') },
      {
        label: 'Event type',
        value: (
          <>
            <span>{eventLabel(event.type)}</span> <span className="mono event-metadata__key">{event.type}</span>
          </>
        ),
      },
      { label: 'Visibility', value: <Badge kind={event.visibility === 'public' ? 'public' : 'debug'}>{visibilityLabel(event.visibility)}</Badge> },
      { label: 'Created', value: formatDate(event.createdAt) },
      ...payloadFields(event).map((item) => ({ label: item.label, value: <span className="mono">{item.value}</span> })),
    );
  }

  return (
    <>
      <CommitteeHeader
        eyebrow="HISTORICAL RECORD"
        headline={headline}
        summary={event || fallback ? `Resolved at step ${step} of ${latestStep}` : 'No resolved event is available for this step.'}
        actions={<ActionButton label="Export trace" icon={<Download size={15} />} live={live} onAction={onExport} />}
      />
      {event ? (
        <>
          <div className="event-metadata">
            {metadata.map((item) => (
              <div className="event-metadata__field" key={item.label}>
                <span className="event-metadata__label">{item.label}</span>
                <span className="event-metadata__value">{item.value}</span>
              </div>
            ))}
          </div>

          {event.content ? (
            <Section title="Result">
              {event.content.includes('\n') ? (
                <p className="committee__result committee__result--block">{event.content}</p>
              ) : (
                <p className="committee__result">{event.content}</p>
              )}
            </Section>
          ) : null}

          <Section title="Public transcript entry">
            {publicAtStep.length > 0 ? (
              <div className="committee__records">
                {publicAtStep.map((entry) => <PublicEntry key={entry.id} event={entry} delegates={delegates} />)}
              </div>
            ) : event.visibility !== 'public' ? (
              <Surface>
                <p className="committee__note">
                  This is an internal {visibilityLabel(event.visibility).toLowerCase()} record.
                  <button type="button" className="btn btn--sm committee__inline-action" onClick={() => onReadInTranscript(event.id)}>
                    <ScrollText size={14} />Open transcript entry
                  </button>
                </p>
              </Surface>
            ) : (
              <p className="committee__note">No public entry was recorded at this step.</p>
            )}
          </Section>

          <Section title="State delta">
            {prevStep === null ? (
              <EmptyState icon={<ListChecks size={18} />} title="Delta unavailable" text="This is the first committed step; there is no prior state to diff against." />
            ) : deltaRows === null ? (
              <p className="committee__note">Loading the previous committed state…</p>
            ) : deltaRows.length === 0 ? (
              <EmptyState icon={<ListChecks size={18} />} title="No field-level changes" text="The committed state is identical to the previous step across the curated fields." />
            ) : (
              <DataTable
                columns={[
                  { key: 'field', header: 'Field', width: 'minmax(160px, 1fr)', render: (row) => row.field },
                  { key: 'before', header: 'Before', width: 'minmax(200px, 1.2fr)', render: (row) => row.before },
                  { key: 'after', header: 'After', width: 'minmax(200px, 1.2fr)', render: (row) => row.after },
                ]}
                rows={deltaRows}
                rowKey={(row) => row.field}
                dense
              />
            )}
          </Section>

          <Section title="Evidence">
            <Surface className="committee__evidence">
              <p className="committee__evidence-key">
                <span className="mono">{event.type}</span>
                <span className="committee__rawkey-id">· {event.id}</span>
              </p>
              {event.content ? <p className="committee__evidence-text">{event.content}</p> : null}
              {Object.keys(event.payload ?? {}).length > 0 ? (
                <pre className="committee__evidence-payload">{prettyJson(event.payload)}</pre>
              ) : null}
            </Surface>
          </Section>
        </>
      ) : fallback ? (
        <div className="committee__grid">
          <Surface className="committee__panel">
            <Section title="Resolution">
              <DefinitionList
                items={[
                  { term: 'Step', detail: String(step), mono: true },
                  { term: 'Type', detail: eventLabel(fallback.type) },
                  { term: 'Status', detail: title(fallback.status) },
                  { term: 'Summary', detail: fallback.summary || '—', wide: true },
                ]}
              />
            </Section>
          </Surface>
          <Surface className="committee__panel">
            <Section title="Record">
              <p className="committee__note">
                {omniscient ? 'No trace event was recorded at this step.' : 'No public event was recorded at this step.'}
              </p>
            </Section>
          </Surface>
        </div>
      ) : (
        <EmptyState
          icon={<Gavel size={20} />}
          title={`No resolved event at step ${step}.`}
          text="The activity rail lists only resolved steps; pick a step with a recorded event."
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Event fact extraction (pure engine facts)
// ---------------------------------------------------------------------------

function plural(count: number, singular: string, other: string): string {
  return `${count} ${count === 1 ? singular : other}`;
}

function delegateCountry(delegates: Delegate[], id: string | null | undefined): string {
  if (!id) return '—';
  return delegates.find((delegate) => delegate.id === id)?.country ?? id;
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

/** Newest event whose step is exactly `step` (selected-event composition §9.5). */
function newestEventAtStep(events: TraceEvent[], step: number): TraceEvent | undefined {
  let found: TraceEvent | undefined;
  for (const event of events) {
    if (stepFromId(event.stepId) === step) found = event;
  }
  return found;
}

type EventFacts = {
  ballotResultEvent: TraceEvent | undefined;
  compactEvent: TraceEvent | undefined;
  speechCount: number;
  motionCount: number;
};

function buildEventFacts(events: TraceEvent[]): EventFacts {
  let ballotResultEvent: TraceEvent | undefined;
  let compactEvent: TraceEvent | undefined;
  let speechCount = 0;
  let motionCount = 0;
  for (const event of events) {
    if (event.type === 'motion.submitted') motionCount += 1;
    else if (event.type === 'speech.delivered') speechCount += 1;
    else if (event.type === 'chair.ballot_result') ballotResultEvent = event;
    else if (event.type === 'session.compacted') compactEvent = event;
  }
  return { ballotResultEvent, compactEvent, speechCount, motionCount };
}

type InvocationFacts = {
  motionSettled: Set<string>;
  floorRequested: Set<string>;
  listenDone: Set<string>;
  listenRunning: Set<string>;
  listenFailed: Set<string>;
  votesCast: Set<string>;
};

function buildInvocationFacts(invocations: Invocation[]): InvocationFacts {
  const motionSettled = new Set<string>();
  const floorRequested = new Set<string>();
  const listenDone = new Set<string>();
  const listenRunning = new Set<string>();
  const listenFailed = new Set<string>();
  const votesCast = new Set<string>();
  for (const item of invocations) {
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
  return { motionSettled, floorRequested, listenDone, listenRunning, listenFailed, votesCast };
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
  const raw = compactEvent?.payload.fromGeneration;
  const from = typeof raw === 'string' ? raw : undefined;
  if (!from) return undefined;
  const match = SESSION_GENERATION_PATTERN.exec(from);
  const next = match?.[2] ? String(Number(match[2]) + 1) : '—';
  return { old: from, next };
}

function lastEventOfType(events: TraceEvent[], ...types: string[]): TraceEvent | undefined {
  const wanted = new Set(types);
  let found: TraceEvent | undefined;
  for (const event of events) {
    if (wanted.has(event.type)) found = event;
  }
  return found;
}

function elapsedLabel(run: Run, state: ProceduralState | undefined): string {
  const text = clockText(run, state);
  if (text) return text;
  const start = Date.parse(run.createdAt);
  const end = Date.parse(run.updatedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return '—';
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `Elapsed ${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

function countByDelegate(invocations: Invocation[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of invocations) {
    map.set(item.delegate_id, (map.get(item.delegate_id) ?? 0) + 1);
  }
  return map;
}

function latestContextByDelegate(readings: ContextReading[]): Map<string, ContextReading> {
  const map = new Map<string, ContextReading>();
  for (const reading of readings) {
    const current = map.get(reading.delegateId);
    if (current === undefined || reading.createdAt > current.createdAt) map.set(reading.delegateId, reading);
  }
  return map;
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

/** Payload keys surfaced as artifacts / metadata facts (motion ids etc. are noise). */
const ARTIFACT_LABELS: Readonly<Record<string, string>> = {
  count: 'Count',
  listeners: 'Listeners',
  failed: 'Failed',
  motionIds: 'Motions',
  requesters: 'Requesters',
  speakerSeconds: 'Speaker slot',
  totalSeconds: 'Caucus duration',
  wordCount: 'Words',
  codePoints: 'Code points',
  sourceReads: 'Source reads',
  briefLength: 'Brief length',
  fromGeneration: 'Previous session',
  revision: 'Revision',
  sessionIds: 'Sessions',
};

/** Compact payload facts for the current-step events table (paused §9.3). */
function payloadArtifacts(event: TraceEvent): string[] {
  const payload = event.payload ?? {};
  const out: string[] = [];
  for (const key of Object.keys(ARTIFACT_LABELS)) {
    const value = payload[key];
    if (Array.isArray(value)) out.push(`${key}: ${value.length}`);
    else if (typeof value === 'number' || typeof value === 'string') out.push(`${key}: ${value}`);
  }
  return out;
}

/** Payload facts as labelled metadata fields (historical record §9.5). */
function payloadFields(event: TraceEvent): Array<{ label: string; value: string }> {
  const payload = event.payload ?? {};
  const out: Array<{ label: string; value: string }> = [];
  for (const key of Object.keys(ARTIFACT_LABELS)) {
    const value = payload[key];
    if (Array.isArray(value)) out.push({ label: ARTIFACT_LABELS[key]!, value: String(value.length) });
    else if (typeof value === 'number' || typeof value === 'string') out.push({ label: ARTIFACT_LABELS[key]!, value: String(value) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Shared entry rendering
// ---------------------------------------------------------------------------

function PublicEntry(props: { event: TraceEvent; delegates: Delegate[] }) {
  const { event, delegates } = props;
  const actor =
    actorLabel(event.actorId) ??
    (event.type.startsWith('chair.') ? 'Chair' : event.actorId ? delegateCountry(delegates, event.actorId) : undefined);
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
