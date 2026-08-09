import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Archive,
  Bot,
  Brain,
  Check,
  CirclePause,
  FileText,
  KeyRound,
  LayoutGrid,
  LoaderCircle,
  LockKeyhole,
  MessageSquareText,
  NotebookPen,
  Play,
  Search,
  Send,
  ShieldOff,
  ShieldCheck,
  Sparkles,
  Rows3,
  UserRoundCog,
  Wrench,
} from 'lucide-react';
import type { CommitteeDocumentView, Delegate, Invocation, InvocationTrace, ProceduralState, Run, ToolCallRecord } from '../../types.js';
import { useDocumentRevisions } from '../../api/document-queries.js';
import {
  useChangeController,
  useControllerAssignments,
  useOperatorGuidance,
  useSendOperatorGuidance,
  type OperatorGuidanceView,
} from '../../api/participation-queries.js';
import { useDelegateDebug } from '../../api/workspace-queries.js';
import { toolSummaryFor } from '../../committeeWorkspace.model.js';
import { formatClock } from '../../lib.js';
import { activityCopy, toolCopy } from '../../present.js';
import { AlertDialog, Button, IconButton, Textarea, Tip, useToast } from '../ui/index.js';
import { FlagAvatar } from './ProceedingsStream.js';

type PreparationDocument = 'research' | 'notes' | 'position-paper';
type ActivityFilter = 'all' | 'tools' | 'reasoning' | 'attention';
type InspectorTab = 'documents' | 'intervene' | 'profile';
type MonitorView = 'grid' | 'stream';

type LivePreparationActivity = {
  id: string;
  delegateId: string | null;
  reason: string;
  startedAt: string;
};

type TimelineItem = {
  id: string;
  delegateId: string;
  createdAt: string;
  kind: 'activity' | 'tool' | 'reasoning' | 'guidance';
  title: string;
  status: string;
  summary?: string | undefined;
  detail?: unknown;
  live?: boolean | undefined;
};

export type PreparationSurfaceProps = {
  run: Run | undefined;
  state: ProceduralState | undefined;
  delegates: Delegate[];
  invocations: Invocation[];
  liveActivities: LivePreparationActivity[];
  documents: CommitteeDocumentView[];
  toolCalls: ToolCallRecord[];
  traces: InvocationTrace[];
  pending?: string | undefined;
  onRunPreparation: () => void;
  onPausePreparation: () => void;
  onStartConference: () => void;
};

const DOCUMENT_TABS: Array<{ id: PreparationDocument; label: string; icon: ReactNode }> = [
  { id: 'research', label: 'Research', icon: <Brain size={14} /> },
  { id: 'notes', label: 'Notes', icon: <NotebookPen size={14} /> },
  { id: 'position-paper', label: 'Position paper', icon: <FileText size={14} /> },
];

function latestPreparationActivity(delegateId: string, invocations: Invocation[], liveActivities: LivePreparationActivity[]) {
  const live = liveActivities.find((item) => item.delegateId === delegateId);
  if (live) return { id: live.id, reason: live.reason, active: true, createdAt: live.startedAt };
  const latest = invocations
    .filter((item) => item.delegate_id === delegateId && item.reason.startsWith('preparation'))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  return latest ? { id: latest.activity_id ?? latest.id, reason: latest.reason, active: false, createdAt: latest.created_at } : undefined;
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value, null, 2) ?? String(value); } catch { return String(value); }
}

