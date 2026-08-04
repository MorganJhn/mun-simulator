import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import {
  Activity,
  AlertCircle,
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Clipboard,
  Clock3,
  Command,
  Database,
  Download,
  Eye,
  EyeOff,
  FileJson,
  Gauge,
  Gavel,
  History,
  ListFilter,
  Menu,
  MessageSquareText,
  PanelLeft,
  PanelRight,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  Users,
  Vote,
  X,
} from 'lucide-react';
import { queryClient } from './query.js';
import { ActivityBoard, type OrderEntry, type SpeechOutcome } from './components/ActivityBoard.js';
import { ContextLoadChart, EventRail, PhaseProgress, ProcedureTimeline } from './components/Visualizations.js';
import {
  compactId,
  copyText,
  fallbackDraft,
  formatDate,
  formatTime,
  request,
  settingsStorageKey,
  stepFromId,
  title,
} from './lib.js';
import type {
  ContextReading,
  Delegate,
  DelegateDebug,
  DraftSettings,
  EventFilter,
  ExportArtifact,
  InspectorTab,
  IntegrityReport,
  Invocation,
  Limits,
  MobilePanel,
  Page,
  ProceduralState,
  ProviderConfig,
  ProviderMessage,
  ResolutionStep,
  Run,
  RuntimeSettings,
  ScenarioSummary,
  TraceEvent,
  ToolCallRecord,
} from './types.js';

const selectedRunKey = 'mun-harness:selected-run';

function restoreSelectedRun(): Run | undefined {
  try {
    const value = sessionStorage.getItem(selectedRunKey);
    return value === null ? undefined : JSON.parse(value) as Run;
  } catch {
    return undefined;
  }
}

