import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { Database, EyeOff, FileJson, Gauge, LayoutDashboard, MessageSquareText, Pin, PinOff, Radio, Users, Wrench } from 'lucide-react';
import type { ContextReading, Delegate, DelegateDebug, InspectorTab, Invocation, InvocationTrace, Memory, ProceduralState, ProviderMessage, Run, ToolCallRecord, TraceEvent } from '../types.js';
import { Badge, CloseButton, ContextMeter, DefRows, EmptyState, StatusDot } from './primitives.js';
import type { DefRow } from './primitives.js';
import { compactId, currentSpeakerName, formatTime, title } from '../lib.js';
import { TranscriptPanel } from './TranscriptPanel.js';

const CONTEXT_CEILING = 300000;

const REASON_LABELS: Record<string, string> = {
  preparation_research: 'Research preparation',
  preparation_finalize: 'Finalize preparation',
  motion_intent: 'Motion proposal',
  procedural_vote: 'Procedural vote',
  floor_intent: 'Floor request',
  recognized_speech: 'Speech',
  listen_to_utterance: 'Listen to speech',
  formal_point: 'Formal point',
  answer_directed_point: 'Answer point',
};

const NAV_ITEMS: Array<{ id: InspectorTab; label: string; icon: ReactNode }> = [
  { id: 'overview', label: 'Overview', icon: <LayoutDashboard size={16} /> },
  { id: 'state', label: 'State', icon: <Gauge size={16} /> },
  { id: 'delegates', label: 'Delegates', icon: <Users size={16} /> },
  { id: 'context', label: 'Context', icon: <Database size={16} /> },
  { id: 'calls', label: 'Calls', icon: <FileJson size={16} /> },
  { id: 'transcript', label: 'Transcript', icon: <MessageSquareText size={16} /> },
];

function humanReason(reason: string): string {
  return REASON_LABELS[reason] ?? title(reason);
}

function contextPct(tokens: number): number {
  return Math.round((tokens / CONTEXT_CEILING) * 100);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw) as unknown, null, 2);
  } catch {
    return raw;
  }
}

/** Factual delegate status derived from engine facts (mirrors the prior workspace logic). */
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

type SheetState = {
  title: string;
  subtitle: string | null;
  value: string;
};

export type InspectorDrawerProps = {
  open: boolean;
  pinned: boolean;
  onClose: () => void;
  onTogglePin: () => void;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  step: number;
  delegates: Delegate[];
  selectedDelegateId?: string | undefined;
  onDelegate: (id: string) => void;
  delegateDebug?: DelegateDebug | undefined;
  context: ContextReading[];
  invocations: Invocation[];
  calls: ProviderMessage[];
  toolCalls: ToolCallRecord[];
  traces: InvocationTrace[];
  onStep: (step: number) => void;
  omniscient: boolean;
  transcript: TraceEvent[];
  transcriptLive: boolean;
  showTimes: boolean;
  showAnnotations: boolean;
  autoFollow: boolean;
  onShowTimes: (value: boolean) => void;
  onShowAnnotations: (value: boolean) => void;
  onAutoFollow: (value: boolean) => void;
};