function buildTimeline(traces: InvocationTrace[], liveActivities: LivePreparationActivity[], guidance: OperatorGuidanceView[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (const activity of liveActivities) {
    if (!activity.delegateId) continue;
    items.push({
      id: `live:${activity.id}`,
      delegateId: activity.delegateId,
      createdAt: activity.startedAt,
      kind: 'activity',
      title: activityCopy(activity.reason, activity.id),
      status: 'running',
      live: true,
    });
  }
  for (const trace of traces.filter((item) => item.phase === 'preparation')) {
    items.push({
      id: `trace:${trace.invocationId}`,
      delegateId: trace.delegateId,
      createdAt: trace.createdAt,
      kind: 'activity',
      title: activityCopy(trace.reason, trace.invocationId),
      status: trace.status,
      summary: `${trace.summary.toolCallCount} actions · ${trace.summary.reasoningChunks} reasoning records`,
      detail: {
        invocationId: trace.invocationId,
        reason: trace.reason,
        stage: trace.stage,
        status: trace.status,
        context: trace.context,
        allowedTools: trace.allowedToolNames,
      },
    });
    for (const call of trace.toolCalls) {
      items.push({
        id: `tool:${trace.invocationId}:${call.providerCallId}`,
        delegateId: trace.delegateId,
        createdAt: call.createdAt,
        kind: 'tool',
        title: toolCopy(call.name, call.providerCallId),
        status: call.status,
        summary: toolSummaryFor(safeJson(call.result), call.name),
        detail: { tool: call.name, arguments: call.arguments, result: call.result, status: call.status },
      });
    }
    for (const [index, message] of trace.messages.entries()) {
      if (!message.reasoning?.trim()) continue;
      items.push({
        id: `reasoning:${trace.invocationId}:${index}`,
        delegateId: trace.delegateId,
        createdAt: message.createdAt,
        kind: 'reasoning',
        title: 'Reasoning trace recorded',
        status: 'recorded',
        summary: message.reasoning,
        detail: {
          reasoning: message.reasoning,
          model: message.model,
          finishReason: message.finishReason,
          usage: message.usage,
          providerRequestId: message.providerRequestId,
        },
      });
    }
  }
  for (const item of guidance) {
    items.push({
      id: `guidance:${item.id}`,
      delegateId: item.delegateId,
      createdAt: item.createdAt,
      kind: 'guidance',
      title: 'Operator guidance added',
      status: 'delivered',
      summary: item.text,
      detail: { text: item.text, source: 'operator', delivery: 'next preparation turn' },
    });
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function activityIcon(item: TimelineItem): ReactNode {
  if (item.live) return <LoaderCircle size={14} className="prep-spinner" />;
  if (item.kind === 'tool') return <Wrench size={14} />;
  if (item.kind === 'reasoning') return <Bot size={14} />;
  if (item.kind === 'guidance') return <MessageSquareText size={14} />;
  return <Sparkles size={14} />;
}

function DocumentReading({ content, empty }: { content: string | undefined; empty: string }) {
  if (!content?.trim()) return <p className="prep-empty">{empty}</p>;
  return <pre className="prep-document__text">{content}</pre>;
}

function TimelineRow({ item, delegate, expanded, onToggle }: {
  item: TimelineItem;
  delegate: Delegate | undefined;
  expanded: boolean;
  onToggle: () => void;
}) {
  const failed = /fail|error|reject|invalid/i.test(item.status);
  return (
    <article className={`prep-event${item.live ? ' is-live' : ''}${failed ? ' is-attention' : ''}`}>
      <button type="button" className="prep-event__trigger" aria-expanded={expanded} onClick={onToggle}>
        <span className="prep-event__time">{formatClock(item.createdAt)}</span>
        <span className="prep-event__rail"><span className="prep-event__icon">{activityIcon(item)}</span></span>
        <span className="prep-event__body">
          <span className="prep-event__identity">
            {delegate ? <FlagAvatar country={delegate.country} size={17} /> : null}
            <strong>{delegate?.country ?? item.delegateId}</strong>
            <small>{item.kind === 'guidance' ? 'intervention' : item.kind}</small>
          </span>
          <span className="prep-event__title">{item.title}</span>
          {item.summary ? <span className="prep-event__summary">{item.summary}</span> : null}
        </span>
        <span className={`prep-event__status${failed ? ' is-attention' : ''}`}>{item.live ? 'live' : item.status}</span>
      </button>
      {expanded ? <pre className="prep-event__detail">{safeJson(item.detail ?? { status: item.status })}</pre> : null}
    </article>
  );
}

function AgentWindow({
  delegate,
  items,
  selected,
  ready,
  active,
  controller,
  sourceReads,
  calls,
  failures,
  expandedEventId,
  onSelect,
  onEvent,
}: {
  delegate: Delegate;
  items: TimelineItem[];
  selected: boolean;
  ready: boolean;
  active: boolean;
  controller: 'agent' | 'human' | 'assisted';
  sourceReads: number;
  calls: number;
  failures: number;
  expandedEventId: string | undefined;
  onSelect: () => void;
  onEvent: (id: string) => void;
}) {
  return (
    <article className={`prep-agent-window${selected ? ' is-selected' : ''}${failures > 0 ? ' is-attention' : ''}`}>
      <button type="button" className="prep-agent-window__header" onClick={onSelect}>
        <FlagAvatar country={delegate.country} size={27} />
        <span className="prep-agent-window__identity">
          <strong>{delegate.country}</strong>
          <small>{active ? 'Working now' : ready ? 'Preparation complete' : 'Standing by'}</small>
        </span>
        <span className={`prep-agent-window__state${active ? ' is-live' : ''}${controller !== 'agent' ? ' is-blocked' : ''}`}>
          {controller !== 'agent' ? <ShieldOff size={12} /> : active ? <LoaderCircle size={12} className="prep-spinner" /> : ready ? <Check size={12} /> : <CirclePause size={12} />}
        </span>
      </button>
      <div className="prep-agent-window__metrics" aria-label={`${delegate.country} preparation totals`}>
        <span><b>{sourceReads}</b> sources</span>
        <span><b>{calls}</b> actions</span>
        <span className={failures > 0 ? 'is-attention' : ''}><b>{failures}</b> flags</span>
      </div>
      <div className="prep-agent-window__thread">
        {items.map((item) => {
          const expanded = expandedEventId === item.id;
          return (
            <div key={item.id} className={`prep-agent-window__event${expanded ? ' is-expanded' : ''}`}>
              <button type="button" onClick={() => onEvent(item.id)} aria-expanded={expanded}>
                <span className="prep-agent-window__event-icon">{activityIcon(item)}</span>
                <span className="prep-agent-window__event-copy">
                  <strong>{item.title}</strong>
                  {item.summary ? <small>{item.summary}</small> : null}
                </span>
                <time>{formatClock(item.createdAt)}</time>
              </button>
              {expanded ? <pre className="prep-agent-window__detail">{safeJson(item.detail ?? { status: item.status })}</pre> : null}
            </div>
          );
        })}
        {items.length === 0 ? (
          <div className="prep-agent-window__empty">
            <Bot size={15} />
            <span>{ready ? 'No recorded activity in this view.' : 'Waiting for the first preparation turn.'}</span>
          </div>
        ) : null}
      </div>
    </article>
  );
}

export function PreparationSurface({
  run,
  state,
  delegates,
  invocations,
  liveActivities,
  documents,
  toolCalls,
  traces,
  pending,
  onRunPreparation,
  onPausePreparation,
  onStartConference,
}: PreparationSurfaceProps) {
  const [selectedDelegateId, setSelectedDelegateId] = useState<string | undefined>(delegates[0]?.id);
  const [documentTab, setDocumentTab] = useState<PreparationDocument>('research');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('documents');
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>('all');
  const [monitorView, setMonitorView] = useState<MonitorView>('grid');
  const [delegateSearch, setDelegateSearch] = useState('');
  const [expandedEventId, setExpandedEventId] = useState<string | undefined>();
  const [guidanceText, setGuidanceText] = useState('');
  const [confirmBlock, setConfirmBlock] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    setSelectedDelegateId((current) => delegates.some((delegate) => delegate.id === current) ? current : delegates[0]?.id);
  }, [delegates]);

  const selectedDelegate = delegates.find((delegate) => delegate.id === selectedDelegateId);
  const debug = useDelegateDebug(run?.id, selectedDelegateId, undefined, true);
  const controllers = useControllerAssignments(run?.id);
  const changeController = useChangeController(run?.id);
  const guidance = useOperatorGuidance(run?.id);
  const sendGuidance = useSendOperatorGuidance(run?.id);
  const positionPaper = useMemo(
    () => documents.find((document) => document.documentType === 'position_paper' && document.ownerDelegateId === selectedDelegateId),
    [documents, selectedDelegateId],
  );
  const paperRevisions = useDocumentRevisions(run?.id, positionPaper?.id);
  const currentPaper = paperRevisions.data?.at(-1);
  const preparationClosed = run !== undefined && run.phase !== 'preparation';
  const prepared = useMemo(
    () => new Set(preparationClosed ? delegates.map((delegate) => delegate.id) : (state?.prepared ?? [])),
    [delegates, preparationClosed, state?.prepared],
  );
  const timeline = useMemo(
    () => buildTimeline(traces, liveActivities, guidance.data ?? []),
    [guidance.data, liveActivities, traces],
  );
  const controllerByDelegate = useMemo(() => {
    const indexed = new Map<string, { type: 'agent' | 'human' | 'assisted'; step: number }>();
    for (const item of controllers.data ?? []) {
      if (item.status === 'ended') continue;
      const current = indexed.get(item.delegateId);
      if (!current || item.activeFromStepSeq >= current.step) indexed.set(item.delegateId, { type: item.controllerType, step: item.activeFromStepSeq });
    }
    return indexed;
  }, [controllers.data]);
  const preparationStats = useMemo(() => {
    const indexed = new Map<string, { traces: InvocationTrace[]; failures: number; tracedCalls: number; recordedCalls: number; reasoning: number }>();
    const invocationOwners = new Map<string, string>();
    for (const trace of traces) {
      if (trace.phase !== 'preparation') continue;
      const current = indexed.get(trace.delegateId) ?? { traces: [], failures: 0, tracedCalls: 0, recordedCalls: 0, reasoning: 0 };
      current.traces.push(trace);
      current.failures += trace.summary.failed ? 1 : 0;
      current.tracedCalls += trace.summary.toolCallCount;
      current.reasoning += trace.summary.reasoningChunks;
      indexed.set(trace.delegateId, current);
      invocationOwners.set(trace.invocationId, trace.delegateId);
    }
    for (const call of toolCalls) {
      const delegateId = invocationOwners.get(call.invocationId);
      if (!delegateId) continue;
      const current = indexed.get(delegateId);
      if (current) current.recordedCalls += 1;
    }
    return indexed;
  }, [toolCalls, traces]);
  const paperByDelegate = useMemo(() => {
    const indexed = new Map<string, CommitteeDocumentView>();
    for (const document of documents) {
      if (document.documentType === 'position_paper' && document.ownerDelegateId) indexed.set(document.ownerDelegateId, document);
    }
    return indexed;
  }, [documents]);
  const liveDelegateIds = useMemo(() => new Set(liveActivities.flatMap((item) => item.delegateId ? [item.delegateId] : [])), [liveActivities]);
  const activeController = (delegateId: string) => controllerByDelegate.get(delegateId)?.type ?? 'agent';
  const traceFor = (delegateId: string) => preparationStats.get(delegateId)?.traces ?? [];
  const failuresFor = (delegateId: string) => preparationStats.get(delegateId)?.failures ?? 0;
  const callsFor = (delegateId: string) => {
    const stats = preparationStats.get(delegateId);
    return stats ? Math.max(stats.tracedCalls, stats.recordedCalls) : 0;
  };
  const sourceReadsFor = (delegateId: string) => Number(state?.preparationSourceReads?.[delegateId] ?? 0);
  const paperFor = (delegateId: string) => paperByDelegate.get(delegateId);
  const activeCount = liveDelegateIds.size;
  const attentionCount = delegates.filter((delegate) => failuresFor(delegate.id) > 0 || activeController(delegate.id) !== 'agent').length;
  const blockedCount = delegates.filter((delegate) => activeController(delegate.id) !== 'agent').length;
  const totalCalls = traces.filter((trace) => trace.phase === 'preparation').reduce((total, trace) => total + trace.summary.toolCallCount, 0);

  const visibleDelegates = delegates.filter((delegate) => !delegateSearch || delegate.country.toLowerCase().includes(delegateSearch.toLowerCase()));

  const visibleTimeline = timeline.filter((item) => {
    if (activityFilter === 'tools') return item.kind === 'tool';
    if (activityFilter === 'reasoning') return item.kind === 'reasoning';
    if (activityFilter === 'attention') return /fail|error|reject|invalid/i.test(item.status);
    return true;
  });
  const activityCounts: Record<ActivityFilter, number> = {
    all: timeline.length,
    tools: timeline.filter((item) => item.kind === 'tool').length,
    reasoning: timeline.filter((item) => item.kind === 'reasoning').length,
    attention: timeline.filter((item) => /fail|error|reject|invalid/i.test(item.status)).length,
  };
  const activityFilters: Array<{ id: ActivityFilter; label: string; icon: ReactNode }> = [
    { id: 'all', label: 'All records', icon: <Sparkles size={14} /> },
    { id: 'tools', label: 'Agent actions', icon: <Wrench size={14} /> },
    { id: 'reasoning', label: 'Reasoning records', icon: <Brain size={14} /> },
    { id: 'attention', label: 'Needs review', icon: <AlertTriangle size={14} /> },
  ];

  const selectedController = selectedDelegateId ? activeController(selectedDelegateId) : 'agent';
  const selectedGuidance = (guidance.data ?? []).filter((item) => item.delegateId === selectedDelegateId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const busy = pending !== undefined || changeController.isPending || sendGuidance.isPending;

  const blockSelectedDelegate = () => {
    if (!selectedDelegateId || !run) return;
    changeController.mutate(
      { delegateId: selectedDelegateId, controllerType: 'human', expectedStepSeq: run.stepSeq },
      {
        onSuccess: () => {
          if (run.status === 'running') onPausePreparation();
          setConfirmBlock(false);
          toast('info', `${selectedDelegate?.country ?? 'Delegate'} blocked`, run.status === 'running' ? 'The run will pause after the current safe step.' : 'The delegate is now under human control.');
        },
        onError: (error) => toast('error', 'Control change failed', error instanceof Error ? error.message : String(error)),
      },
    );
  };

  const releaseSelectedDelegate = () => {
    if (!selectedDelegateId || !run) return;
    changeController.mutate(
      { delegateId: selectedDelegateId, controllerType: 'agent', expectedStepSeq: run.stepSeq },
      {
        onSuccess: () => toast('success', `${selectedDelegate?.country ?? 'Delegate'} released`, 'Autonomous control will resume with preparation.'),
        onError: (error) => toast('error', 'Control change failed', error instanceof Error ? error.message : String(error)),
      },
    );
  };

  const nudgeSelectedDelegate = () => {
    if (!selectedDelegateId || !guidanceText.trim()) return;
    sendGuidance.mutate(
      { delegateId: selectedDelegateId, text: guidanceText.trim() },
      {
        onSuccess: () => {
          setGuidanceText('');
          toast('success', 'Guidance added', 'The next preparation turn will receive this message.');
        },
        onError: (error) => toast('error', 'Guidance failed', error instanceof Error ? error.message : String(error)),
      },
    );
  };

  return (
    <main className="ws-surface prep-lab" aria-label="Preparation research workspace">
      <header className="prep-commandbar">
        <div className="prep-commandbar__identity">
          <span>Preparation research</span>
          <h2>Agent observatory</h2>
        </div>
        <div className="prep-metrics" aria-label="Preparation summary">
          <span><strong>{prepared.size}/{delegates.length}</strong> ready</span>
          <span><strong>{activeCount}</strong> active</span>
          <span><strong>{totalCalls}</strong> actions</span>
          <span className={attentionCount > 0 ? 'is-attention' : ''}><strong>{attentionCount}</strong> review</span>
        </div>
        <div className="prep-commandbar__actions">
          {run?.status === 'running' ? (
            <Tip label="Pause all delegate work after the current safe step">
              <IconButton label="Pause preparation" variant="outline" onClick={onPausePreparation}><CirclePause size={16} /></IconButton>
            </Tip>
          ) : null}
          {run?.phase === 'preparation' ? (
            <Tip label={blockedCount > 0 ? `Release ${blockedCount} blocked ${blockedCount === 1 ? 'delegate' : 'delegates'} before preparation continues` : 'Run delegate preparation to its next boundary'}>
              <span>
                <Button size="sm" loading={pending !== undefined} disabled={prepared.size >= delegates.length || blockedCount > 0} icon={<Play size={15} />} onClick={onRunPreparation}>
                  {blockedCount > 0 ? `${blockedCount} blocked` : run.status === 'paused' ? 'Continue preparation' : 'Run preparation'}
                </Button>
              </span>
            </Tip>
          ) : null}
          {run?.phase === 'conference_reset' ? (
            <Button size="sm" loading={pending !== undefined} icon={<KeyRound size={15} />} onClick={onStartConference}>Open conference</Button>
          ) : run?.phase === 'preparation' ? (
            <Tip label={`${Math.max(0, delegates.length - prepared.size)} delegates must finish before conference release`}>
              <span className="prep-conference-lock"><LockKeyhole size={14} />Conference locked</span>
            </Tip>
          ) : (
            <span className="prep-conference-lock prep-conference-lock--archived"><Archive size={14} />Preparation archived</span>
          )}
        </div>
      </header>

      <div className="prep-workspace">
        <aside className="prep-roster" aria-label="Delegate monitoring index">
          <header className="prep-pane-header">
            <div><strong>Delegates</strong><span>{visibleDelegates.length} shown</span></div>
            <div className="prep-search"><Search size={14} /><input value={delegateSearch} onChange={(event) => setDelegateSearch(event.target.value)} placeholder="Find country" aria-label="Find delegate" /></div>
          </header>
          <div className="prep-roster-signals" aria-label="Delegate state summary">
            <Tip label={`${activeCount} delegates working now`}><span className="is-active"><LoaderCircle size={12} className={activeCount > 0 ? 'prep-spinner' : ''} /><b>{activeCount}</b></span></Tip>
            <Tip label={`${prepared.size} delegates ready`}><span className="is-ready"><Check size={12} /><b>{prepared.size}</b></span></Tip>
            <Tip label={`${attentionCount} delegates need review`}><span className={attentionCount > 0 ? 'is-attention' : ''}><AlertTriangle size={12} /><b>{attentionCount}</b></span></Tip>
          </div>
          <div className="prep-roster__list">
            {visibleDelegates.map((delegate) => {
              const activity = latestPreparationActivity(delegate.id, invocations, liveActivities);
              const controller = activeController(delegate.id);
              const failures = failuresFor(delegate.id);
              const ready = prepared.has(delegate.id);
              const selected = selectedDelegateId === delegate.id;
              return (
                <button key={delegate.id} type="button" className={`prep-delegate-row${selected ? ' is-selected' : ''}`} onClick={() => setSelectedDelegateId(delegate.id)}>
                  <span className="prep-delegate-row__flag"><FlagAvatar country={delegate.country} size={25} /></span>
                  <span className="prep-delegate-row__main">
                    <span className="prep-delegate-row__identity"><strong>{delegate.country}</strong>{controller !== 'agent' ? <ShieldOff size={12} /> : null}</span>
                    <span className={`prep-delegate-row__activity${activity?.active ? ' is-live' : ''}`}>
                      {activity?.active ? <LoaderCircle size={11} className="prep-spinner" /> : ready ? <Check size={11} /> : <Search size={11} />}
                      {activity ? activityCopy(activity.reason, activity.id) : ready ? 'Preparation complete' : 'Waiting to begin'}
                    </span>
                  </span>
                  <span className="prep-delegate-row__signals">
                    <small title="Source reads">{sourceReadsFor(delegate.id)} src</small>
                    <small title="Tool actions">{callsFor(delegate.id)} act</small>
                    {failures > 0 ? <b>{failures}</b> : paperFor(delegate.id) ? <Check size={12} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        <section className="prep-activity" aria-label="Preparation activity history">
          <header className="prep-activity__header">
            <div>
              <strong>{monitorView === 'grid' ? 'Agent windows' : 'All delegate activity'}</strong>
              <span>{monitorView === 'grid' ? `${visibleDelegates.length} monitored delegates` : `Newest first · ${visibleTimeline.length} records`}</span>
            </div>
            <div className="prep-activity__tools">
              <nav className="prep-activity-filter" aria-label="Activity filters">
                {activityFilters.map((filter) => (
                  <Tip key={filter.id} label={`${filter.label} · ${activityCounts[filter.id]}`}>
                    <button type="button" className={activityFilter === filter.id ? 'is-active' : ''} aria-label={filter.label} aria-pressed={activityFilter === filter.id} onClick={() => setActivityFilter(filter.id)}>{filter.icon}<b>{activityCounts[filter.id]}</b></button>
                  </Tip>
                ))}
              </nav>
              <span className="prep-view-switch" role="group" aria-label="Monitor layout">
                <Tip label="Delegate grid">
                  <button type="button" className={monitorView === 'grid' ? 'is-active' : ''} aria-label="Show delegate grid" aria-pressed={monitorView === 'grid'} onClick={() => setMonitorView('grid')}><LayoutGrid size={14} /></button>
                </Tip>
                <Tip label="Combined history">
                  <button type="button" className={monitorView === 'stream' ? 'is-active' : ''} aria-label="Show combined history" aria-pressed={monitorView === 'stream'} onClick={() => setMonitorView('stream')}><Rows3 size={14} /></button>
                </Tip>
              </span>
            </div>
          </header>
          {monitorView === 'grid' ? (
            <div className="prep-agent-grid">
              {visibleDelegates.map((delegate) => (
                <AgentWindow
                  key={delegate.id}
                  delegate={delegate}
                  items={visibleTimeline.filter((item) => item.delegateId === delegate.id)}
                  selected={selectedDelegateId === delegate.id}
                  ready={prepared.has(delegate.id)}
                  active={liveDelegateIds.has(delegate.id)}
                  controller={activeController(delegate.id)}
                  sourceReads={sourceReadsFor(delegate.id)}
                  calls={callsFor(delegate.id)}
                  failures={failuresFor(delegate.id)}
                  expandedEventId={expandedEventId}
                  onSelect={() => setSelectedDelegateId(delegate.id)}
                  onEvent={(id) => { setSelectedDelegateId(delegate.id); setExpandedEventId((current) => current === id ? undefined : id); }}
                />
              ))}
              {visibleDelegates.length === 0 ? <p className="prep-empty">No delegates match this view.</p> : null}
            </div>
          ) : (
            <div className="prep-activity__stream">
              {visibleTimeline.map((item) => (
                <TimelineRow
                  key={item.id}
                  item={item}
                  delegate={delegates.find((delegate) => delegate.id === item.delegateId)}
                  expanded={expandedEventId === item.id}
                  onToggle={() => setExpandedEventId((current) => current === item.id ? undefined : item.id)}
                />
              ))}
              {visibleTimeline.length === 0 ? <p className="prep-empty">No activity matches this view.</p> : null}
            </div>
          )}
        </section>

        <aside className="prep-inspector" aria-label="Selected delegate inspector">
          <header className="prep-inspector__identity">
            {selectedDelegate ? <FlagAvatar country={selectedDelegate.country} size={32} /> : null}
            <div><span>Selected delegate</span><strong>{selectedDelegate?.country ?? 'None'}</strong></div>
            <span className={`prep-controller-state${selectedController !== 'agent' ? ' is-blocked' : ''}`}>
              {selectedController === 'agent' ? <ShieldCheck size={13} /> : <ShieldOff size={13} />}
              {selectedController === 'agent' ? 'Autonomous' : 'Human control'}
            </span>
          </header>
          <nav className="prep-inspector__tabs" aria-label="Delegate inspector sections">
            {([
              ['documents', 'Documents', FileText],
              ['intervene', 'Intervene', UserRoundCog],
              ['profile', 'Evidence', Brain],
            ] as const).map(([id, label, Icon]) => (
              <button key={id} type="button" className={inspectorTab === id ? 'is-active' : ''} onClick={() => setInspectorTab(id)}><Icon size={14} />{label}</button>
            ))}
          </nav>

          {inspectorTab === 'documents' ? (
            <section className="prep-document">
              <nav className="prep-document__tabs" aria-label="Live documents">
                {DOCUMENT_TABS.map((tab) => (
                  <button key={tab.id} type="button" className={documentTab === tab.id ? 'is-active' : ''} onClick={() => setDocumentTab(tab.id)}>{tab.icon}{tab.label}</button>
                ))}
              </nav>
              <div className="prep-document__meta">
                {documentTab === 'research' ? <span>Revision {debug.data?.research.revision ?? 0} · {debug.data?.research.codePoints.toLocaleString() ?? 0} characters</span> : null}
                {documentTab === 'notes' ? <span>Revision {debug.data?.notebook.revision ?? 0} · {debug.data?.notebook.codePoints.toLocaleString() ?? 0} characters</span> : null}
                {documentTab === 'position-paper' ? <span>{positionPaper ? `Revision ${positionPaper.currentRevision} · ${positionPaper.status}` : 'Not created'}</span> : null}
                {debug.isFetching || paperRevisions.isFetching ? <span className="prep-live-label"><LoaderCircle size={11} className="prep-spinner" />Syncing</span> : <span className="prep-live-label">Live</span>}
              </div>
              <div className="prep-document__canvas">
                {documentTab === 'research' ? <DocumentReading content={debug.data?.research.content} empty="No research memory is available." /> : null}
                {documentTab === 'notes' ? <DocumentReading content={debug.data?.notebook.content} empty="No notes are available." /> : null}
                {documentTab === 'position-paper' ? (
                  currentPaper ? (
                    <article className="prep-paper">
                      <header><small>Position paper</small><h3>{currentPaper.content.title}</h3>{currentPaper.content.topic ? <p>{currentPaper.content.topic}</p> : null}</header>
                      {currentPaper.content.preambulatoryClauses.map((clause) => <p key={clause.id}>{clause.text}</p>)}
                      {currentPaper.content.operativeClauses.map((clause, index) => <p key={clause.id}><strong>{index + 1}.</strong> {clause.text}</p>)}
                    </article>
                  ) : <p className="prep-empty">This delegate has no committed position paper.</p>
                ) : null}
              </div>
            </section>
          ) : null}

          {inspectorTab === 'intervene' ? (
            <section className="prep-intervention">
              <div className="prep-intervention__section">
                <div className="prep-section-title"><div><strong>Execution control</strong><span>Stop unsafe work or return control.</span></div>{selectedController !== 'agent' ? <span className="prep-state-tag">Blocked</span> : null}</div>
                {selectedController === 'agent' ? (
                  <Button variant="danger" size="sm" icon={<ShieldOff size={14} />} disabled={!selectedDelegate || busy} onClick={() => setConfirmBlock(true)}>Block delegate</Button>
                ) : (
                  <Button variant="outline" size="sm" icon={<ShieldCheck size={14} />} loading={changeController.isPending} onClick={releaseSelectedDelegate}>Release delegate</Button>
                )}
                <p>Blocking pauses the full run after the current safe step and transfers this delegate to human control.</p>
              </div>
              <div className="prep-intervention__section">
                <div className="prep-section-title"><div><strong>Operator guidance</strong><span>Delivered on the next preparation turn.</span></div><MessageSquareText size={15} /></div>
                <Textarea value={guidanceText} maxLength={4000} placeholder="Example: Compare your policy claims with two primary sources. Record conflicts in your notes." onChange={(event) => setGuidanceText(event.target.value)} />
                <div className="prep-guidance-compose__footer"><span>{guidanceText.length}/4000</span><Button size="sm" icon={<Send size={14} />} loading={sendGuidance.isPending} disabled={!guidanceText.trim() || run?.phase !== 'preparation'} onClick={nudgeSelectedDelegate}>Send guidance</Button></div>
              </div>
              <div className="prep-guidance-history">
                <div className="prep-section-title"><div><strong>Intervention record</strong><span>{selectedGuidance.length} messages</span></div></div>
                {selectedGuidance.map((item) => <article key={item.id}><time>{formatClock(item.createdAt)}</time><p>{item.text}</p></article>)}
                {selectedGuidance.length === 0 ? <p className="prep-empty prep-empty--small">No operator guidance recorded.</p> : null}
              </div>
            </section>
          ) : null}

          {inspectorTab === 'profile' ? (
            <section className="prep-evidence">
              <dl>
                <div><dt>Preparation status</dt><dd>{selectedDelegateId && prepared.has(selectedDelegateId) ? 'Complete' : 'In progress'}</dd></div>
                <div><dt>Source reads</dt><dd>{selectedDelegateId ? sourceReadsFor(selectedDelegateId) : 0}</dd></div>
                <div><dt>Tool actions</dt><dd>{selectedDelegateId ? callsFor(selectedDelegateId) : 0}</dd></div>
                <div><dt>Failed traces</dt><dd className={selectedDelegateId && failuresFor(selectedDelegateId) > 0 ? 'is-attention' : ''}>{selectedDelegateId ? failuresFor(selectedDelegateId) : 0}</dd></div>
                <div><dt>Reasoning records</dt><dd>{selectedDelegateId ? (preparationStats.get(selectedDelegateId)?.reasoning ?? 0) : 0}</dd></div>
                <div><dt>Position paper</dt><dd>{positionPaper ? `Revision ${positionPaper.currentRevision}` : 'Not created'}</dd></div>
                <div><dt>Controller</dt><dd>{selectedController}</dd></div>
              </dl>
              <div className="prep-evidence__note"><AlertTriangle size={14} /><p>Reasoning traces depend on provider support. Missing reasoning does not mean that the agent did not reason.</p></div>
              <Button variant="outline" size="sm" icon={<Rows3 size={14} />} onClick={() => { setMonitorView('stream'); setActivityFilter('all'); }}>Open combined history</Button>
            </section>
          ) : null}
        </aside>
      </div>

      <AlertDialog
        open={confirmBlock}
        onOpenChange={setConfirmBlock}
        title={`Block ${selectedDelegate?.country ?? 'delegate'}?`}
        description="The run will pause after the current safe step. This delegate will move to human control. Release the delegate before autonomous preparation can continue."
        confirmLabel="Block and pause"
        onConfirm={blockSelectedDelegate}
        busy={changeController.isPending}
      />
    </main>
  );
}