function restoreDraft(): DraftSettings | undefined {
  try {
    const value = localStorage.getItem(settingsStorageKey);
    if (value === null) return undefined;
    const parsed = JSON.parse(value) as DraftSettings;
    return parsed.provider && parsed.limits ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function pageFromHash(): Page {
  if (window.location.hash === '#runs') return 'runs';
  if (window.location.hash === '#settings') return 'settings';
  return 'workspace';
}

function draftFromRuntime(settings: RuntimeSettings): DraftSettings {
  const defaults = fallbackDraft();
  return {
    provider: {
      endpoint: settings.provider.endpoint,
      model: settings.provider.model,
      reasoningEffort: settings.provider.reasoningEffort,
      timeoutSeconds: settings.provider.timeoutSeconds,
      opportunityTimeoutSeconds: settings.provider.opportunityTimeoutSeconds,
      concurrency: settings.provider.concurrency,
    },
    limits: defaults.limits,
  };
}

function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.matches('input, textarea, select, [contenteditable="true"]');
}

function StatusMark({ status }: { status: string | undefined }) {
  return <span className={`status-mark status-${status ?? 'idle'}`} aria-hidden="true" />;
}

function LoadingLines({ rows = 4 }: { rows?: number }) {
  return <div className="loading-lines" aria-label="Loading">{Array.from({ length: rows }, (_, index) => <i key={index} />)}</div>;
}

function AppHeader({ page, run, scenario, phase, live, omniscient, onNavigate, onToggleMode }: {
  page: Page;
  run?: Run | undefined;
  scenario?: ScenarioSummary | undefined;
  phase?: string | undefined;
  live: boolean;
  omniscient: boolean;
  onNavigate: (page: Page) => void;
  onToggleMode: () => void;
}) {
  return (
    <header className="app-header">
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <button type="button" className="brand" onClick={() => onNavigate('workspace')} aria-label="Open MUN Harness workspace">
        <span className="brand-mark"><Activity size={17} /></span>
        <span><strong>MUN</strong><small>Agent Harness</small></span>
      </button>
      <nav className="primary-nav" aria-label="Primary navigation">
        <button type="button" aria-current={page === 'runs' ? 'page' : undefined} onClick={() => onNavigate('runs')}>Runs</button>
        <button type="button" aria-current={page === 'workspace' ? 'page' : undefined} onClick={() => onNavigate('workspace')}>Live committee</button>
        <button type="button" aria-current={page === 'settings' ? 'page' : undefined} onClick={() => onNavigate('settings')}>Settings</button>
      </nav>
      <div className="header-run-status" aria-label="Current run status">
        <span className="header-run-status__state"><StatusMark status={run?.status} /><b>{live ? title(run?.status) : 'Historical'}</b></span>
        <span className="header-divider" />
        <span className="mode-label">{run?.mode ?? 'No run'}</span>
        <span className="header-run-status__committee"><strong>{scenario?.committee ?? 'No committee selected'}</strong><small title={scenario?.agenda}>{scenario?.agenda ?? 'Create or open a run'}</small></span>
        <span className="phase-label">{title(phase)}</span>
        {run ? <span className="step-label">STEP {run.stepSeq}</span> : null}
      </div>
      <button type="button" className={`observer-button${omniscient ? ' is-debug' : ''}`} onClick={onToggleMode} aria-label={omniscient ? 'Omniscient Debug' : 'Public View'}>
        {omniscient ? <Eye size={16} /> : <EyeOff size={16} />}
        <span>{omniscient ? 'Debug' : 'Public'}</span>
      </button>
    </header>
  );
}

function CreateRunForm({ scenarios, scenarioId, seed, mode, mockProfile, draft, providerReady, pending, error, onScenario, onSeed, onMode, onMockProfile, onCreate, onSettings }: {
  scenarios: ScenarioSummary[];
  scenarioId: string;
  seed: string;
  mode: 'mock' | 'provider';
  mockProfile: 'happy_path' | 'no_action' | 'fault_injection';
  draft: DraftSettings;
  providerReady?: boolean | undefined;
  pending: boolean;
  error?: string | undefined;
  onScenario: (value: string) => void;
  onSeed: (value: string) => void;
  onMode: (value: 'mock' | 'provider') => void;
  onMockProfile: (value: 'happy_path' | 'no_action' | 'fault_injection') => void;
  onCreate: () => void;
  onSettings: () => void;
}) {
  const selectedScenario = scenarios.find((item) => item.id === scenarioId);
  const providerUnavailable = mode === 'provider' && providerReady === false;
  return (
    <form className="create-run-form" onSubmit={(event) => { event.preventDefault(); onCreate(); }}>
      <div className="form-section-heading"><span>Run definition</span><small>Configuration becomes immutable after creation.</small></div>
      <label className="field field-wide">Scenario<select value={scenarioId} onChange={(event) => onScenario(event.target.value)}>{scenarios.length ? scenarios.map((scenario) => <option key={scenario.id} value={scenario.id}>{scenario.name}</option>) : <option value="paros-2024">PAROS 2024</option>}</select></label>
      {selectedScenario ? <div className="scenario-brief"><Gavel size={16} /><span><strong>{selectedScenario.committee}</strong><small>{selectedScenario.agenda} · {selectedScenario.delegates} delegates</small></span></div> : null}
      <div className="form-grid">
        <label className="field">Seed<input aria-label="Seed" value={seed} maxLength={128} placeholder="Scenario default" onChange={(event) => onSeed(event.target.value)} /></label>
        <label className="field">Execution<select value={mode} onChange={(event) => onMode(event.target.value as 'mock' | 'provider')}><option value="mock">Deterministic mock</option><option value="provider">OpenCode Go provider</option></select></label>
      </div>
      {mode === 'mock' ? (
        <label className="field field-wide">Mock behavior<select value={mockProfile} onChange={(event) => onMockProfile(event.target.value as 'happy_path' | 'no_action' | 'fault_injection')}><option value="happy_path">Happy path</option><option value="no_action">No action</option><option value="fault_injection">Fault injection</option></select></label>
      ) : (
        <div className={`provider-brief${providerUnavailable ? ' has-error' : ''}`}>
          <span><Radio size={15} /><strong>{draft.provider.model}</strong> · {draft.provider.reasoningEffort} reasoning</span>
          <button type="button" onClick={onSettings}>Edit setup</button>
          <small>{providerUnavailable ? 'The API server has no provider key.' : `${draft.provider.concurrency} concurrent calls · ${draft.provider.timeoutSeconds}s timeout`}</small>
        </div>
      )}
      <button className="primary-action create-action" type="submit" disabled={pending || providerUnavailable}><Plus size={16} />{pending ? 'Creating run…' : 'Create run'}</button>
      {error ? <p className="inline-error" role="alert"><AlertCircle size={15} />{error}</p> : null}
      <div className="run-provider-status"><span><StatusMark status={providerReady ? 'completed' : 'failed'} /><span><strong>{providerReady ? 'Provider credential ready' : 'Provider credential missing'}</strong><small>OpenCode Go · {draft.provider.model}</small></span></span><button type="button" onClick={onSettings}>View setup</button></div>
    </form>
  );
}

function RunsPage({ runs, runsLoading, scenarios, form, onOpen, onResume, onExport }: {
  runs: Run[];
  runsLoading: boolean;
  scenarios: ScenarioSummary[];
  form: React.ReactNode;
  onOpen: (run: Run) => void;
  onResume: (run: Run) => void;
  onExport: (run: Run) => void;
}) {
  const integrityQueries = useQueries({ queries: runs.map((run) => ({ queryKey: ['integrity', run.id], queryFn: () => request<IntegrityReport>(`/api/v1/runs/${run.id}/integrity`) })) });
  const exportQueries = useQueries({ queries: runs.map((run) => ({ queryKey: ['exports', run.id], queryFn: () => request<ExportArtifact[]>(`/api/v1/runs/${run.id}/exports`) })) });
  return (
    <section className="runs-page page-surface" aria-labelledby="runs-title">
      <div className="page-heading">
        <div><span className="kicker">Simulation registry</span><h1 id="runs-title">Runs</h1><p>Create a deterministic run or return to a saved committee record.</p></div>
        <div className="page-heading__metric"><strong>{runs.length}</strong><span>stored runs</span></div>
      </div>
      <div className="runs-layout">
        <aside className="run-builder" aria-label="Create run">{form}</aside>
        <section className="run-registry" aria-labelledby="registry-title">
          <div className="section-heading"><div><span className="kicker">Persistent records</span><h2 id="registry-title">Recent runs</h2></div><small>Integrity and export state come from the local API.</small></div>
          {runsLoading ? <LoadingLines rows={5} /> : runs.length === 0 ? (
            <div className="empty-state"><Database size={23} /><h3>No saved runs</h3><p>Create a run to start the audit record.</p></div>
          ) : (
            <div className="table-scroll">
              <table className="run-table">
                <thead><tr><th>Run</th><th>Status</th><th>Procedure</th><th>Mode</th><th>Created</th><th>Audit</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>{runs.map((run, index) => {
                  const scenario = scenarios.find((item) => item.id === run.config.scenarioId);
                  const integrity = integrityQueries[index]?.data;
                  const artifacts = exportQueries[index]?.data;
                  return (
                    <tr key={run.id}>
                      <td><button type="button" className="run-link" onClick={() => onOpen(run)}><strong>{scenario?.name ?? run.config.scenarioId}</strong><span title={run.id}>{compactId(run.id)}</span></button></td>
                      <td><span className="status-text"><StatusMark status={run.status} />{title(run.status)}</span></td>
                      <td><strong>{title(run.phase)}</strong><span>Step {run.stepSeq}</span></td>
                      <td><span className="mode-label">{run.mode}</span><small>{run.config.provider.model}</small></td>
                      <td><time dateTime={run.createdAt}>{formatDate(run.createdAt)}</time></td>
                      <td><span className={integrity?.ok ? 'audit-ok' : integrity ? 'audit-fail' : 'audit-pending'}>{integrity?.ok ? <ShieldCheck size={14} /> : integrity ? <AlertCircle size={14} /> : <RefreshCw size={14} />}{integrity?.ok ? 'Verified' : integrity ? 'Check failed' : 'Checking'}</span><small>{artifacts?.length ?? 0} exports</small></td>
                      <td><div className="row-actions"><button type="button" onClick={() => onOpen(run)}>Open</button><button type="button" aria-label={`Resume ${compactId(run.id)}`} onClick={() => onResume(run)} disabled={run.status === 'completed'}><RotateCcw size={14} /></button><button type="button" aria-label={`Export ${compactId(run.id)}`} onClick={() => onExport(run)}><Download size={15} /></button></div></td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </section>
  );
}

function ActiveStage({ run, scenario, state, delegates, selectedDelegateId, historicalStep, selectedStep, events, onSelectDelegate, onCreateRun }: {
  run?: Run | undefined;
  scenario?: ScenarioSummary | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  selectedDelegateId?: string | undefined;
  historicalStep?: number | undefined;
  selectedStep?: ResolutionStep | undefined;
  events: TraceEvent[];
  onSelectDelegate: (id: string) => void;
  onCreateRun: () => void;
}) {
  const speechData = useMemo(() => {
    const outcomes: Record<string, SpeechOutcome[]> = {};
    const order: OrderEntry[] = [];
    const pendingByDelegate = new Map<string, number>();
    for (const event of events) {
      const actor = event.actorId;
      if (!actor) continue;
      if (event.type === 'chair.speaker_recognized') {
        pendingByDelegate.set(actor, order.length);
        order.push({ delegateId: actor, outcome: 'pending' });
      } else if (event.type === 'speech.delivered' || event.type === 'chair.procedural_absence' || event.type === 'chair.speech_cutoff') {
        const index = pendingByDelegate.get(actor);
        if (index === undefined) continue;
        const outcome: SpeechOutcome = event.type === 'speech.delivered' ? 'delivered' : event.type === 'chair.speech_cutoff' ? 'cutoff' : 'absent';
        order[index] = { delegateId: actor, outcome };
        (outcomes[actor] ??= []).push(outcome);
        if (event.type !== 'speech.delivered') pendingByDelegate.delete(actor);
      }
    }
    return { outcomes, order };
  }, [events]);
  if (!run) {
    return <section className="active-stage empty-stage"><div className="empty-state"><Gavel size={26} /><h2>No active committee</h2><p>Create or open a run from the Runs page.</p><button type="button" className="primary-action empty-action" onClick={onCreateRun}><Plus size={15} />Create a run</button></div></section>;
  }
  const phase = historicalStep === undefined ? run.phase : selectedStep?.type ?? 'historical snapshot';
  const speaker = delegates.find((delegate) => delegate.id === state?.currentSpeaker);
  const prepared = state?.prepared?.length ?? 0;
  const motion = state?.selectedMotion;
  const wordBudget = motion ? Math.floor((motion.speakerSeconds / 60) * run.config.limits.speechRate) : undefined;
  let heading = title(phase);
  let summary = historicalStep === undefined ? 'The view shows the latest committed procedural state.' : `The observer is at committed step ${historicalStep}.`;
  if (run.phase === 'preparation') { heading = 'Delegate preparation'; summary = `${prepared} of ${delegates.length} delegates have completed preparation.`; }
  if (motion && ['motion_ballot', 'caucus_open', 'floor_window'].includes(run.phase)) { heading = motion.topic; summary = `${motion.totalSeconds} second moderated caucus · ${motion.speakerSeconds} seconds per speaker.`; }
  if (speaker && ['speaker_recognition', 'speech', 'listener_batch'].includes(run.phase)) { heading = speaker.country; summary = run.phase === 'listener_batch' ? 'Non-speakers are processing the committed speech.' : 'The Chair has recognized the current speaker.'; }
  if (run.phase === 'run_complete') { heading = 'Committee complete'; summary = 'The run has reached its deterministic terminal state.'; }
  return (
    <section className="active-stage" aria-labelledby="stage-title">
      <div className="active-stage__heading">
        <div><span className="kicker">{historicalStep === undefined ? 'Active stage' : `Historical step ${historicalStep}`}</span><h2 id="stage-title">{heading}</h2><p>{summary}</p></div>
        <div className="stage-sequence"><span>{historicalStep ?? run.stepSeq}</span><small>committed step</small></div>
      </div>
      <div className="stage-stat-grid">
        <div><span>Committee</span><strong>{scenario?.committee ?? run.config.scenarioId}</strong></div>
        <div><span>Current speaker</span><strong>{speaker?.country ?? 'None'}</strong></div>
        <div><span>Caucus time</span><strong>{typeof state?.caucusRemaining === 'number' ? `${state.caucusRemaining}s` : '—'}</strong></div>
        <div><span>Speech limit</span><strong>{motion ? `${motion.speakerSeconds}s · ${wordBudget} words` : '—'}</strong></div>
      </div>
      {motion ? <div className="motion-line"><Vote size={16} /><span><small>Selected motion</small><strong>{motion.topic}</strong></span><span>{motion.fallback ? 'Chair fallback' : 'Delegate motion'}</span></div> : null}
      <ActivityBoard delegates={delegates.map((delegate) => ({ ...delegate, prepared: state?.prepared?.includes(delegate.id) ?? false }))} currentSpeakerId={state?.currentSpeaker} selectedDelegateId={selectedDelegateId} caucusTotalSeconds={motion?.totalSeconds} caucusRemainingSeconds={state?.caucusRemaining} speechOutcomes={speechData.outcomes} speakingOrder={speechData.order} onSelect={onSelectDelegate} />
    </section>
  );
}

function TranscriptPanel({ events, delegates, showTimes, autoFollow, onShowTimes, onAutoFollow }: {
  events: TraceEvent[];
  delegates: Delegate[];
  showTimes: boolean;
  autoFollow: boolean;
  onShowTimes: (value: boolean) => void;
  onAutoFollow: (value: boolean) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<string>();
  useEffect(() => {
    if (autoFollow) listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [autoFollow, events.length]);
  const copyTranscript = async () => {
    try {
      await copyText(events.map((event) => `${event.publicSeq ?? event.eventSeq}. ${event.content}`).join('\n\n'));
      setNotice('Transcript copied.');
    } catch {
      setNotice('The browser could not copy the transcript.');
    }
  };
  return (
    <section className="transcript-panel" aria-labelledby="transcript-title">
      <div className="panel-heading transcript-toolbar">
        <div><span className="kicker">Public record</span><h2 id="transcript-title">Transcript</h2></div>
        <div className="toolbar-actions">
          <button type="button" aria-pressed={showTimes} onClick={() => onShowTimes(!showTimes)}><Clock3 size={14} />Times</button>
          <button type="button" aria-pressed={autoFollow} onClick={() => onAutoFollow(!autoFollow)}><ArrowDownToLine size={14} />Follow</button>
          <button type="button" onClick={() => void copyTranscript()} disabled={events.length === 0}><Clipboard size={14} />Copy</button>
        </div>
      </div>
      {notice ? <p className="copy-notice" role="status">{notice}</p> : null}
      <div className="transcript-list" ref={listRef}>
        {events.length === 0 ? <div className="empty-state compact"><MessageSquareText size={20} /><p>No public statements are committed.</p></div> : events.map((event) => (
          <article key={event.id} className={event.type.startsWith('chair.') ? 'is-chair' : ''}>
            <div className="transcript-index"><span>{String(event.publicSeq ?? event.eventSeq).padStart(2, '0')}</span>{showTimes ? <time>{formatTime(event.createdAt)}</time> : null}</div>
            <div><header><strong>{title(event.type)}</strong>{event.actorId ? <span>{delegates.find((delegate) => delegate.id === event.actorId)?.country ?? compactId(event.actorId)}</span> : <span>Chair / system</span>}</header><p>{event.content}</p>{event.type === 'chair.speech_cutoff' ? <small className="annotation">Chair cutoff recorded</small> : null}</div>
          </article>
        ))}
      </div>
      {!autoFollow && events.length ? <button type="button" className="jump-latest" onClick={() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' }); onAutoFollow(true); }}>Jump to latest <ArrowDownToLine size={14} /></button> : null}
    </section>
  );
}

function delegateStatus(delegate: Delegate, run: Run | undefined, state: ProceduralState | undefined, invocations: Invocation[]): string {
  if (run?.status === 'completed') return 'completed';
  if (state?.currentSpeaker === delegate.id) {
    if (run?.phase === 'speech') return 'speaking';
    if (run?.phase === 'listener_batch') return 'completed speech';
    return 'recognized';
  }
  const latest = invocations.filter((item) => item.delegate_id === delegate.id).at(-1);
  if (latest?.status === 'failed') return 'failed';
  if (latest?.status === 'running') {
    if (latest.reason.startsWith('preparation')) return 'preparing';
    if (latest.reason === 'listen_to_utterance') return 'listening';
    if (latest.reason === 'procedural_vote') return 'awaiting vote';
    if (latest.reason === 'floor_intent') return 'requesting floor';
    return 'invoking';
  }
  if (state?.prepared?.includes(delegate.id)) return 'prepared';
  return 'idle';
}

function Inspector({ tab, run, state, step, delegates, selectedDelegateId, delegateDebug, context, invocations, calls, toolCalls, omniscient, collapsed, onSetOpen, onTab, onDelegate, onMode }: {
  tab: InspectorTab;
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  step: number;
  delegates: Delegate[];
  selectedDelegateId?: string | undefined;
  delegateDebug?: DelegateDebug | undefined;
  context: ContextReading[];
  invocations: Invocation[];
  calls: ProviderMessage[];
  toolCalls: ToolCallRecord[];
  omniscient: boolean;
  collapsed: boolean;
  onSetOpen: (open: boolean) => void;
  onTab: (tab: InspectorTab) => void;
  onDelegate: (delegateId: string) => void;
  onMode: (omniscient: boolean) => void;
}) {
  const selected = delegates.find((delegate) => delegate.id === selectedDelegateId) ?? delegates[0];
  const latestContext = selected ? context.filter((reading) => reading.delegateId === selected.id).at(-1) : context.at(-1);
  const selectedInvocations = selected ? invocations.filter((item) => item.delegate_id === selected.id) : [];
  const selectedMessages = selected ? calls.filter((call) => selectedInvocations.some((item) => item.id === call.invocation_id)) : [];
  return (
    <aside className={`inspector-panel${collapsed ? ' is-collapsed' : ''}`} aria-label="Inspector">
      <button type="button" className="sidebar-rail" onClick={() => onSetOpen(true)} aria-label="Expand inspector" title="Expand inspector"><PanelRight size={16} /><span>Inspector</span></button>
      <div className="inspector-content">
        <div className="inspector-tabbar">
          <div className="inspector-tabs" role="tablist" aria-label="Inspector views">
            {(['state', 'delegates', 'context', 'calls'] as InspectorTab[]).map((item) => <button type="button" role="tab" key={item} aria-selected={tab === item} onClick={() => onTab(item)}>{item === 'state' ? <Gauge size={14} /> : item === 'delegates' ? <Users size={14} /> : item === 'context' ? <Database size={14} /> : <FileJson size={14} />}{title(item)}</button>)}
          </div>
          <button type="button" className="panel-toggle" onClick={() => onSetOpen(false)} aria-label="Collapse inspector" title="Collapse inspector"><ChevronRight size={15} /></button>
        </div>
      <div className="inspector-body">
        {tab === 'state' ? (
          <section className="inspector-view" aria-labelledby="state-title">
            <div className="panel-heading"><div><span className="kicker">Committed snapshot</span><h2 id="state-title">Procedure state</h2></div><span className="step-chip">Step {step}</span></div>
            <dl className="fact-list">
              <div><dt>Status</dt><dd>{title(run?.status)}</dd></div><div><dt>Phase</dt><dd>{title(run?.phase)}</dd></div><div><dt>Seed</dt><dd>{run?.seed ?? '—'}</dd></div><div><dt>Execution</dt><dd>{run ? `${run.mode} · ${run.config.provider.model}` : '—'}</dd></div><div><dt>Prepared</dt><dd>{state?.prepared?.length ?? 0} / {delegates.length}</dd></div><div><dt>Motions</dt><dd>{state?.motionIds?.length ?? 0}</dd></div><div><dt>Caucus remaining</dt><dd>{typeof state?.caucusRemaining === 'number' ? `${state.caucusRemaining}s` : '—'}</dd></div><div><dt>Current speaker</dt><dd>{delegates.find((delegate) => delegate.id === state?.currentSpeaker)?.country ?? 'None'}</dd></div>
            </dl>
            {state?.selectedMotion ? <section className="inspector-block"><span className="kicker">Motion in force</span><h3>{state.selectedMotion.topic}</h3><dl className="mini-facts"><div><dt>Total</dt><dd>{state.selectedMotion.totalSeconds}s</dd></div><div><dt>Speaker</dt><dd>{state.selectedMotion.speakerSeconds}s</dd></div><div><dt>Source</dt><dd>{state.selectedMotion.fallback ? 'Chair fallback' : 'Delegate'}</dd></div></dl></section> : null}
            {state?.pendingPoint ? <section className="inspector-block warning-block"><span className="kicker">Pending point</span><h3>{title(state.pendingPoint.pointType)}</h3><p>{state.pendingPoint.content}</p></section> : null}
            <details className="raw-disclosure"><summary>Raw deterministic state</summary><pre>{state ? JSON.stringify(state, null, 2) : 'No state loaded.'}</pre></details>
          </section>
        ) : null}
        {tab === 'delegates' ? (
          <section className="inspector-view" aria-labelledby="delegate-title">
            <div className="panel-heading"><div><span className="kicker">Stable roster order</span><h2 id="delegate-title">{selected?.country ?? 'Delegates'}</h2></div>{selected ? <span className="step-chip">Seat {selected.rosterPosition + 1}</span> : null}</div>
            <div className="delegate-roster">{delegates.map((delegate) => <button type="button" key={delegate.id} className={selected?.id === delegate.id ? 'is-selected' : ''} onClick={() => onDelegate(delegate.id)}><span className="delegate-index">{String(delegate.rosterPosition + 1).padStart(2, '0')}</span><span><strong>{delegate.country}</strong><small>{delegateStatus(delegate, run, state, invocations)}</small></span><span className="speech-total">{delegate.speakingCount}<small>speeches</small></span></button>)}</div>
            {selected ? <dl className="fact-list compact-list"><div><dt>Delegate ID</dt><dd title={selected.id}>{compactId(selected.id)}</dd></div><div><dt>Speaking count</dt><dd>{selected.speakingCount}</dd></div><div><dt>Invocations</dt><dd>{selectedInvocations.length}</dd></div><div><dt>Last status</dt><dd>{title(selectedInvocations.at(-1)?.status)}</dd></div></dl> : null}
            {omniscient && delegateDebug ? <div className="memory-sections"><details><summary><span>Research bank</span><small>r{delegateDebug.research.revision} · {delegateDebug.research.codePoints.toLocaleString()} cp</small></summary><pre>{delegateDebug.research.content || 'Empty.'}</pre></details><details><summary><span>Conference notebook</span><small>r{delegateDebug.notebook.revision} · {delegateDebug.notebook.codePoints.toLocaleString()} cp</small></summary><pre>{delegateDebug.notebook.content || 'Empty.'}</pre></details></div> : !omniscient ? <div className="privacy-note"><EyeOff size={16} /><p>Public View omits private delegate memory.</p></div> : null}
          </section>
        ) : null}
        {tab === 'context' ? (
          <section className="inspector-view" aria-labelledby="context-title">
            <div className="panel-heading"><div><span className="kicker">Recall utilization</span><h2 id="context-title">Context load</h2></div><span className="step-chip">300k ceiling</span></div>
            {omniscient ? <><ContextLoadChart readings={context} delegates={delegates} selectedDelegateId={selected?.id} onSelect={onDelegate} /><div className="context-selected"><span>{selected?.country ?? 'No delegate selected'}</span><strong>{(latestContext?.estimatedTokens ?? 0).toLocaleString()} <small>tokens</small></strong><p>{latestContext ? `${title(latestContext.level)} · ${latestContext.estimated ? 'Estimated count' : 'Exact count'}` : 'No committed provider call.'}</p></div><div className="threshold-key"><span><i className="normal" />Normal</span><span><i className="watch" />70% watch</span><span><i className="compact" />80% compact</span><span><i className="stop" />90% stop</span></div></> : <div className="privacy-note"><EyeOff size={16} /><p>Public View omits provider context telemetry.</p></div>}
          </section>
        ) : null}
        {tab === 'calls' ? (
          <section className="inspector-view" aria-labelledby="calls-title">
            <div className="panel-heading"><div><span className="kicker">Provider boundary</span><h2 id="calls-title">Calls</h2></div><span className="step-chip">{invocations.length} calls · {toolCalls.length} tools</span></div>
            {omniscient ? invocations.length === 0 ? <div className="empty-state compact"><Radio size={18} /><p>No provider invocations are committed.</p></div> : <div className="call-timeline">{invocations.slice().reverse().map((invocation) => {
              const delegate = delegates.find((item) => item.id === invocation.delegate_id);
              const messages = calls.filter((call) => call.invocation_id === invocation.id);
              const actions = toolCalls.filter((call) => call.invocationId === invocation.id);
              return <details key={invocation.id}><summary><span className={`call-status call-${invocation.status}`} /><span><strong>{delegate?.country ?? compactId(invocation.delegate_id)}</strong><small>{title(invocation.reason)} · {formatTime(invocation.created_at)}</small></span><b>{title(invocation.status)}</b></summary><div className="call-detail"><dl className="mini-facts"><div><dt>Stage</dt><dd>{title(invocation.stage)}</dd></div><div><dt>Messages</dt><dd>{messages.length}</dd></div><div><dt>Tool calls</dt><dd>{actions.length}</dd></div></dl>{actions.map((action) => <details className="tool-disclosure" key={action.id}><summary><span><Gavel size={13} />{title(action.name)}</span><b>{title(action.status)}</b></summary><div><span className="kicker">Arguments</span><pre>{action.argumentsJson}</pre><span className="kicker">Result</span><pre>{action.resultJson}</pre></div></details>)}{messages.map((message) => <details className="message-disclosure" key={message.id}><summary>{title(message.role)} response</summary><pre>{message.normalized_content || 'No normalized content.'}</pre>{message.raw_request_json ? <details className="raw-disclosure nested"><summary>Redacted request JSON</summary><pre>{message.raw_request_json}</pre></details> : null}{message.raw_response_json ? <details className="raw-disclosure nested"><summary>Redacted response JSON</summary><pre>{message.raw_response_json}</pre></details> : null}</details>)}</div></details>;
            })}</div> : <div className="privacy-note"><EyeOff size={16} /><p>Public View omits provider calls and raw records.</p></div>}
          </section>
        ) : null}
      </div>
      <div className="observer-mode" aria-label="Observer mode"><button type="button" aria-pressed={!omniscient} onClick={() => onMode(false)}><EyeOff size={14} />Public View</button><button type="button" aria-pressed={omniscient} onClick={() => onMode(true)}><Eye size={14} />Omniscient Debug</button></div>
      </div>
    </aside>
  );
}

function CommandDock({ run, live, displayedStep, latestStep, pending, onBack, onForward, onLive, onCommand, onPalette }: {
  run?: Run | undefined;
  live: boolean;
  displayedStep: number;
  latestStep: number;
  pending?: string | undefined;
  onBack: () => void;
  onForward: () => void;
  onLive: () => void;
  onCommand: (command: string) => void;
  onPalette: () => void;
}) {
  const terminal = run?.status === 'completed' || run?.status === 'failed';
  const available = Boolean(run) && live && !pending && !terminal;
  return (
    <footer className="command-dock" aria-label="Run controls">
      <div className="history-controls"><button type="button" onClick={onBack} disabled={!run || displayedStep <= 1 || Boolean(pending)}><ChevronLeft size={16} />Back</button><button type="button" onClick={onForward} disabled={live || displayedStep >= latestStep || Boolean(pending)}>Forward<ChevronRight size={16} /></button>{!live ? <button type="button" className="return-live" onClick={onLive} disabled={Boolean(pending)}><Radio size={14} />Return Live</button> : null}</div>
      <div className="observer-position"><History size={14} /><span>Observer</span><strong>{displayedStep} / {latestStep}</strong><i><b style={{ '--position': `${latestStep === 0 ? 0 : (displayedStep / latestStep) * 100}%` } as React.CSSProperties} /></i></div>
      <div className="run-controls"><button type="button" className="primary-action" onClick={() => onCommand('advance_one_step')} disabled={!available}><ChevronRight size={16} />{pending === 'advance_one_step' ? 'Advancing…' : 'Advance Event'}</button><button type="button" onClick={() => onCommand('run_to_pause')} disabled={!available}><Play size={15} />{pending === 'run_to_pause' ? 'Running…' : 'Run to Pause'}</button><button type="button" onClick={() => onCommand('pause')} disabled={!available}><Pause size={15} />Pause</button><button type="button" onClick={onPalette} aria-label="Open command menu"><Command size={15} /><kbd>⌘ K</kbd></button></div>
    </footer>
  );
}

function CommandPalette({ open, query, run, live, onQuery, onClose, onCommand, onNavigate, onReturnLive, onMode }: {
  open: boolean;
  query: string;
  run?: Run | undefined;
  live: boolean;
  onQuery: (value: string) => void;
  onClose: () => void;
  onCommand: (command: string) => void;
  onNavigate: (page: Page) => void;
  onReturnLive: () => void;
  onMode: (omniscient: boolean) => void;
}) {
  const actions = [
    { label: 'Advance one event', hint: 'Space', icon: ChevronRight, enabled: Boolean(run && live), run: () => onCommand('advance_one_step') },
    { label: 'Run to next pause', hint: 'Shift Enter', icon: Play, enabled: Boolean(run && live), run: () => onCommand('run_to_pause') },
    { label: 'Request pause', hint: 'P', icon: Pause, enabled: Boolean(run && live), run: () => onCommand('pause') },
    { label: 'Return to live edge', hint: '', icon: Radio, enabled: Boolean(run && !live), run: onReturnLive },
    { label: 'Open run registry', hint: '', icon: Database, enabled: true, run: () => onNavigate('runs') },
    { label: 'Open settings', hint: '', icon: Settings2, enabled: true, run: () => onNavigate('settings') },
    { label: 'Use Public View', hint: '', icon: EyeOff, enabled: true, run: () => onMode(false) },
    { label: 'Use Omniscient Debug', hint: '', icon: Eye, enabled: true, run: () => onMode(true) },
  ].filter((action) => action.label.toLowerCase().includes(query.toLowerCase()));
  if (!open) return null;
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="command-palette" role="dialog" aria-modal="true" aria-labelledby="command-title">
        <div className="command-search"><Search size={17} /><label className="sr-only" htmlFor="command-query">Search commands</label><input id="command-query" autoFocus value={query} onChange={(event) => onQuery(event.target.value)} placeholder="Search commands and views" /><button type="button" onClick={onClose} aria-label="Close command menu"><X size={16} /></button></div>
        <div className="command-results"><span id="command-title" className="kicker">Available actions</span>{actions.length ? actions.map((action) => <button type="button" key={action.label} disabled={!action.enabled} onClick={() => { action.run(); onClose(); }}><action.icon size={16} /><span>{action.label}</span>{action.hint ? <kbd>{action.hint}</kbd> : null}</button>) : <p>No command matches “{query}”.</p>}</div>
      </section>
    </div>
  );
}

function SettingsPage({ settings, draft, notice, probeResult, pending, onProvider, onLimit, onSave, onReset, onProbe }: {
  settings?: RuntimeSettings | undefined;
  draft: DraftSettings;
  notice?: string | undefined;
  probeResult?: Record<string, unknown> | undefined;
  pending?: string | undefined;
  onProvider: (name: keyof ProviderConfig, value: string | number) => void;
  onLimit: (name: keyof Limits, value: number) => void;
  onSave: () => void;
  onReset: () => void;
  onProbe: () => void;
}) {
  const configured = settings?.provider.apiKeyConfigured;
  return (
    <section className="settings-page page-surface" aria-labelledby="settings-title">
      <div className="page-heading"><div><span className="kicker">Runtime and defaults</span><h1 id="settings-title">Settings</h1><p>New runs use these values. Provider credentials remain in the API server process.</p></div><div className={`connection-summary ${configured ? 'is-ready' : 'is-missing'}`}><StatusMark status={configured ? 'completed' : 'failed'} /><span><strong>{configured ? 'Provider ready' : 'Provider key missing'}</strong><small>{settings ? `${settings.runtime.host}:${settings.runtime.port}` : 'Checking API server'}</small></span></div></div>
      <form className="settings-layout" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
        <nav className="settings-menu" aria-label="Settings sections"><a href="#provider-settings"><Radio size={15} />Provider</a><a href="#simulation-settings"><Gauge size={15} />Simulation limits</a><a href="#runtime-settings"><Database size={15} />Runtime</a></nav>
        <div className="settings-content">
          <section id="provider-settings" className="settings-section"><div className="section-heading"><div><span className="kicker">OpenCode Go</span><h2>Provider defaults</h2></div><button type="button" className="probe-button" onClick={onProbe} disabled={pending === 'probe' || !configured}><Radio size={14} />{pending === 'probe' ? 'Testing…' : 'Test connection'}</button></div><div className="field-grid"><label className="field field-wide">Endpoint<input aria-label="Provider endpoint" value={draft.provider.endpoint} onChange={(event) => onProvider('endpoint', event.target.value)} /></label><label className="field">Model<input aria-label="Provider model" value={draft.provider.model} onChange={(event) => onProvider('model', event.target.value)} /></label><label className="field">Reasoning<select aria-label="Reasoning effort" value={draft.provider.reasoningEffort} onChange={(event) => onProvider('reasoningEffort', event.target.value)}><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></select></label><label className="field">Call timeout<input aria-label="Provider timeout seconds" type="number" min="1" max="600" value={draft.provider.timeoutSeconds} onChange={(event) => onProvider('timeoutSeconds', Number(event.target.value))} /><small>seconds</small></label><label className="field">Opportunity timeout<input aria-label="Opportunity timeout seconds" type="number" min="1" max="3600" value={draft.provider.opportunityTimeoutSeconds} onChange={(event) => onProvider('opportunityTimeoutSeconds', Number(event.target.value))} /><small>seconds</small></label><label className="field">Concurrency<input aria-label="Provider concurrency" type="number" min="1" max="50" value={draft.provider.concurrency} onChange={(event) => onProvider('concurrency', Number(event.target.value))} /><small>parallel calls</small></label></div>{probeResult ? <div className="probe-results"><span className={probeResult.basicResponse === true ? 'passed' : 'failed'}>{probeResult.basicResponse === true ? <Check size={14} /> : <X size={14} />}Basic response</span><span className={probeResult.toolCall === true ? 'passed' : 'failed'}>{probeResult.toolCall === true ? <Check size={14} /> : <X size={14} />}Tool calls</span><span className={probeResult.strictSchema === true ? 'passed' : 'failed'}>{probeResult.strictSchema === true ? <Check size={14} /> : <X size={14} />}Strict schema</span></div> : null}</section>
          <section id="simulation-settings" className="settings-section"><div className="section-heading"><div><span className="kicker">Bounded execution</span><h2>Simulation limits</h2></div><small>These values are stored in each new run.</small></div><div className="field-grid limits-grid"><label className="field">Preparation continuations<input type="number" min="0" max="64" value={draft.limits.preparationContinuations} onChange={(event) => onLimit('preparationContinuations', Number(event.target.value))} /></label><label className="field">Source reads<input type="number" min="0" max="64" value={draft.limits.sourceReads} onChange={(event) => onLimit('sourceReads', Number(event.target.value))} /></label><label className="field">Research bank<input type="number" min="1" max="64000" value={draft.limits.bankCodePoints} onChange={(event) => onLimit('bankCodePoints', Number(event.target.value))} /><small>code points</small></label><label className="field">Conference notebook<input type="number" min="1" max="32000" value={draft.limits.notebookCodePoints} onChange={(event) => onLimit('notebookCodePoints', Number(event.target.value))} /><small>code points</small></label><label className="field">Conference continuations<input type="number" min="1" max="32" value={draft.limits.conferenceContinuations} onChange={(event) => onLimit('conferenceContinuations', Number(event.target.value))} /></label><label className="field">Speech rate<input type="number" min="1" max="400" value={draft.limits.speechRate} onChange={(event) => onLimit('speechRate', Number(event.target.value))} /><small>words per minute</small></label></div></section>
          <section id="runtime-settings" className="settings-section runtime-section"><div className="section-heading"><div><span className="kicker">Server process</span><h2>Runtime</h2></div><small>Read-only values from the API.</small></div><dl className="runtime-facts"><div><dt>API address</dt><dd>{settings ? `${settings.runtime.host}:${settings.runtime.port}` : '—'}</dd></div><div><dt>Provider adapter</dt><dd>{settings?.provider.id ?? '—'}</dd></div><div><dt>Credential</dt><dd>{configured ? 'Environment variable ready' : 'Set OPENCODE_GO_API_KEY and restart the API'}</dd></div><div><dt>Endpoint origin</dt><dd>{settings?.provider.endpoint ?? '—'}</dd></div></dl></section>
          <div className="settings-savebar"><div>{notice ? <p role="status"><CheckCircle2 size={15} />{notice}</p> : <span>Changes apply only to new runs.</span>}</div><button type="button" onClick={onReset}>Restore server defaults</button><button type="submit" className="primary-action"><CheckCircle2 size={15} />Save defaults</button></div>
        </div>
      </form>
    </section>
  );
}

export function App() {
  const savedDraft = useMemo(restoreDraft, []);
  const restoredRun = useMemo(restoreSelectedRun, []);
  const [runId, setRunId] = useState<string | undefined>(restoredRun?.id);
  const [selectedRun, setSelectedRun] = useState<Run | undefined>(restoredRun);
  const [page, setPage] = useState<Page>(pageFromHash);
  const [omniscient, setOmniscient] = useState(true);
  const [historicalStep, setHistoricalStep] = useState<number>();
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');
  const [tab, setTab] = useState<InspectorTab>('state');
  const [delegateId, setDelegateId] = useState<string>();
  const [scenarioId, setScenarioId] = useState('paros-2024');
  const [seed, setSeed] = useState('');
  const [mode, setMode] = useState<'mock' | 'provider'>('mock');
  const [mockProfile, setMockProfile] = useState<'happy_path' | 'no_action' | 'fault_injection'>('happy_path');
  const [draft, setDraft] = useState<DraftSettings>(savedDraft ?? fallbackDraft);
  const [hasSavedDraft, setHasSavedDraft] = useState(Boolean(savedDraft));
  const [settingsNotice, setSettingsNotice] = useState<string>();
  const [probeResult, setProbeResult] = useState<Record<string, unknown>>();
  const [createError, setCreateError] = useState<string>();
  const [commandError, setCommandError] = useState<string>();
  const [pending, setPending] = useState<string>();
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>('none');
  const [sidebarLeftOpen, setSidebarLeftOpen] = useState(true);
  const [sidebarRightOpen, setSidebarRightOpen] = useState(true);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [showTimes, setShowTimes] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);

  const runs = useQuery({ queryKey: ['runs'], queryFn: () => request<Run[]>('/api/v1/runs') });
  const scenarios = useQuery({ queryKey: ['scenarios'], queryFn: () => request<ScenarioSummary[]>('/api/v1/scenarios') });
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => request<RuntimeSettings>('/api/v1/settings') });
  const run = useQuery({ queryKey: ['run', runId], queryFn: () => request<Run>(`/api/v1/runs/${runId}`), enabled: Boolean(runId) });
  const events = useQuery({ queryKey: ['events', runId, omniscient], queryFn: () => request<TraceEvent[]>(`/api/v1/runs/${runId}/${omniscient ? 'events' : 'transcript'}`), enabled: Boolean(runId) });
  const state = useQuery({ queryKey: ['state', runId, historicalStep], queryFn: () => request<ProceduralState>(`/api/v1/runs/${runId}/state${historicalStep === undefined ? '' : `?stepSeq=${historicalStep}`}`), enabled: Boolean(runId) });
  const steps = useQuery({ queryKey: ['steps', runId], queryFn: () => request<ResolutionStep[]>(`/api/v1/runs/${runId}/steps`), enabled: Boolean(runId) });
  const delegates = useQuery({ queryKey: ['delegates', runId], queryFn: () => request<Delegate[]>(`/api/v1/runs/${runId}/delegates`), enabled: Boolean(runId) });
  const context = useQuery({ queryKey: ['context', runId], queryFn: () => request<ContextReading[]>(`/api/v1/runs/${runId}/context`), enabled: Boolean(runId && omniscient) });
  const invocations = useQuery({ queryKey: ['invocations', runId], queryFn: () => request<Invocation[]>(`/api/v1/runs/${runId}/invocations`), enabled: Boolean(runId && omniscient) });
  const calls = useQuery({ queryKey: ['calls', runId], queryFn: () => request<ProviderMessage[]>(`/api/v1/runs/${runId}/provider-calls`), enabled: Boolean(runId && omniscient) });
  const toolCalls = useQuery({ queryKey: ['tool-calls', runId], queryFn: () => request<ToolCallRecord[]>(`/api/v1/runs/${runId}/tool-calls`), enabled: Boolean(runId && omniscient) });

  const activeRun = run.data ?? selectedRun;
  const roster = delegates.data ?? [];
  const selectedDelegate = delegateId ?? roster[0]?.id;
  const scenario = scenarios.data?.find((item) => item.id === activeRun?.config.scenarioId);
  const delegateDebug = useQuery({ queryKey: ['delegate-debug', runId, selectedDelegate], queryFn: () => request<DelegateDebug>(`/api/v1/runs/${runId}/delegates/${selectedDelegate}/debug`), enabled: Boolean(runId && selectedDelegate && omniscient && tab === 'delegates') });
  const currentState = state.data;
  const latestStep = activeRun?.stepSeq ?? 0;
  const displayedStep = historicalStep ?? latestStep;
  const live = historicalStep === undefined;
  const selectedStep = steps.data?.find((item) => item.stepSeq === historicalStep);
  const viewPhase = historicalStep === undefined ? activeRun?.phase : selectedStep?.type;
  const displayedEvents = useMemo(() => events.data?.filter((item) => historicalStep === undefined || stepFromId(item.stepId) <= historicalStep) ?? [], [events.data, historicalStep]);
  const eventsByStep = useMemo(() => {
    const counts = new Map<number, number>();
    for (const item of events.data ?? []) counts.set(stepFromId(item.stepId), (counts.get(stepFromId(item.stepId)) ?? 0) + 1);
    return counts;
  }, [events.data]);
  const transcript = displayedEvents.filter((item) => item.visibility === 'public');

  const navigate = (next: Page) => {
    window.location.hash = next === 'runs' ? 'runs' : next === 'settings' ? 'settings' : 'workspace';
    setPage(next);
    setMobilePanel('none');
  };

  const selectRun = (item: Run) => {
    setRunId(item.id);
    setSelectedRun(item);
    setHistoricalStep(undefined);
    setEventFilter('all');
    setDelegateId(undefined);
    navigate('workspace');
  };

  const selectStep = (step: number) => {
    setHistoricalStep(step >= latestStep ? undefined : Math.max(1, step));
  };

  const selectDelegate = (id: string) => {
    setDelegateId(id);
    setTab('delegates');
    setMobilePanel('inspector');
  };

  const runCommand = async (targetRunId: string, type: string) => {
    const commandId = `web_${crypto.randomUUID()}`;
    setPending(type);
    setCommandError(undefined);
    try {
      await request(`/api/v1/runs/${targetRunId}/commands`, { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify({ commandId, type }) });
      await queryClient.invalidateQueries();
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : 'The command did not complete.');
    } finally {
      setPending(undefined);
    }
  };

  const command = (type: string) => {
    if (runId) void runCommand(runId, type);
  };

  const create = async () => {
    setCreateError(undefined);
    const commandId = `web_${crypto.randomUUID()}`;
    setPending('create');
    try {
      const item = await request<Run>('/api/v1/runs', { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify({ scenarioId, ...(seed.trim() ? { seed: seed.trim() } : {}), mode, mockProfile, provider: draft.provider, limits: draft.limits }) });
      setRunId(item.id);
      setSelectedRun(item);
      setHistoricalStep(undefined);
      setEventFilter('all');
      setDelegateId(undefined);
      void queryClient.invalidateQueries({ queryKey: ['runs'] });
      navigate('workspace');
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : 'The run could not start.');
    } finally {
      setPending(undefined);
    }
  };

  const saveDefaults = () => {
    localStorage.setItem(settingsStorageKey, JSON.stringify(draft));
    setHasSavedDraft(true);
    setSettingsNotice('Defaults saved for new runs.');
  };

  const resetDefaults = () => {
    localStorage.removeItem(settingsStorageKey);
    setHasSavedDraft(false);
    setDraft(settings.data ? draftFromRuntime(settings.data) : fallbackDraft());
    setSettingsNotice('Server defaults restored.');
  };

  const probeProvider = async () => {
    const commandId = `web_probe_${crypto.randomUUID()}`;
    setPending('probe');
    setSettingsNotice(undefined);
    setProbeResult(undefined);
    try {
      const result = await request<Record<string, unknown>>('/api/v1/provider-probe', { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify({ mode: 'provider', endpoint: draft.provider.endpoint, model: draft.provider.model, reasoningEffort: draft.provider.reasoningEffort }) });
      setProbeResult(result);
      setSettingsNotice(result.basicResponse === true && result.toolCall === true ? 'Provider probe passed.' : 'Provider probe found missing capabilities.');
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The provider probe did not complete.');
    } finally {
      setPending(undefined);
    }
  };

  useEffect(() => {
    if (!runId) return;
    const stream = new EventSource(`/api/v1/runs/${runId}/stream`);
    const invalidate = () => void queryClient.invalidateQueries();
    const eventTypes = ['run.status_changed', 'step.committed', 'pause.requested', 'export.ready', 'run.error'];
    for (const eventType of eventTypes) stream.addEventListener(eventType, invalidate);
    return () => { for (const eventType of eventTypes) stream.removeEventListener(eventType, invalidate); stream.close(); };
  }, [runId]);

  useEffect(() => {
    const sync = () => setPage(pageFromHash());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  useEffect(() => {
    if (!runId && runs.data?.[0]) { setRunId(runs.data[0].id); setSelectedRun(runs.data[0]); }
  }, [runId, runs.data]);

  useEffect(() => { if (run.data) setSelectedRun(run.data); }, [run.data]);
  useEffect(() => { if (selectedRun) sessionStorage.setItem(selectedRunKey, JSON.stringify(selectedRun)); }, [selectedRun]);
  useEffect(() => { if (!delegateId && roster[0]) setDelegateId(roster[0].id); }, [delegateId, roster]);
  useEffect(() => { if (settings.data && !hasSavedDraft) setDraft(draftFromRuntime(settings.data)); }, [hasSavedDraft, settings.data]);

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen(true); return; }
      if (event.key === 'Escape') { setPaletteOpen(false); setMobilePanel('none'); return; }
      if (isTextInput(event.target) || page !== 'workspace') return;
      if (event.key === 'ArrowLeft' && displayedStep > 1) { event.preventDefault(); setHistoricalStep(Math.max(1, displayedStep - 1)); }
      if (event.key === 'ArrowRight' && !live) { event.preventDefault(); selectStep(displayedStep + 1); }
      if (event.key === ' ' && activeRun?.status === 'paused' && live) { event.preventDefault(); command('advance_one_step'); }
      if (event.key === 'Enter' && event.shiftKey && live) { event.preventDefault(); command('run_to_pause'); }
      if (event.key.toLowerCase() === 'p' && live) { event.preventDefault(); command('pause'); }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  });

  const runForm = <CreateRunForm scenarios={scenarios.data ?? []} scenarioId={scenarioId} seed={seed} mode={mode} mockProfile={mockProfile} draft={draft} providerReady={settings.data?.provider.apiKeyConfigured} pending={pending === 'create'} error={createError} onScenario={setScenarioId} onSeed={setSeed} onMode={setMode} onMockProfile={setMockProfile} onCreate={() => void create()} onSettings={() => navigate('settings')} />;

  return (
    <div className="app-shell">
      <AppHeader page={page} run={activeRun} scenario={scenario} phase={viewPhase} live={live} omniscient={omniscient} onNavigate={navigate} onToggleMode={() => setOmniscient((value) => !value)} />
      <main id="main-content" className={page === 'workspace' ? 'workspace-main' : 'route-main'}>
        {page === 'runs' ? <RunsPage runs={runs.data ?? []} runsLoading={runs.isLoading} scenarios={scenarios.data ?? []} form={runForm} onOpen={selectRun} onResume={(item) => void runCommand(item.id, 'resume')} onExport={(item) => void runCommand(item.id, 'export')} /> : null}
        {page === 'settings' ? <SettingsPage settings={settings.data} draft={draft} notice={settingsNotice} probeResult={probeResult} pending={pending} onProvider={(name, value) => setDraft((current) => ({ ...current, provider: { ...current.provider, [name]: value } }))} onLimit={(name, value) => setDraft((current) => ({ ...current, limits: { ...current.limits, [name]: value } }))} onSave={saveDefaults} onReset={resetDefaults} onProbe={() => void probeProvider()} /> : null}
        {page === 'workspace' ? (
          <>
            <div className="workspace-toolbar"><div><PhaseProgress phase={activeRun?.phase} /></div><div className="compact-label"><Menu size={14} />Compact controls</div><button type="button" aria-pressed={mobilePanel === 'events'} onClick={() => setMobilePanel(mobilePanel === 'events' ? 'none' : 'events')}><PanelLeft size={15} />Events</button><button type="button" aria-pressed={mobilePanel === 'inspector'} onClick={() => setMobilePanel(mobilePanel === 'inspector' ? 'none' : 'inspector')}><PanelRight size={15} />Inspector</button></div>
            <section className={`workspace-grid panel-${mobilePanel}${sidebarLeftOpen ? '' : ' left-collapsed'}${sidebarRightOpen ? '' : ' right-collapsed'}`}>
              {mobilePanel !== 'none' ? <button type="button" className="panel-scrim" aria-label="Close side panel" onClick={() => setMobilePanel('none')} /> : null}
              <aside className={`events-panel${sidebarLeftOpen ? '' : ' is-collapsed'}`} aria-label="Event rail"><button type="button" className="sidebar-rail" onClick={() => setSidebarLeftOpen(true)} aria-label="Expand event feed" title="Expand event feed"><PanelLeft size={16} /><span>Events</span></button><div className="events-content"><div className="panel-heading"><div><span className="kicker">Event feed</span><h2>Events</h2><p className="panel-note">Everything that happened, one line per event — newest first. A committed step can contain several events.</p></div><span className="step-chip">{displayedEvents.length}</span><button type="button" className="panel-toggle" onClick={() => setSidebarLeftOpen(false)} aria-label="Collapse event feed" title="Collapse event feed"><ChevronLeft size={15} /></button></div>{events.isLoading ? <LoadingLines rows={6} /> : <EventRail events={displayedEvents} delegates={roster} filter={eventFilter} selectedStep={historicalStep} publicView={!omniscient} onFilter={setEventFilter} onSelect={selectStep} />}</div></aside>
              <section className="committee-workspace">
                <div className="timeline-panel"><div className="panel-heading"><div><span className="kicker">Commit ledger</span><h2>Procedure timeline</h2><p className="panel-note">Chips group by phase — click a phase label to collapse it. Click a chip to scrub; badges mark multi-event steps. Arrow keys navigate.</p></div>{!live ? <button type="button" onClick={() => setHistoricalStep(undefined)}><Radio size={14} />Return Live</button> : <span className="live-label"><CircleDot size={13} />Live edge</span>}</div>{steps.isLoading ? <LoadingLines rows={1} /> : <ProcedureTimeline steps={steps.data ?? []} selectedStep={historicalStep} currentStep={latestStep} eventCounts={eventsByStep} onSelect={selectStep} />}</div>
                <ActiveStage run={activeRun} scenario={scenario} state={currentState} delegates={roster} selectedDelegateId={selectedDelegate} historicalStep={historicalStep} selectedStep={selectedStep} events={transcript} onSelectDelegate={selectDelegate} onCreateRun={() => navigate('runs')} />
                <TranscriptPanel events={transcript} delegates={roster} showTimes={showTimes} autoFollow={autoFollow} onShowTimes={setShowTimes} onAutoFollow={setAutoFollow} />
              </section>
              <Inspector tab={tab} run={activeRun} state={currentState} step={displayedStep} delegates={roster} selectedDelegateId={selectedDelegate} delegateDebug={delegateDebug.data} context={context.data ?? []} invocations={invocations.data ?? []} calls={calls.data ?? []} toolCalls={toolCalls.data ?? []} omniscient={omniscient} collapsed={!sidebarRightOpen} onSetOpen={setSidebarRightOpen} onTab={setTab} onDelegate={setDelegateId} onMode={setOmniscient} />
            </section>
            <CommandDock run={activeRun} live={live} displayedStep={displayedStep} latestStep={latestStep} pending={pending} onBack={() => setHistoricalStep(Math.max(1, displayedStep - 1))} onForward={() => selectStep(displayedStep + 1)} onLive={() => setHistoricalStep(undefined)} onCommand={command} onPalette={() => setPaletteOpen(true)} />
          </>
        ) : null}
      </main>
      {commandError ? <div className="command-error" role="alert"><AlertCircle size={16} /><span>{commandError}</span><button type="button" onClick={() => setCommandError(undefined)} aria-label="Dismiss error"><X size={15} /></button></div> : null}
      <CommandPalette open={paletteOpen} query={paletteQuery} run={activeRun} live={live} onQuery={setPaletteQuery} onClose={() => { setPaletteOpen(false); setPaletteQuery(''); }} onCommand={command} onNavigate={navigate} onReturnLive={() => setHistoricalStep(undefined)} onMode={setOmniscient} />
      <div className="sr-only" aria-live="polite">Run status: {activeRun?.status ?? 'No run'}. Committed step {latestStep}.</div>
    </div>
  );
}