export function InspectorDrawer({
  open,
  pinned,
  onClose,
  onTogglePin,
  tab,
  onTab,
  run,
  state,
  step,
  delegates,
  selectedDelegateId,
  onDelegate,
  delegateDebug,
  context,
  invocations,
  calls,
  toolCalls,
  traces,
  onStep,
  omniscient,
  transcript,
  transcriptLive,
  showTimes,
  showAnnotations,
  autoFollow,
  onShowTimes,
  onShowAnnotations,
  onAutoFollow,
}: InspectorDrawerProps) {
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    const nav = navRef.current;
    const active = nav?.querySelector<HTMLButtonElement>('.insp-nav__item.is-active');
    const first = nav?.querySelector<HTMLButtonElement>('.insp-nav__item');
    (active ?? first)?.focus();
  }, [open]);

  useEffect(() => {
    if (!sheet) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSheet(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [sheet]);

  if (!open) return null;

  const live = step >= (run?.stepSeq ?? 0);
  const openSheet = (sheetTitle: string, subtitle: string | null, value: string) => setSheet({ title: sheetTitle, subtitle, value });

  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    if (sheet) setSheet(null);
    else onClose();
  };

  return (
    <>
      {!pinned ? <div className="drawer-scrim" onClick={onClose} aria-hidden="true" /> : null}
      <aside
        className={`inspector is-overlay${pinned ? ' is-pinned' : ''}`}
        aria-label="Inspector"
        onKeyDown={handleRootKeyDown}
      >
        <div className="inspector__header">
          <h2>Inspect</h2>
          <span className="inspector__context">Step {step} · {live ? 'Live' : 'Historical'}</span>
          <button
            type="button"
            className="btn btn--icon"
            aria-pressed={pinned}
            title="Pin inspector"
            onClick={onTogglePin}
          >
            {pinned ? <PinOff size={16} /> : <Pin size={16} />}
          </button>
          <CloseButton onClick={onClose} label="Close inspector" />
        </div>
        <div className="inspector__body">
          <nav className="inspector__nav" ref={navRef} aria-label="Inspector views">
            {NAV_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                id={`insp-nav-${item.id}`}
                className={`insp-nav__item${tab === item.id ? ' is-active' : ''}`}
                aria-current={tab === item.id ? 'page' : undefined}
                onClick={() => onTab(item.id)}
              >
                {item.icon}{item.label}
              </button>
            ))}
          </nav>
          <div className={`inspector__view${tab === 'transcript' ? ' is-transcript' : ''}`}>
            <section className="inspector-view" aria-labelledby={`insp-nav-${tab}`}>
              {tab === 'overview' ? (
                <OverviewView
                  run={run}
                  state={state}
                  step={step}
                  delegates={delegates}
                  invocations={invocations}
                  context={context}
                  omniscient={omniscient}
                  onDelegate={onDelegate}
                  onTab={onTab}
                />
              ) : tab === 'state' ? (
                <StateView run={run} state={state} step={step} delegates={delegates} openSheet={openSheet} />
              ) : tab === 'delegates' ? (
                <DelegatesView
                  run={run}
                  state={state}
                  delegates={delegates}
                  selectedDelegateId={selectedDelegateId}
                  onDelegate={onDelegate}
                  delegateDebug={delegateDebug}
                  invocations={invocations}
                  omniscient={omniscient}
                />
              ) : tab === 'context' ? (
                <ContextView context={context} delegates={delegates} />
              ) : tab === 'transcript' ? (
                <TranscriptPanel
                  events={transcript}
                  delegates={delegates}
                  showTimes={showTimes}
                  showAnnotations={showAnnotations}
                  autoFollow={autoFollow}
                  live={transcriptLive}
                  standalone
                  compact
                  selectedStep={undefined}
                  onSelectStep={() => undefined}
                  onShowTimes={onShowTimes}
                  onShowAnnotations={onShowAnnotations}
                  onAutoFollow={onAutoFollow}
                  onJumpLatest={() => onAutoFollow(true)}
                />
              ) : (
                <CallsView invocations={invocations} calls={calls} toolCalls={toolCalls} delegates={delegates} traces={traces} onStep={onStep} openSheet={openSheet} />
              )}
            </section>
          </div>
        </div>
      </aside>
      {sheet ? (
        <div className="json-sheet" role="dialog" aria-label={sheet.title}>
          <div className="json-sheet__header">
            <h3>{sheet.title}</h3>
            {sheet.subtitle ? <span className="mono">{sheet.subtitle}</span> : null}
            <CloseButton onClick={() => setSheet(null)} label="Close raw view" />
          </div>
          <div className="json-sheet__body">
            <pre>{sheet.value}</pre>
          </div>
        </div>
      ) : null}
    </>
  );
}

type OverviewProps = {
  run: Run | undefined;
  state: ProceduralState | undefined;
  step: number;
  delegates: Delegate[];
  invocations: Invocation[];
  context: ContextReading[];
  omniscient: boolean;
  onDelegate: (id: string) => void;
  onTab: (tab: InspectorTab) => void;
};

function OverviewView({ run, state, step, delegates, invocations, context, omniscient, onDelegate, onTab }: OverviewProps) {
  const live = step >= (run?.stepSeq ?? 0);

  const stepRows: DefRow[] = [
    { dt: 'Status', dd: title(run?.status) },
    { dt: 'Phase', dd: title(run?.phase) },
  ];
  if (state?.selectedMotion) stepRows.push({ dt: 'Selected motion', dd: state.selectedMotion.topic });
  if (state?.caucusRemaining !== undefined) stepRows.push({ dt: 'Caucus remaining', dd: `${state.caucusRemaining} s` });
  if (state?.currentSpeaker) stepRows.push({ dt: 'Current speaker', dd: currentSpeakerName(state, delegates) });

  const warningReadings = context.filter((reading) => reading.level !== 'normal');
  const latestWarning = warningReadings.at(-1);
  const warningDelegate = latestWarning ? delegates.find((delegate) => delegate.id === latestWarning.delegateId) : undefined;

  const recent = [...invocations].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 3);

  return (
    <>
      <section className="insp-section">
        <h3>Run</h3>
        <div className="ov-grid">
          <div className="ov-item"><span>Status</span><b><StatusDot status={run?.status} /> {title(run?.status)}</b></div>
          <div className="ov-item"><span>Phase</span><b>{title(run?.phase)}</b></div>
          <div className="ov-item"><span>Committed step</span><b className="mono">{run?.stepSeq ?? '—'}</b></div>
          <div className="ov-item">
            <span>Mode</span>
            <b>{run ? <Badge kind={run.mode === 'provider' ? 'provider' : 'mock'}>{run.mode === 'provider' ? 'Provider' : 'Mock'}</Badge> : '—'}</b>
          </div>
        </div>
      </section>

      <section className="insp-section">
        <h3>Step {step} · {live ? 'Live' : 'Historical'}</h3>
        <DefRows rows={stepRows} />
      </section>

      <section className="insp-section">
        <h3>Delegates</h3>
        <div className="ov-links">
          {delegates.slice(0, 5).map((delegate) => (
            <button
              key={delegate.id}
              type="button"
              className="ov-link"
              onClick={() => {
                onDelegate(delegate.id);
                onTab('delegates');
              }}
            >
              <span>{delegate.country}</span>
              <small>{delegateStatus(delegate, run, state, invocations)}</small>
            </button>
          ))}
        </div>
      </section>

      {omniscient ? (
        <>
          <section className="insp-section">
            <h3>Context</h3>
            <div className="ov-links">
              {latestWarning ? (
                <button type="button" className="ov-link" onClick={() => onTab('context')}>
                  <span>Context warning — {warningDelegate?.country ?? compactId(latestWarning.delegateId)} at {contextPct(latestWarning.estimatedTokens)}%</span>
                </button>
              ) : (
                <div className="ov-link" style={{ color: 'var(--text-tertiary)' }}>No context warnings.</div>
              )}
            </div>
          </section>
          <section className="insp-section">
            <h3>Recent calls</h3>
            <div className="ov-links">
              {recent.map((invocation) => (
                <button key={invocation.id} type="button" className="ov-link" onClick={() => onTab('calls')}>
                  <span>{delegates.find((delegate) => delegate.id === invocation.delegate_id)?.country ?? compactId(invocation.delegate_id)} · {humanReason(invocation.reason)}</span>
                  <small>{title(invocation.status)}</small>
                </button>
              ))}
            </div>
          </section>
        </>
      ) : null}

      <section className="insp-section">
        <h3>Shortcuts</h3>
        <div className="ov-links">
          <button type="button" className="ov-link" onClick={() => onTab('state')}><span>State</span></button>
          <button type="button" className="ov-link" onClick={() => onTab('delegates')}><span>Delegates</span></button>
          <button type="button" className="ov-link" onClick={() => onTab('context')}><span>Context</span></button>
          <button type="button" className="ov-link" onClick={() => onTab('calls')}><span>Calls</span></button>
        </div>
      </section>
    </>
  );
}

type StateProps = {
  run: Run | undefined;
  state: ProceduralState | undefined;
  step: number;
  delegates: Delegate[];
  openSheet: (title: string, subtitle: string | null, value: string) => void;
};

function StateView({ run, state, step, delegates, openSheet }: StateProps) {
  const pending = state?.pendingPoint;

  const procedureRows: DefRow[] = [{ dt: 'Phase', dd: title(run?.phase) }];
  if (state?.selectedMotion) {
    procedureRows.push({ dt: 'Caucus topic', dd: state.selectedMotion.topic });
    procedureRows.push({ dt: 'Total duration', dd: `${state.selectedMotion.totalSeconds} s` });
    procedureRows.push({ dt: 'Speaker time', dd: `${state.selectedMotion.speakerSeconds} s` });
  }
  if (state?.caucusRemaining !== undefined) procedureRows.push({ dt: 'Remaining', dd: `${state.caucusRemaining} s` });
  if (state?.currentSpeaker) procedureRows.push({ dt: 'Current speaker', dd: currentSpeakerName(state, delegates) });

  const motionIds = state?.orderedMotionIds?.length ? state.orderedMotionIds : state?.motionIds;
  const motionRows: DefRow[] = [];
  if (motionIds?.length) {
    motionRows.push({ dt: 'Count', dd: motionIds.length, mono: true });
    motionIds.forEach((id, index) => {
      motionRows.push({ dt: `Motion ${index + 1}`, dd: compactId(id), mono: true, title: id });
    });
  }

  return (
    <>
      <section className="insp-section">
        <h3>Run</h3>
        <DefRows rows={[
          { dt: 'Status', dd: title(run?.status) },
          { dt: 'Operational state', dd: run?.status ?? '—', mono: true },
          { dt: 'Committed step', dd: run?.stepSeq ?? '—', mono: true },
        ]} />
      </section>

      <section className="insp-section">
        <h3>Procedure</h3>
        <DefRows rows={procedureRows} />
      </section>

      {motionRows.length > 0 ? (
        <section className="insp-section">
          <h3>Motions</h3>
          <DefRows rows={motionRows} />
        </section>
      ) : null}

      {pending ? (
        <section className="insp-section">
          <h3>Pending point</h3>
          <DefRows rows={[
            { dt: 'Point type', dd: title(pending.pointType) },
            { dt: 'Delegate', dd: delegates.find((delegate) => delegate.id === pending.delegateId)?.country ?? compactId(pending.delegateId) },
            { dt: 'Target', dd: pending.target },
            { dt: 'Content', dd: pending.content },
          ]} />
        </section>
      ) : null}

      <section className="insp-section">
        <h3>Raw state</h3>
        <div>
          <button type="button" className="btn" onClick={() => openSheet('Raw state', `Step ${step}`, JSON.stringify(state ?? {}, null, 2))}>Open raw state</button>
        </div>
      </section>
    </>
  );
}

type DelegatesProps = {
  run: Run | undefined;
  state: ProceduralState | undefined;
  delegates: Delegate[];
  selectedDelegateId: string | undefined;
  onDelegate: (id: string) => void;
  delegateDebug: DelegateDebug | undefined;
  invocations: Invocation[];
  omniscient: boolean;
};

function DelegatesView({ run, state, delegates, selectedDelegateId, onDelegate, delegateDebug, invocations, omniscient }: DelegatesProps) {
  const selected = delegates.find((delegate) => delegate.id === selectedDelegateId);
  const selectedInvocations = selected ? invocations.filter((item) => item.delegate_id === selected.id) : [];
  const lastInvocation = selectedInvocations.at(-1);
  const identityRows: DefRow[] = selected
    ? [
        { dt: 'Delegate ID', dd: compactId(selected.id), mono: true, title: selected.id },
        { dt: 'Seat', dd: String(selected.rosterPosition).padStart(2, '0'), mono: true },
        { dt: 'Speaking count', dd: selected.speakingCount },
        { dt: 'Invocations count', dd: selectedInvocations.length },
        { dt: 'Last status', dd: title(lastInvocation?.status) },
      ]
    : [];

  return (
    <>
      <div className="insp-section">
        <div className="delegate-list">
          {delegates.map((delegate) => (
            <button
              key={delegate.id}
              type="button"
              className={`delegate-row${delegate.id === selectedDelegateId ? ' is-selected' : ''}`}
              onClick={() => onDelegate(delegate.id)}
            >
              <span className="delegate-row__seat">{String(delegate.rosterPosition).padStart(2, '0')}</span>
              <span>
                <span className="delegate-row__name">{delegate.country}</span>
                <span className="delegate-row__state">{delegateStatus(delegate, run, state, invocations)}</span>
              </span>
              <span className="delegate-row__speeches">{delegate.speakingCount} {delegate.speakingCount === 1 ? 'speech' : 'speeches'}</span>
            </button>
          ))}
        </div>
      </div>

      {selected ? (
        <div className="insp-section">
          <div className="delegate-detail">
            <DefRows rows={identityRows} />
            {omniscient && delegateDebug ? (
              <>
                <MemoryView label="Research bank" memory={delegateDebug.research} />
                <MemoryView label="Conference notebook" memory={delegateDebug.notebook} />
              </>
            ) : null}
          </div>
        </div>
      ) : (
        <EmptyState icon={<Users size={24} />} title="Select a delegate" text="Choose a delegate from the roster to inspect their activity." />
      )}

      {!omniscient ? (
        <div className="privacy-note">
          <EyeOff size={16} />
          <span>Public View omits private delegate memory and invocation detail.</span>
        </div>
      ) : null}
    </>
  );
}

function MemoryView({ label, memory }: { label: string; memory: Memory }) {
  const [raw, setRaw] = useState(false);
  return (
    <div className="memory-view">
      <div className="memory-view__toolbar">
        <strong>{label}</strong>
        <span className="mono">r{memory.revision}</span>
        <span className="mono">{memory.codePoints.toLocaleString()} cp</span>
        <div className="seg" role="group" aria-label={`${label} view mode`}>
          <button type="button" className={`seg__btn${raw ? '' : ' is-active'}`} onClick={() => setRaw(false)}>Rendered</button>
          <button type="button" className={`seg__btn${raw ? ' is-active' : ''}`} onClick={() => setRaw(true)}>Raw</button>
        </div>
      </div>
      <div className="memory-view__content">
        {raw ? <pre>{memory.content || 'Empty.'}</pre> : memory.content || 'Empty.'}
      </div>
    </div>
  );
}

type ContextProps = {
  context: ContextReading[];
  delegates: Delegate[];
};

function ContextView({ context, delegates }: ContextProps) {
  if (!context.length) {
    return <EmptyState icon={<Database size={24} />} title="No context readings." text="Context counts appear after the first provider call." />;
  }

  const latestByDelegate = new Map<string, ContextReading>();
  for (const reading of context) latestByDelegate.set(reading.delegateId, reading);

  const highest = [...latestByDelegate.values()].sort((a, b) => b.estimatedTokens - a.estimatedTokens)[0];
  const nearWarning = context.filter((reading) => reading.level !== 'normal').length;
  const compactions = context.filter((reading) => reading.level === 'compact' || reading.level === 'hard_stop').length;
  const estimatedCount = context.filter((reading) => Boolean(reading.estimated)).length;

  const rows = delegates.flatMap((delegate) => {
    const reading = latestByDelegate.get(delegate.id);
    return reading ? [{ delegate, reading }] : [];
  });

  return (
    <>
      <section className="insp-section">
        <h3>Summary</h3>
        <div className="ctx-summary">
          <div className="ctx-summary__item">
            <div className="meter__labels">
              <span>Highest recall utilization</span>
              <b>{highest ? `${delegates.find((delegate) => delegate.id === highest.delegateId)?.country ?? compactId(highest.delegateId)} · ${contextPct(highest.estimatedTokens)}% · ${highest.estimatedTokens.toLocaleString()} / ${CONTEXT_CEILING.toLocaleString()}` : '—'}</b>
            </div>
          </div>
          <div className="ctx-summary__item">
            <div className="meter__labels"><span>Sessions near warning</span><b>{nearWarning}</b></div>
          </div>
          <div className="ctx-summary__item">
            <div className="meter__labels"><span>Compactions</span><b>{compactions}</b></div>
          </div>
          <div className="ctx-summary__item">
            <div className="meter__labels"><span>Estimated counts</span><b>{estimatedCount} of {context.length} readings</b></div>
          </div>
        </div>
      </section>

      <section className="insp-section">
        <h3>Delegates</h3>
        <div className="ctx-rows">
          {rows.map(({ delegate, reading }) => (
            <div className="ctx-row" key={delegate.id}>
              <div>
                <div className="ctx-row__name">{delegate.country}</div>
                <div className="ctx-row__sub">{title(reading.level)}</div>
              </div>
              <div className="ctx-row__right">
                <ContextMeter pct={contextPct(reading.estimatedTokens)} level={reading.level} />
                <div className="ctx-row__num">
                  <div><b>{reading.estimatedTokens.toLocaleString()} / {CONTEXT_CEILING.toLocaleString()}</b></div>
                  <div>Estimated count</div>
                </div>
              </div>
            </div>
          ))}
        </div>
        <div className="ctx-row__sub"><span className="mono">70% · 80% · 90%</span> · Watch · Compact · Stop</div>
      </section>
    </>
  );
}

type CallsProps = {
  invocations: Invocation[];
  calls: ProviderMessage[];
  toolCalls: ToolCallRecord[];
  delegates: Delegate[];
  traces: InvocationTrace[];
  onStep: (step: number) => void;
  openSheet: (title: string, subtitle: string | null, value: string) => void;
};

function CallsView({ invocations, calls, toolCalls, delegates, traces, onStep, openSheet }: CallsProps) {
  if (!invocations.length) {
    return <EmptyState icon={<Radio size={24} />} title="No provider invocations are committed." text="Calls appear once the run executes." />;
  }
  const sorted = [...invocations].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return (
    <div className="insp-section">
      {sorted.map((invocation) => (
        <CallRow key={invocation.id} invocation={invocation} calls={calls} toolCalls={toolCalls} delegates={delegates} traces={traces} onStep={onStep} openSheet={openSheet} />
      ))}
    </div>
  );
}

type CallRowProps = {
  invocation: Invocation;
  calls: ProviderMessage[];
  toolCalls: ToolCallRecord[];
  delegates: Delegate[];
  traces: InvocationTrace[];
  onStep: (step: number) => void;
  openSheet: (title: string, subtitle: string | null, value: string) => void;
};

function CallRow({ invocation, calls, toolCalls, delegates, traces, onStep, openSheet }: CallRowProps) {
  const [open, setOpen] = useState(false);
  const messages = calls.filter((message) => message.invocation_id === invocation.id);
  const tools = toolCalls.filter((tool) => tool.invocationId === invocation.id);
  const trace = traces.find((item) => item.invocationId === invocation.id);
  const country = delegates.find((delegate) => delegate.id === invocation.delegate_id)?.country ?? compactId(invocation.delegate_id);
  const dotClass = invocation.status === 'running' ? 'c-running' : invocation.status === 'validated' ? 'c-completed' : 'c-failed';
  const reasoning = trace?.messages.map((message) => message.reasoning).filter((value): value is string => value !== null).join('\n\n') ?? null;
  const usage = trace?.messages.map((message) => message.usage).find((item) => item.inputTokens !== null || item.outputTokens !== null) ?? null;
  const firstAssistant = trace?.messages.find((message) => message.role === 'assistant');
  const model = firstAssistant?.model ?? null;
  const finishReason = firstAssistant?.finishReason ?? null;
  const stepSeq = trace?.stepSeq ?? null;

  return (
    <div className="call-row">
      <button type="button" className="call-row__summary" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={`call-row__dot ${dotClass}`} aria-hidden="true" />
        <span>
          <span className="call-row__who">{country}</span>
          <span className="call-row__why">{humanReason(invocation.reason)} · {formatTime(invocation.created_at)}</span>
        </span>
        <span className="call-row__metrics"><b>{messages.length} messages · {tools.length} tools{stepSeq !== null ? ` · Step ${stepSeq}` : ''}</b></span>
      </button>
      {open ? (
        <div className="call-row__body">
          <DefRows rows={[
            { dt: 'Invocation ID', dd: compactId(invocation.id), mono: true, title: invocation.id },
            { dt: 'Stage', dd: title(invocation.stage) },
            ...(stepSeq !== null ? [{ dt: 'Step', dd: `Step ${stepSeq}`, mono: true }] : []),
            { dt: 'Reason', dd: humanReason(invocation.reason) },
            { dt: 'Status', dd: title(invocation.status) },
            { dt: 'Created', dd: formatTime(invocation.created_at) },
            ...(model !== null ? [{ dt: 'Model', dd: model, mono: true }] : []),
            ...(finishReason !== null ? [{ dt: 'Finish reason', dd: finishReason }] : []),
            ...(usage !== null ? [{ dt: 'Tokens', dd: `${usage.inputTokens ?? '?'} in · ${usage.outputTokens ?? '?'} out${usage.cachedTokens !== null && usage.cachedTokens !== undefined ? ` · ${usage.cachedTokens} cached` : ''}`, mono: true }] : []),
            ...(trace?.context !== null && trace?.context !== undefined ? [{ dt: 'Context estimate', dd: `${trace.context.estimatedTokens.toLocaleString()} tokens · ${trace.context.level}`, mono: true }] : []),
          ]} />
          {stepSeq !== null ? (
            <div className="call-row__step-jump">
              <button type="button" className="btn btn--sm" onClick={() => onStep(stepSeq)}>Jump to Step {stepSeq}</button>
              <span className="call-row__step-hint">Shows the activity produced at committed step {stepSeq}.</span>
            </div>
          ) : null}
          {tools.map((tool) => (
            <div className="tool-row" key={tool.id}>
              <div className="tool-row__head">
                <Wrench size={14} />
                <b>{tool.name}</b>
                <span className="tool-status">{title(tool.status)}</span>
              </div>
              <pre>{truncate(tool.argumentsJson, 400)}</pre>
              <div>
                <button type="button" className="btn btn--sm" onClick={() => openSheet('Tool arguments', tool.name, prettyJson(tool.argumentsJson))}>Open raw</button>
              </div>
            </div>
          ))}
          {messages.length > 0 ? (
            <section className="insp-section">
              <h3>Provider messages</h3>
              {messages.map((message) => (
                <MessageRow key={message.id} message={message} openSheet={openSheet} />
              ))}
            </section>
          ) : null}
          {reasoning ? (
            <details className="exp-telemetry" open={false}>
              <summary className="exp-telemetry__summary">Provider reasoning<small>Exposed content · {reasoning.split('\n').length} line(s)</small></summary>
              <div className="exp-telemetry__body">
                <p>Provider-exposed reasoning; not verified motivation.</p>
                <pre>{reasoning}</pre>
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type MessageRowProps = {
  message: ProviderMessage;
  openSheet: (title: string, subtitle: string | null, value: string) => void;
};

function MessageRow({ message, openSheet }: MessageRowProps) {
  const [full, setFull] = useState(false);
  const content = message.normalized_content || '(empty content)';
  const snippet = content.length > 160 ? `${content.slice(0, 160)}…` : content;
  const rawRequest = message.raw_request_json;
  const rawResponse = message.raw_response_json;
  return (
    <div className="tool-row">
      <div className="tool-row__head">
        <b className="mono">{message.role}</b>
        <span className="tool-status">{formatTime(message.created_at)}</span>
      </div>
      <pre>{full ? content : snippet}</pre>
      {content.length > 160 ? (
        <div>
          <button type="button" className="btn btn--sm" onClick={() => setFull(!full)}>{full ? 'Show less' : 'Show full'}</button>
        </div>
      ) : null}
      {rawRequest || rawResponse ? (
        <div>
          {rawRequest ? (
            <button type="button" className="btn btn--sm" onClick={() => openSheet('Provider request', compactId(message.id), prettyJson(rawRequest))}>Raw request</button>
          ) : null}
          {' '}
          {rawResponse ? (
            <button type="button" className="btn btn--sm" onClick={() => openSheet('Provider response', compactId(message.id), prettyJson(rawResponse))}>Raw response</button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
