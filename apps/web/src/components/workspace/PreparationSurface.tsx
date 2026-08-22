import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  Archive,
  Bot,
  Brain,
  Check,
  ChevronRight,
  CirclePause,
  FileText,
  KeyRound,
  LayoutGrid,
  LoaderCircle,
  LockKeyhole,
  NotebookPen,
  Play,
  Search,
  Send,
  ShieldOff,
  ShieldCheck,
  Sparkles,
  Rows3,
  Square,
  X,
  UserRoundCog,
  Wrench,
  Zap,
} from 'lucide-react';
import type { CommitteeDocumentView, Delegate, Invocation, InvocationTrace, PreparationStreamSegmentView, PreparationTask, ProceduralState, Run, ToolCallRecord } from '../../types.js';
import { useDocumentRevisions } from '../../api/document-queries.js';
import {
  useChangeController,
  useControllerAssignments,
  useOperatorGuidance,
  useSendOperatorGuidance,
  type OperatorGuidanceView,
} from '../../api/participation-queries.js';
import { useActivityDetail, useActivityTrace, useDelegateDebug } from '../../api/workspace-queries.js';
import { usePreparationCommand, usePreparationFeed, usePreparationOverview } from '../../api/preparation-queries.js';
import { toolSummaryFor, traceStatus, type ActivityTraceVm, type TraceNodeVm } from '../../committeeWorkspace.model.js';
import { buildV2TraceTree, activityTraceSummary } from '../../traceTree.v2.js';
import { toolReasoningRowsFromTrace } from '../../view-models/proceedings.js';
import { formatClock } from '../../lib.js';
import { activityCopy, renderMarkdown, toolCopy } from '../../present.js';
import { AlertDialog, Button, IconButton, Tip, useToast } from '../ui/index.js';
import { ActivityTraceInspector, defaultExpanded } from '../ActivityTraceInspector.js';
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
  channel?: 'model' | 'reasoning' | 'tool' | 'operator' | 'scheduler';
  title: string;
  status: string;
  summary?: string | undefined;
  detail?: unknown;
  live?: boolean | undefined;
};

type TranscriptEntry = {
  id: string;
  kind: 'assistant' | 'reasoning' | 'actions' | 'operator' | 'notice';
  createdAt: string;
  content?: string;
  items: TimelineItem[];
  live: boolean;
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
  onInterruptPreparation: () => void;
  onStartConference: () => void;
};

const DOCUMENT_TABS: Array<{ id: PreparationDocument; label: string; icon: ReactNode }> = [
  { id: 'research', label: 'Research', icon: <Brain size={14} /> },
  { id: 'notes', label: 'Notes', icon: <NotebookPen size={14} /> },
  { id: 'position-paper', label: 'Position paper', icon: <FileText size={14} /> },
];

/** Compact token-count formatting: 1_234 -> "1.2k", 12_345 -> "12k". */
function compactNumber(value: number): string {
  if (value < 1_000) return String(value);
  const scaled = value / 1_000;
  return `${scaled >= 10 ? Math.round(scaled) : Math.round(scaled * 10) / 10}k`;
}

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
      channel: 'scheduler',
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
      channel: 'scheduler',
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
        channel: 'tool',
        title: toolCopy(call.name, call.providerCallId),
        status: call.status,
        summary: toolSummaryFor(safeJson(call.result), call.name),
        detail: { invocationId: trace.invocationId, providerCallId: call.providerCallId, tool: call.name, arguments: call.arguments, result: call.result, status: call.status },
      });
    }
    for (const [index, message] of trace.messages.entries()) {
      if (message.role === 'assistant' && message.content.trim()) {
        items.push({
          id: `output:${trace.invocationId}:${index}`,
          delegateId: trace.delegateId,
          createdAt: message.createdAt,
          kind: 'activity',
          channel: 'model',
          title: 'Model output',
          status: trace.status,
          summary: message.content,
          detail: { invocationId: trace.invocationId, model: message.model, providerRequestId: message.providerRequestId },
        });
      }
      if (!message.reasoning?.trim()) continue;
      items.push({
        id: `reasoning:${trace.invocationId}:${index}`,
        delegateId: trace.delegateId,
        createdAt: message.createdAt,
        kind: 'reasoning',
        channel: 'reasoning',
        title: 'Reasoning trace recorded',
        status: 'recorded',
        summary: message.reasoning,
        detail: {
          reasoning: message.reasoning,
          invocationId: trace.invocationId,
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
      channel: 'operator',
      title: 'Operator guidance added',
      status: 'delivered',
      summary: item.text,
      detail: { text: item.text, source: 'operator', delivery: 'next preparation turn' },
    });
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function streamedTimeline(items: PreparationStreamSegmentView[]): TimelineItem[] {
  return items.flatMap((item) => {
    if (item.channel === 'lifecycle' && item.content.startsWith('mm.read.tokens=')) return [];
    const isMonitorFailure = item.channel === 'lifecycle' && item.content.startsWith('mm.read.failed=');
    const channelForDisplay = isMonitorFailure ? 'scheduler' : item.channel;
    const contentForDisplay = isMonitorFailure ? `Monitor: judge failed — fell back to deterministic (${item.content.slice('mm.read.failed='.length).slice(0, 160)})` : item.content;
    const isLifecycle = channelForDisplay === 'lifecycle' || channelForDisplay === 'validation';
    const failedLifecycle = isLifecycle && /fail|blocked_provider|tool_error|paused after/i.test(item.status + ' ' + contentForDisplay);
    const kind = channelForDisplay === 'tool' ? 'tool' : channelForDisplay === 'reasoning' ? 'reasoning' : channelForDisplay === 'operator' ? 'guidance' : failedLifecycle ? 'tool' : 'activity';
    const channel = channelForDisplay === 'output' ? 'model' : channelForDisplay === 'lifecycle' || channelForDisplay === 'validation' ? 'scheduler' : channelForDisplay;
    const isErrorContent = /tool_error|blocked_provider|paused after 3/i.test(contentForDisplay);
    const title = channelForDisplay === 'scheduler' ? contentForDisplay : isLifecycle && isErrorContent ? contentForDisplay : channelForDisplay === 'tool' ? `Tool · ${contentForDisplay}` : channelForDisplay === 'reasoning' ? 'Reasoning stream' : channelForDisplay === 'operator' ? 'Operator intervention' : isLifecycle ? contentForDisplay : 'Model output';
    const status = isMonitorFailure ? 'failed' : failedLifecycle || isErrorContent ? 'failed' : item.status;
    return [{
      id: `segment:${item.id}`,
      delegateId: item.delegateId,
      createdAt: item.createdAt,
      kind,
      channel,
      title,
      status,
      summary: ['scheduler', 'tool'].includes(channelForDisplay) || isLifecycle ? undefined : contentForDisplay,
      detail: { channel: item.channel, content: item.content, invocationId: item.invocationId, status: item.status, displayContent: contentForDisplay },
      live: item.status === 'streaming',
    }];
  });
}

function activityIcon(item: TimelineItem): ReactNode {
  if (item.live && item.channel === 'model') return <LoaderCircle size={14} className="prep-spinner" />;
  if (item.channel === 'scheduler') {
    if (item.title.startsWith('Monitor: judge failed')) return <AlertTriangle size={14} />;
    if (item.title.startsWith('Monitor:')) return <Brain size={14} />;
    if (item.title.startsWith('Focus:')) return <Sparkles size={14} />;
    if (item.title.startsWith('Preparation budget:')) return <Zap size={14} />;
    return <Sparkles size={14} />;
  }
  if (/preparation\.(tool_error|blocked_provider)/i.test(item.title) || /tool_error|blocked_provider|paused after/i.test(item.title + ' ' + String(item.summary ?? ''))) return <AlertTriangle size={14} />;
}
function DocumentReading({ content, empty }: { content: string | undefined; empty: string }) {
  if (!content?.trim()) return <p className="prep-empty">{empty}</p>;
  return <pre className="prep-document__text">{content}</pre>;
}

function detailRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function invocationIdFor(item: TimelineItem): string | undefined {
  const detail = detailRecord(item.detail);
  return typeof detail?.invocationId === 'string' ? detail.invocationId : undefined;
}

function isFailedStatus(status: string): boolean {
  return /fail|error|reject|invalid/i.test(status);
}

function transcriptFor(items: TimelineItem[]): TranscriptEntry[] {
  const streamedChannels = new Map<string, Set<string>>();
  const tracedTools = new Set<string>();
  for (const item of items) {
    const invocationId = invocationIdFor(item);
    if (!invocationId) continue;
    if (item.id.startsWith('segment:') && item.channel) {
      const channels = streamedChannels.get(invocationId) ?? new Set<string>();
      channels.add(item.channel);
      streamedChannels.set(invocationId, channels);
    }
    if (item.kind === 'tool' && typeof detailRecord(item.detail)?.providerCallId === 'string') tracedTools.add(invocationId);
  }

  // Within an invocation, reasoning (thinking) must precede tool actions —
  // provider streaming interleaves thinking_delta and toolcall_start, but the
  // delegate's thinking block should complete before tool activity is shown.
  // Sort stably: same invocationId → reasoning first, otherwise chronological.
  const sorted = [...items].sort((a, b) => {
    const aInv = invocationIdFor(a);
    const bInv = invocationIdFor(b);
    if (aInv && bInv && aInv === bInv) {
      const aIsReasoning = a.kind === 'reasoning';
      const bIsReasoning = b.kind === 'reasoning';
      if (aIsReasoning && !bIsReasoning) return -1;
      if (!aIsReasoning && bIsReasoning) return 1;
    }
    return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  });

  const entries: TranscriptEntry[] = [];
  for (const item of sorted) {
    const invocationId = invocationIdFor(item);
    const isStreamSegment = item.id.startsWith('segment:');
    if (item.channel === 'scheduler' && !/^(Monitor:|Focus:|Preparation budget:)/.test(item.title)) continue;
    if (item.kind === 'reasoning' && !isStreamSegment && invocationId && streamedChannels.get(invocationId)?.has('reasoning')) continue;
    if (item.kind === 'tool' && isStreamSegment && invocationId && tracedTools.has(invocationId)) continue;
    if (item.channel === 'model' && !isStreamSegment && invocationId && streamedChannels.get(invocationId)?.has('model')) continue;

    const kind: TranscriptEntry['kind'] = item.kind === 'tool'
      ? 'actions'
      : item.kind === 'reasoning'
        ? 'reasoning'
        : item.kind === 'guidance'
          ? 'operator'
          : item.channel === 'model'
            ? 'assistant'
            : 'notice';
    const content = item.summary ?? item.title;
    const previous = entries.at(-1);
    const mergeable = previous?.kind === kind && (
      kind === 'actions'
      || ((kind === 'assistant' || kind === 'reasoning')
        && invocationId !== undefined
        && invocationIdFor(previous.items[0]!) === invocationId)
    );
    if (mergeable && previous) {
      previous.items.push(item);
      previous.live ||= Boolean(item.live);
      if (kind !== 'actions') previous.content = `${previous.content ?? ''}${content}`;
      continue;
    }
    entries.push({ id: item.id, kind, createdAt: item.createdAt, ...(kind === 'actions' ? {} : { content }), items: [item], live: Boolean(item.live) });
  }
  return entries;
}

const PREPARATION_ACTIONS: Record<string, string> = {
  search_sources: 'Searched for sources',
  read_source: 'Read a source',
  read_research_bank: 'Reviewed research notes',
  write_research_bank: 'Updated research notes',
  read_conference_notes: 'Reviewed conference notes',
  write_conference_notes: 'Updated conference notes',
  end_preparation: 'Requested preparation completion',
};

function actionSummary(items: TimelineItem[]): string {
  const actions: string[] = [];
  const counts = new Map<string, number>();
  for (const item of items) {
    const detail = detailRecord(item.detail);
    const toolName = typeof detail?.tool === 'string'
      ? detail.tool
      : typeof detail?.content === 'string'
        ? detail.content
        : item.title.replace(/^Tool · /, '');
    const label = PREPARATION_ACTIONS[toolName] ?? toolCopy(toolName, item.id);
    if (!counts.has(label)) actions.push(label);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return actions.map((label) => `${label}${(counts.get(label) ?? 0) > 1 ? ` ×${counts.get(label)}` : ''}`).join(', ');
}

function TimelineRow({ item, delegate, expanded, onToggle }: {
  item: TimelineItem;
  delegate: Delegate | undefined;
  expanded: boolean;
  onToggle: () => void;
}) {
  const detailContent = detailRecord(item.detail)?.content;
  const detailText = typeof detailContent === 'string' ? detailContent : '';
  const failed = /fail|error|reject|invalid|tool_error|blocked_provider/i.test(item.status) || /preparation\.(tool_error|blocked_provider)|paused after 3/i.test(item.title + ' ' + String(item.summary ?? '') + ' ' + detailText);
  const icon = activityIcon(item);
  const isMonitor = item.channel === 'scheduler';
  const monitorTone = isMonitor && item.title.startsWith('Monitor: judge failed') ? 'failure' : isMonitor && item.title.startsWith('Monitor:') ? 'llm' : isMonitor && item.title.startsWith('Focus:') ? 'deterministic' : isMonitor && item.title.startsWith('Preparation budget:') ? 'budget' : undefined;
  return (
    <article className={`prep-event${item.live ? ' is-live' : ''}${failed ? ' is-attention' : ''}${isMonitor ? ' is-monitor' : ''}${monitorTone ? ` is-monitor--${monitorTone}` : ''}`}>
      <button type="button" className="prep-event__trigger" aria-expanded={expanded} onClick={onToggle}>
        <span className="prep-event__time">{formatClock(item.createdAt)}</span>
        <span className="prep-event__rail">{icon ? <span className="prep-event__icon">{icon}</span> : null}</span>
        <span className="prep-event__body">
          <span className="prep-event__identity">
            {delegate ? <FlagAvatar country={delegate.country} size={17} /> : null}
            <strong>{delegate?.country ?? item.delegateId}</strong>
            <small>{isMonitor ? `monitor${monitorTone ? ` · ${monitorTone}` : ''}` : item.kind === 'guidance' ? 'intervention' : item.kind}</small>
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
  prepStatus,
  currentTask,
  controller,
  sourceReads,
  calls,
  failures,
  paused,
  busy,
  canIntervene,
  tokensUsed,
  tokenBudget,
  activityState,
  activityUpdatedAt,
  prepRunning,
  opportunityTimeoutSeconds,
  prepPhase,
  onSelect,
  onEvent,
  onNudge,
  onTogglePause,
}: {
  delegate: Delegate;
  items: TimelineItem[];
  selected: boolean;
  ready: boolean;
  active: boolean;
  prepStatus?: string | undefined;
  currentTask?: string | null | undefined;
  controller: 'agent' | 'human' | 'assisted';
  sourceReads: number;
  calls: number;
  failures: number;
  paused: boolean;
  activityState?: 'idle' | 'thinking' | 'executing';
  activityUpdatedAt?: string | null | undefined;
  prepRunning?: boolean;
  opportunityTimeoutSeconds?: number | undefined;
  busy: boolean;
  canIntervene: boolean;
  tokensUsed: number;
  tokenBudget: number;
  prepPhase: boolean;
  onSelect: () => void;
  onEvent: (item: TimelineItem) => void;
  onNudge: (task: PreparationTask, text: string) => Promise<void>;
  onTogglePause: () => void;
}) {
  // §prep-activity-status: prefer authoritative state over UI inference.
  // - Stall: a provider call still in flight long past the CONFIGURED
  //   opportunity timeout is a stuck agent. The ceiling comes from the run's
  //   provider settings (opportunityTimeoutSeconds), not a hard-coded 150s.
  // - Stopped: never inferred from an idle heartbeat alone — with concurrent
  //   delegates an idle delegate between scheduled opportunities is simply
  //   standing by while its turn comes around (or while others are live).
  //   'Stopped — no work in flight' is warranted only from the authoritative
  //   durable status (blocked / budget-exhausted) or when the run has stopped
  //   driving preparation entirely (paused / review / completed) with work
  //   still unfinished; the run-wide scheduler phase is authoritative there.
  const lastActivityMs = activityUpdatedAt ? Date.now() - new Date(activityUpdatedAt).getTime() : null;
  const stallCeilingMs = (opportunityTimeoutSeconds ?? 480) * 1000;
  const stalled = activityState === 'thinking' && lastActivityMs !== null && lastActivityMs > stallCeilingMs;
  const stopped = activityState === 'idle' && !paused && !ready && (prepStatus === 'blocked_provider' || prepStatus === 'incomplete_budget_exhausted' || !prepRunning);
  const threadRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const latestItem = items.at(-1);
  const transcript = useMemo(() => transcriptFor(items), [items]);
  const [draft, setDraft] = useState('');
  const [task, setTask] = useState<PreparationTask>('conference_notes');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    const thread = threadRef.current;
    if (thread && stickToBottom.current) thread.scrollTop = thread.scrollHeight;
  }, [items.length, latestItem?.status, latestItem?.summary]);

  return (
    <article className={`prep-agent-window${selected ? ' is-selected' : ''}${failures > 0 && !ready ? ' is-attention' : ''}${stalled ? ' is-stalled' : ''}${stopped ? ' is-stopped' : ''}${prepStatus==='blocked_provider' ? ' is-blocked-provider' : ''}${prepStatus==='validation_flagged' ? ' is-flagged' : ''}`}>
      <button type="button" className="prep-agent-window__header" onClick={onSelect}>
        <FlagAvatar country={delegate.country} size={22} />
        <span className="prep-agent-window__identity">
          <strong>{delegate.country}</strong>
          <small className={stalled ? 'prep-agent-window__stalled' : stopped ? 'prep-agent-window__stopped' : prepStatus==='blocked_provider' ? 'prep-agent-window__blocked' : prepStatus==='validation_flagged' ? 'prep-agent-window__flagged' : undefined} style={prepStatus==='blocked_provider' ? {color:'var(--danger, #dc2626)',fontWeight:700} : prepStatus==='validation_flagged' ? {color:'var(--warning, #b54708)',fontWeight:600} : undefined}>
            {prepStatus==='blocked_provider' ? `Blocked — ${String(currentTask ?? 'prep')} ${failures}/3: ${[...items].reverse().find((i)=>/blocked_provider|tool_error|paused after/i.test(i.title + ' ' + String(i.summary ?? '')))?.title?.slice(0,70) ?? 'provider failures'} — operator: nudge / extend_budget / accept_incomplete` : stalled ? `Stalled — ${String(currentTask ?? 'prep')} ${Math.round((lastActivityMs ?? 0) / 1000)}s — provider call stuck` : activityState === 'thinking' ? `Thinking — ${String(currentTask ?? 'prep')} awaiting tool call` : activityState === 'executing' ? `Executing — ${String(currentTask ?? 'prep')} running tool calls` : ready ? `Ready — ${String(currentTask ?? 'prep')} verified, awaiting approve_review` : prepStatus === 'validation_flagged' ? (currentTask === 'final_readiness' ? `Needs revision — flagged at final_readiness (${failures}) — return_for_revision or nudge` : `Retrying — ${String(currentTask ?? 'prep')} ${failures}/3 — auto-retrying`) : prepStatus === 'incomplete_budget_exhausted' ? `Budget exhausted — ${String(currentTask ?? 'prep')} ${compactNumber(tokensUsed)}/${compactNumber(tokenBudget)} — extend or accept` : prepStatus === 'coverage_met' ? `Verifying — ${String(currentTask ?? 'prep')} completion check` : stopped ? `Paused — ${String(currentTask ?? 'prep')} no work in flight` : prepStatus==='working' ? `Working — ${String(currentTask ?? 'prep')}` : `Standing by — ${String(currentTask ?? 'prep')} idle`} · {sourceReads} sources · {calls} actions{failures > 0 && prepStatus !== 'blocked_provider' ? ` · ${failures} flagged` : ''}
          </small>
          <small className="prep-agent-window__tokens" title={`Generated tokens used / preparation token budget (${tokensUsed.toLocaleString()} / ${tokenBudget.toLocaleString()})`}><Zap size={9} />{compactNumber(tokensUsed)} / {compactNumber(tokenBudget)} tokens</small>
        </span>
        <span className={`prep-agent-window__state${active || activityState === 'thinking' || activityState === 'executing' ? ' is-live' : ''}${stalled ? ' is-stalled' : ''}${stopped ? ' is-stopped' : ''}${controller !== 'agent' ? ' is-blocked' : ''}${prepStatus==='blocked_provider' ? ' is-blocked-provider' : ''}`}>
          {prepStatus==='blocked_provider' ? <AlertTriangle size={12} /> : controller !== 'agent' ? <ShieldOff size={12} /> : stalled || active || prepStatus==='coverage_met' ? <LoaderCircle size={12} className="prep-spinner" /> : ready ? <Check size={12} /> : stopped ? <AlertTriangle size={12} /> : <CirclePause size={12} />}
        </span>
      </button>
      <div
        ref={threadRef}
        className="prep-agent-window__thread"
        onScroll={(event) => {
          const target = event.currentTarget;
          stickToBottom.current = target.scrollHeight - target.scrollTop - target.clientHeight < 56;
        }}
      >
        {transcript.map((entry) => {
          if (entry.kind === 'assistant') return (
            <article key={entry.id} className={`prep-transcript-turn prep-transcript-turn--assistant${entry.live ? ' is-live' : ''}`}>
              <span className="prep-transcript-turn__icon">{entry.live ? <LoaderCircle size={14} className="prep-spinner" /> : <Bot size={14} />}</span>
              <div className="prep-transcript-turn__prose">{renderMarkdown(entry.content ?? '')}</div>
            </article>
          );
          if (entry.kind === 'reasoning') return (
            <details key={entry.id} className="prep-transcript-reasoning" open={prepPhase}>
              <summary><Brain size={13} /><span>Thinking</span><ChevronRight size={12} /></summary>
              <div className="prep-transcript-reasoning__content">{renderMarkdown(entry.content ?? '')}</div>
            </details>
          );
          if (entry.kind === 'actions') {
            const failed = entry.items.some((item) => isFailedStatus(item.status));
            const inspectItem = (failed ? entry.items.find((item) => isFailedStatus(item.status)) : undefined) ?? entry.items.at(-1)!;
            return (
              <button key={entry.id} type="button" className={`prep-transcript-actions${failed ? ' is-attention' : ''}`} onClick={() => onEvent(inspectItem)}>
                <Wrench size={13} />
                <span>{actionSummary(entry.items)}</span>
                <small>{entry.live ? 'running' : failed ? 'needs review' : entry.items.length === 1 ? '1 action' : `${entry.items.length} actions`}</small>
                <ChevronRight size={12} />
              </button>
            );
          }
          if (entry.kind === 'operator') return (
            <article key={entry.id} className="prep-transcript-turn prep-transcript-turn--operator">
              <div className="prep-transcript-turn__operator-copy">{entry.content}</div>
            </article>
          );
          // §monitor-display: scheduler lines are monitor behavior — deterministic focus or LLM judge nudge — surfaced distinctly in the delegate's own transcript. Both modes use the same storage (scheduler channel) and are correlated per-invocation via streamedTimeline; deterministic is `Focus:` and LLM is `Monitor:`.
          const firstChannel = entry.items[0]?.channel;
          if (firstChannel === 'scheduler') {
            const raw = entry.content ?? entry.items[0]?.title ?? '';
            let tone: 'deterministic' | 'llm' | 'budget' | 'failure' | 'generic' = 'generic';
            let label = 'Monitor';
            let icon: ReactNode = <Sparkles size={12} />;
            let body = raw;
            if (raw.startsWith('Monitor: judge failed')) {
              tone = 'failure';
              label = 'Monitor — LLM judge failed';
              icon = <AlertTriangle size={12} />;
              body = raw.slice('Monitor:'.length).trim();
            } else if (raw.startsWith('Monitor:')) {
              tone = 'llm';
              label = 'Monitor — LLM judge';
              icon = <Brain size={12} />;
              body = raw.slice('Monitor:'.length).trim();
            } else if (raw.startsWith('Focus:')) {
              tone = 'deterministic';
              label = 'Monitor — deterministic';
              icon = <Sparkles size={12} />;
              body = raw.slice('Focus:'.length).trim();
            } else if (raw.startsWith('Preparation budget:')) {
              tone = 'budget';
              label = 'Budget reminder';
              icon = <Zap size={12} />;
              body = raw;
            }
            return (
              <button key={entry.id} type="button" className={`prep-transcript-monitor prep-transcript-monitor--${tone}${entry.items[0]?.status === 'failed' ? ' is-attention' : ''}`} onClick={() => onEvent(entry.items[0]!)}>
                <span className="prep-transcript-monitor__icon">{icon}</span>
                <span className="prep-transcript-monitor__body">
                  <strong className="prep-transcript-monitor__label">{label}</strong>
                  <span className="prep-transcript-monitor__text">{body}</span>
                </span>
                <ChevronRight size={11} />
              </button>
            );
          }
          return (
            <button key={entry.id} type="button" className="prep-transcript-notice" onClick={() => onEvent(entry.items[0]!)}>
              <AlertTriangle size={12} /><span>{entry.content}</span><ChevronRight size={11} />
            </button>
          );
        })}
        {items.length === 0 ? (
          <div className="prep-agent-window__empty">
            <Bot size={15} />
            <span>{ready ? 'No recorded activity in this view.' : 'Waiting for the first preparation turn.'}</span>
          </div>
        ) : null}
      </div>
      <form
        className="prep-agent-composer"
        onSubmit={(event) => {
          event.preventDefault();
          const text = draft.trim();
          if (!text || sending || busy || !canIntervene) return;
          setSending(true);
          void onNudge(task, text)
            .then(() => setDraft(''))
            .finally(() => setSending(false));
        }}
      >
        <textarea
          rows={1}
          maxLength={4000}
          value={draft}
          disabled={!canIntervene}
          aria-label={`Nudge ${delegate.country}`}
          placeholder={canIntervene ? `Nudge ${delegate.country}…` : 'Nudges unavailable in this phase'}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <div className="prep-agent-composer__toolbar">
          <select value={task} disabled={!canIntervene || busy} aria-label={`Nudge task for ${delegate.country}`} onChange={(event) => setTask(event.target.value as PreparationTask)}>
            <option value="research_foundation">Research</option>
            <option value="position_paper">Position paper</option>
            <option value="conference_notes">Conference notes</option>
            <option value="final_readiness">Final readiness</option>
          </select>
          <span className="prep-agent-composer__count">{draft.length > 0 ? `${draft.length}/4000` : 'Enter to send'}</span>
          <button
            type="button"
            className="prep-agent-composer__control"
            disabled={!canIntervene || busy}
            aria-label={paused ? `Continue ${delegate.country}` : `Pause ${delegate.country}`}
            title={paused ? 'Continue delegate' : 'Pause delegate'}
            onClick={onTogglePause}
          >
            {paused ? <Play size={13} /> : <CirclePause size={13} />}
          </button>
          <button
            type="submit"
            className="prep-agent-composer__send"
            disabled={!draft.trim() || !canIntervene || busy || sending}
            aria-label={`Send nudge to ${delegate.country}`}
            title="Send nudge"
          >
            {sending ? <LoaderCircle size={13} className="prep-spinner" /> : <Send size={13} />}
          </button>
        </div>
      </form>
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
  onInterruptPreparation,
  onStartConference,
}: PreparationSurfaceProps) {
  const [selectedDelegateId, setSelectedDelegateId] = useState<string | undefined>(delegates[0]?.id);
  const [documentTab, setDocumentTab] = useState<PreparationDocument>('research');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('documents');
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>('all');
  const [monitorView, setMonitorView] = useState<MonitorView>('grid');
  const [delegateSearch, setDelegateSearch] = useState('');
  const [expandedEventId, setExpandedEventId] = useState<string | undefined>();
  const [budgetTopUp, setBudgetTopUp] = useState(4_000);
  const [returnFeedback, setReturnFeedback] = useState('');
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [traceSelection, setTraceSelection] = useState<{ invocationId: string; providerCallId?: string } | undefined>();
  const [traceExpandedIds, setTraceExpandedIds] = useState<Set<string>>(() => new Set());
  const [traceCollapsedIds, setTraceCollapsedIds] = useState<Set<string>>(() => new Set());
  const [monitoredIds, setMonitoredIds] = useState<string[]>(() => delegates.slice(0, 4).map((delegate) => delegate.id));
  const [confirmBlock, setConfirmBlock] = useState(false);
  const { toast } = useToast();

  useEffect(() => {
    setSelectedDelegateId((current) => delegates.some((delegate) => delegate.id === current) ? current : delegates[0]?.id);
    setMonitoredIds((current) => {
      const retained = current.filter((id) => delegates.some((delegate) => delegate.id === id)).slice(0, 4);
      for (const delegate of delegates) if (retained.length < 4 && !retained.includes(delegate.id)) retained.push(delegate.id);
      return retained;
    });
  }, [delegates]);

  const selectedDelegate = delegates.find((delegate) => delegate.id === selectedDelegateId);
  const debug = useDelegateDebug(run?.id, selectedDelegateId, undefined, true);
  const controllers = useControllerAssignments(run?.id);
  const changeController = useChangeController(run?.id);
  const guidance = useOperatorGuidance(run?.id);
  const sendGuidance = useSendOperatorGuidance(run?.id);
  const preparation = usePreparationOverview(run);
  const preparationCommand = usePreparationCommand(run);
  const preparationFeed = usePreparationFeed(run, monitoredIds);
  const selectedTraceInvocation = traceSelection ? invocations.find((item) => item.id === traceSelection.invocationId) : undefined;
  const selectedTraceActivityId = selectedTraceInvocation?.activity_id ?? undefined;
  const traceActivityDetail = useActivityDetail(run?.id, selectedTraceActivityId);
  const traceActivity = useActivityTrace(run?.id, selectedTraceActivityId);
  const selectedTraceReasoning = useMemo(
    () => selectedTraceActivityId && traceActivity.data ? toolReasoningRowsFromTrace(traceActivity.data, selectedTraceActivityId).reasoningRows : [],
    [selectedTraceActivityId, traceActivity.data],
  );
  const selectedTraceVm = useMemo<ActivityTraceVm | undefined>(() => {
    if (!traceActivityDetail.data || !traceActivity.data) return undefined;
    const tree = buildV2TraceTree(traceActivity.data, { reasoningRows: selectedTraceReasoning, reasoningAvailable: selectedTraceReasoning.length > 0 });
    if (!tree) return undefined;
    const summary = activityTraceSummary(traceActivityDetail.data.activity, traceActivityDetail.data.attempt);
    return {
      activityId: traceActivityDetail.data.activity.id,
      delegateId: summary.delegateId,
      title: summary.title,
      status: traceStatus(summary.status),
      startedAt: summary.startedAt,
      step: summary.step,
      root: tree.root,
      ...(summary.finishedAt !== undefined ? { finishedAt: summary.finishedAt } : {}),
      ...(summary.committedAt !== undefined ? { committedAt: summary.committedAt } : {}),
    };
  }, [selectedTraceReasoning, traceActivity.data, traceActivityDetail.data]);

  const positionPaper = useMemo(
    () => documents.find((document) => document.documentType === 'position_paper' && document.ownerDelegateId === selectedDelegateId),
    [documents, selectedDelegateId],
  );
  const paperRevisions = useDocumentRevisions(run?.id, positionPaper?.id);
  const currentPaper = paperRevisions.data?.at(-1);
  const paperCharacters = useMemo(() => {
    const content = currentPaper?.content;
    if (!content) return 0;
    return [content.title, content.topic ?? '', ...(content.preambulatoryClauses ?? []).map((clause) => clause.text), ...(content.operativeClauses ?? []).map((clause) => clause.text)].join('').length;
  }, [currentPaper]);
  const preparationClosed = run !== undefined && run.phase !== 'preparation' && run.phase !== 'preparation_review';
  const preparationByDelegate = useMemo(() => new Map((preparation.data?.delegates ?? []).map((delegate) => [delegate.delegateId, delegate])), [preparation.data]);
  const prepared = useMemo(
    () => new Set(preparation.data?.delegates.filter((delegate) => delegate.status === 'ready' || delegate.status === 'accepted_incomplete').map((delegate) => delegate.delegateId) ?? (preparationClosed ? delegates.map((delegate) => delegate.id) : (state?.prepared ?? []))),
    [delegates, preparation.data, preparationClosed, state?.prepared],
  );
  const timeline = useMemo(
    () => [...streamedTimeline(preparationFeed.data?.items ?? []), ...buildTimeline(traces, liveActivities, guidance.data ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [guidance.data, liveActivities, preparationFeed.data?.items, traces],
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
  const failuresFor = (delegateId: string) => preparationStats.get(delegateId)?.failures ?? 0;
  const callsFor = (delegateId: string) => {
    const stats = preparationStats.get(delegateId);
    return stats ? Math.max(stats.tracedCalls, stats.recordedCalls) : 0;
  };
  const sourceReadsFor = (delegateId: string) => preparationByDelegate.get(delegateId)?.sourceReads ?? Number(state?.preparationSourceReads?.[delegateId] ?? 0);
  const paperFor = (delegateId: string) => paperByDelegate.get(delegateId);
  const activeCount = preparation.data?.delegates.filter((delegate) => delegate.status === 'working').length ?? liveDelegateIds.size;
  const attentionCount = delegates.filter((delegate) => (preparationByDelegate.get(delegate.id)?.failureCount ?? failuresFor(delegate.id)) > 0 || ['validation_flagged', 'incomplete_budget_exhausted', 'blocked_provider'].includes(preparationByDelegate.get(delegate.id)?.status ?? '') || activeController(delegate.id) !== 'agent').length;
  const blockedCount = delegates.filter((delegate) => activeController(delegate.id) !== 'agent').length;
  // §prep-auto: preparation is always auto - never stop per round.
  const prepAutoKey = useRef<string | null>(null);
  useEffect(() => {
    if (run?.phase !== 'preparation') {
      prepAutoKey.current = null;
      return;
    }
    if (run.status !== 'paused' || !preparation.data || pending !== undefined) return;
    if (preparationClosed) return;
    if (preparation.data.provider.state === 'open') return;
    if ((preparation.data.delegates.filter((d) => d.status === 'working').length ?? 0) === 0) return;
    if (blockedCount > 0) return;
    const key = `${run.id}:${run.stepSeq}:${preparation.data.delegates.map((d) => d.delegateId + ':' + d.status).join(',')}`;
    if (prepAutoKey.current === key) return;
    prepAutoKey.current = key;
    onRunPreparation();
  }, [run?.id, run?.phase, run?.status, run?.stepSeq, preparation.data, preparationClosed, blockedCount, pending, onRunPreparation]);

  const reviewReady = delegates.length > 0 && prepared.size === delegates.length;
  const reviewLockedReason = !reviewReady ? `${delegates.length - prepared.size} delegates still require review or acceptance — ${preparation.data?.delegates.filter((d) => d.status !== 'ready' && d.status !== 'accepted_incomplete').map((d) => `${d.country}:${d.status}`).join(', ') || 'waiting for data'}` : '';
  const totalCalls = traces.filter((trace) => trace.phase === 'preparation').reduce((total, trace) => total + trace.summary.toolCallCount, 0);

  const visibleDelegates = delegates.filter((delegate) => !delegateSearch || delegate.country.toLowerCase().includes(delegateSearch.toLowerCase()));
  const monitoredDelegates = monitoredIds.map((id) => delegates.find((delegate) => delegate.id === id)).filter((delegate): delegate is Delegate => Boolean(delegate));

  const showDelegate = (delegateId: string) => {
    setSelectedDelegateId(delegateId);
    setMonitoredIds((current) => current.includes(delegateId) ? current : current.length < 4 ? [...current, delegateId] : [...current.slice(0, 3), delegateId]);
  };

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
  const busy = pending !== undefined || changeController.isPending || sendGuidance.isPending || preparationCommand.isPending;

  const openTimelineItem = (item: TimelineItem) => {
    setSelectedDelegateId(item.delegateId);
    if (item.kind === 'tool' || item.kind === 'activity') {
      const detail = detailRecord(item.detail);
      const invocationId = typeof detail?.invocationId === 'string' ? detail.invocationId : undefined;
      if (invocationId && invocations.some((invocation) => invocation.id === invocationId)) {
        const providerCallId = typeof detail?.providerCallId === 'string' ? detail.providerCallId : undefined;
        setTraceSelection({ invocationId, ...(providerCallId ? { providerCallId } : {}) });
        setTraceExpandedIds(new Set());
        setTraceCollapsedIds(new Set());
        setInspectorOpen(false);
        return;
      }
    }
    setExpandedEventId((current) => current === item.id ? undefined : item.id);
  };

  const toggleTraceNode = (node: TraceNodeVm) => {
    if (traceExpandedIds.has(node.id)) {
      setTraceExpandedIds((current) => { const next = new Set(current); next.delete(node.id); return next; });
      setTraceCollapsedIds((current) => new Set(current).add(node.id));
      return;
    }
    if (traceCollapsedIds.has(node.id)) {
      setTraceCollapsedIds((current) => { const next = new Set(current); next.delete(node.id); return next; });
      return;
    }
    if (defaultExpanded(node, traceSelection?.providerCallId)) setTraceCollapsedIds((current) => new Set(current).add(node.id));
    else setTraceExpandedIds((current) => new Set(current).add(node.id));
  };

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

  const nudgeDelegate = async (delegate: Delegate, task: PreparationTask, text: string): Promise<void> => {
    try {
      await preparationCommand.mutateAsync({ action: 'nudge', delegateIds: [delegate.id], task, text });
      toast('success', `Nudge sent to ${delegate.country}`, 'It will be included in the next preparation turn.');
    } catch (error) {
      toast('error', 'Nudge failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  const toggleDelegatePause = (delegate: Delegate, paused: boolean) => {
    const action = paused ? 'continue' : 'pause';
    preparationCommand.mutate(
      { action, delegateIds: [delegate.id] },
      {
        onSuccess: () => toast('success', `${delegate.country} ${paused ? 'continued' : 'paused'}`, paused ? 'The next preparation opportunity may begin.' : 'No new opportunity will begin for this delegate.'),
        onError: (error) => toast('error', `${paused ? 'Continue' : 'Pause'} failed`, error instanceof Error ? error.message : String(error)),
      },
    );
  };

  return (
    <main
      className="ws-surface prep-lab"
      aria-label="Preparation research workspace"
      onPointerDown={(event) => {
        const target = event.target as HTMLElement;
        if (inspectorOpen && !target.closest('.prep-inspector') && !target.closest('.prep-agent-window__header')) setInspectorOpen(false);
        if (traceSelection && !target.closest('.prep-trace-overlay') && !target.closest('.stream-tool')) setTraceSelection(undefined);
      }}
    >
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
            <>
              <Tip label="Pause after current safe step — lets the active delegates finish, then pauses before next step">
                <IconButton label="Pause after step" variant="outline" onClick={onPausePreparation}><CirclePause size={16} /></IconButton>
              </Tip>
              <Tip label="Interrupt now — instantly abort current step, discard incomplete work & roll back to last complete action (SIGINT)">
                <IconButton label="Interrupt — discard & rollback" variant="ghost" onClick={onInterruptPreparation}><Square size={16} /></IconButton>
              </Tip>
            </>
          ) : null}
          {run?.phase === 'preparation' ? (
            <Tip label={blockedCount > 0 ? `Release ${blockedCount} blocked ${blockedCount === 1 ? 'delegate' : 'delegates'} before preparation continues` : run.status === 'paused' && run.stepSeq === 0 ? 'Start preparation — run preparation continuously until review or a safety pause' : 'Run preparation continuously until review or a safety pause'}>
              <span>
                <Button size="sm" loading={pending !== undefined} disabled={prepared.size >= delegates.length || blockedCount > 0} icon={<Play size={15} />} onClick={onRunPreparation}>
                  {blockedCount > 0 ? `${blockedCount} blocked` : run.status === 'paused' && run.stepSeq === 0 ? 'Start preparation' : run.status === 'paused' ? 'Continue preparation' : 'Run preparation'}
                </Button>
              </span>
            </Tip>
          ) : null}
          {run?.phase === 'preparation_review' ? (
            <Tip label={reviewReady ? 'Approve preparation and open the conference' : reviewLockedReason}>
              <span><Button size="sm" disabled={!reviewReady} loading={preparationCommand.isPending} icon={<KeyRound size={15} />} onClick={() => preparationCommand.mutate({ action: 'approve_review' }, { onError: (error) => toast('error', 'Review is not ready', error instanceof Error ? error.message : String(error)) })}>Approve &amp; open conference</Button></span>
            </Tip>
          ) : run?.phase === 'conference_reset' ? (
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
      {preparation.data?.provider.state === 'open' ? (
        <div className="prep-provider-banner" role="alert" style={{display:'flex',flexDirection:'column',gap:'8px',margin:'12px 16px',padding:'12px 14px',border:'1px solid var(--danger, #dc2626)',borderLeft:'4px solid var(--danger, #dc2626)',background:'color-mix(in srgb, var(--danger, #dc2626) 8%, var(--surface, #fff))',borderRadius:'6px'}}>
          <div style={{display:'flex',alignItems:'center',gap:'8px',color:'var(--danger, #dc2626)',fontWeight:700,fontSize:'12px'}}><AlertTriangle size={14} /> Provider paused — {preparation.data.provider.reason ?? 'Provider infrastructure failures crossed the preparation safety threshold.'} · {preparation.data.delegates.filter((d)=>d.failureCount>0).length} delegates affected</div>
          <ul style={{margin:0,paddingLeft:'18px',fontSize:'11px',color:'var(--text-secondary)'}}>
            {preparation.data.delegates.filter((d)=>d.failureCount>0).map((d)=>(
              <li key={d.delegateId}><strong>{d.country}</strong> — {d.status === 'blocked_provider' ? `Blocked — ${d.failureCount}/3 at ${String(d.currentTask ?? 'preparation')} — operator required (nudge / extend_budget / accept_incomplete)` : d.status === 'validation_flagged' ? `Flagged — ${d.failureCount} issue(s) at ${String(d.currentTask ?? 'preparation')} — awaiting nudge / return_for_revision` : `${d.failureCount} failure(s) at ${String(d.currentTask ?? 'preparation')}`} — status: {d.status}</li>
            ))}
            {preparation.data.delegates.filter((d)=>d.failureCount>0).length===0 ? <li>No per-delegate failures recorded in this window.</li> : null}
          </ul>
        </div>
      ) : null}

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
              const overviewDelegate = preparationByDelegate.get(delegate.id);
              const failures = overviewDelegate?.failureCount ?? failuresFor(delegate.id);
              const status = overviewDelegate?.status;
              const ready = prepared.has(delegate.id);
              const selected = selectedDelegateId === delegate.id;
              return (
                <button key={delegate.id} type="button" className={`prep-delegate-row${selected ? ' is-selected' : ''}${monitoredIds.includes(delegate.id) ? ' is-monitored' : ''}${status==='blocked_provider' ? ' is-blocked' : ''}${status==='validation_flagged' ? ' is-flagged' : ''}`} onClick={() => showDelegate(delegate.id)}>
                  <span className="prep-delegate-row__flag"><FlagAvatar country={delegate.country} size={20} /></span>
                  <span className="prep-delegate-row__main">
                    <span className="prep-delegate-row__identity"><strong>{delegate.country}</strong>{controller !== 'agent' ? <ShieldOff size={12} /> : null}</span>
                    {status === 'coverage_met' ? <span style={{fontSize:'9px',fontWeight:600,color:'#4f46e5',background:'color-mix(in srgb, #6366f1 12%, transparent)',padding:'2px 5px',borderRadius:'3px',whiteSpace:'nowrap'}}>Verifying — {String(overviewDelegate?.currentTask ?? 'prep')} completion check</span> : status === 'blocked_provider' ? <span style={{fontSize:'9px',fontWeight:700,color:'var(--danger, #dc2626)',background:'color-mix(in srgb, var(--danger, #dc2626) 12%, transparent)',padding:'2px 5px',borderRadius:'3px',whiteSpace:'nowrap'}}>Blocked — {failures}/3 at {String(overviewDelegate?.currentTask ?? 'prep')} — needs operator</span> : status === 'validation_flagged' ? <span style={{fontSize:'9px',fontWeight:600,color:'var(--warning, #b54708)',background:'color-mix(in srgb, var(--warning, #b54708) 12%, transparent)',padding:'2px 5px',borderRadius:'3px',whiteSpace:'nowrap'}}>{overviewDelegate?.currentTask === 'final_readiness' ? `Needs revision — flagged at final_readiness` : `Retrying — ${failures}/3 at ${String(overviewDelegate?.currentTask ?? 'prep')}`}</span> : status === 'incomplete_budget_exhausted' ? <span style={{fontSize:'9px',fontWeight:600,color:'var(--warning, #b54708)',background:'color-mix(in srgb, var(--warning, #b54708) 12%, transparent)',padding:'2px 5px',borderRadius:'3px',whiteSpace:'nowrap'}}>Budget exhausted — {String(overviewDelegate?.currentTask ?? 'prep')}</span> : status === 'working' ? <span style={{fontSize:'9px',color:'var(--prep-accent, #6b7280)',display:'inline-flex',alignItems:'center',gap:'3px'}}><LoaderCircle size={10} className="prep-spinner" />Working — {String(overviewDelegate?.currentTask ?? 'prep')}</span> : status === 'ready' ? <span style={{fontSize:'9px',color:'var(--success, #16a34a)',fontWeight:600}}>Ready — {String(overviewDelegate?.currentTask ?? 'prep')}</span> : status === 'paused' ? <span style={{fontSize:'9px',color:'var(--text-secondary)'}}>Paused</span> : null}
                  </span>
                  <span className="prep-delegate-row__signals">
                    {status === 'coverage_met' ? <LoaderCircle size={11} className="prep-spinner" /> : activity?.active ? <LoaderCircle size={11} className="prep-spinner" /> : failures > 0 ? <b>{failures}</b> : ready ? <Check size={12} /> : paperFor(delegate.id) ? <FileText size={11} /> : <CirclePause size={11} />}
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
              <span>{monitorView === 'grid' ? `${monitoredDelegates.length} of 4 windows · select a delegate to replace the last` : `Newest first · ${visibleTimeline.length} records`}</span>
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
              {monitoredDelegates.map((delegate) => (
                <AgentWindow
                  key={delegate.id}
                  delegate={delegate}
                  items={visibleTimeline.filter((item) => item.delegateId === delegate.id).reverse()}
                  selected={selectedDelegateId === delegate.id}
                  ready={prepared.has(delegate.id)}
                  prepStatus={preparationByDelegate.get(delegate.id)?.status}
                  currentTask={preparationByDelegate.get(delegate.id)?.currentTask}
                  active={['working','coverage_met'].includes(preparationByDelegate.get(delegate.id)?.status ?? '') || liveDelegateIds.has(delegate.id)}
                  activityState={preparationByDelegate.get(delegate.id)?.activityState ?? 'idle'}
                  activityUpdatedAt={preparationByDelegate.get(delegate.id)?.activityUpdatedAt}
                  prepRunning={run?.status === 'running' && run?.phase === 'preparation'}
                  opportunityTimeoutSeconds={run?.config.provider.opportunityTimeoutSeconds}
                  controller={activeController(delegate.id)}
                  sourceReads={sourceReadsFor(delegate.id)}
                  calls={callsFor(delegate.id)}
                  failures={failuresFor(delegate.id)}
                  paused={preparationByDelegate.get(delegate.id)?.paused ?? false}
                  busy={busy}
                  canIntervene={run?.phase === 'preparation' && activeController(delegate.id) === 'agent'}
                  tokensUsed={preparationByDelegate.get(delegate.id)?.generatedTokensUsed ?? 0}
                  tokenBudget={preparationByDelegate.get(delegate.id)?.generatedTokenBudget ?? run?.config.limits.preparationGeneratedTokens ?? 0}
                  prepPhase={run?.phase === 'preparation' || run?.phase === 'preparation_review'}
                  onSelect={() => { setSelectedDelegateId(delegate.id); setTraceSelection(undefined); setInspectorOpen(true); }}
                  onEvent={openTimelineItem}
                  onNudge={(task, text) => nudgeDelegate(delegate, task, text)}
                  onTogglePause={() => toggleDelegatePause(delegate, preparationByDelegate.get(delegate.id)?.paused ?? false)}
                />
              ))}
              {monitoredDelegates.length === 0 ? <p className="prep-empty">Select a delegate to open an agent window.</p> : null}
            </div>
          ) : (
            <div className="prep-activity__stream">
              {visibleTimeline.map((item) => (
                <TimelineRow
                  key={item.id}
                  item={item}
                  delegate={delegates.find((delegate) => delegate.id === item.delegateId)}
                  expanded={expandedEventId === item.id}
                  onToggle={() => openTimelineItem(item)}
                />
              ))}
              {visibleTimeline.length === 0 ? <p className="prep-empty">No activity matches this view.</p> : null}
            </div>
          )}
        </section>

        <aside className={`prep-inspector${inspectorOpen ? ' is-open' : ''}`} aria-label="Selected delegate inspector" aria-hidden={!inspectorOpen}>
          <header className="prep-inspector__identity">
            {selectedDelegate ? <FlagAvatar country={selectedDelegate.country} size={32} /> : null}
            <div><span>Selected delegate</span><strong>{selectedDelegate?.country ?? 'None'}</strong></div>
            <span className={`prep-controller-state${selectedController !== 'agent' ? ' is-blocked' : ''}`}>
              {selectedController === 'agent' ? <ShieldCheck size={13} /> : <ShieldOff size={13} />}
              {selectedController === 'agent' ? 'Autonomous' : 'Human control'}
            </span>
            <IconButton label="Close inspector" variant="ghost" onClick={() => setInspectorOpen(false)}><X size={16} /></IconButton>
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
                {documentTab === 'research' ? <span>Revision {debug.data?.research.revision ?? 0} · {(debug.data?.research.codePoints ?? 0).toLocaleString()} / {(run?.config.limits.bankCodePoints ?? 0).toLocaleString()} characters</span> : null}
                {documentTab === 'notes' ? <span>Revision {debug.data?.notebook.revision ?? 0} · {(debug.data?.notebook.codePoints ?? 0).toLocaleString()} / {(run?.config.limits.notebookCodePoints ?? 0).toLocaleString()} characters</span> : null}
                {documentTab === 'position-paper' ? <span>{positionPaper ? `Revision ${positionPaper.currentRevision} · ${positionPaper.status} · ${paperCharacters.toLocaleString()} characters` : 'Not created'}</span> : null}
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
                <div className="prep-section-title"><div><strong>Generated-token allowance</strong><span>Extend one delegate after operator review.</span></div></div>
                <div className="prep-budget-control"><input type="number" min={1} step={1000} value={budgetTopUp} onChange={(event) => setBudgetTopUp(Math.max(1, Number(event.target.value)))} /><Button variant="outline" size="sm" disabled={!selectedDelegateId || preparationCommand.isPending} onClick={() => selectedDelegateId && preparationCommand.mutate({ action: 'extend_budget', delegateIds: [selectedDelegateId], generatedTokens: budgetTopUp })}>Add tokens</Button></div>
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
                <div><dt>Generated tokens</dt><dd>{selectedDelegateId ? `${(preparationByDelegate.get(selectedDelegateId)?.generatedTokensUsed ?? 0).toLocaleString()} / ${(preparationByDelegate.get(selectedDelegateId)?.generatedTokenBudget ?? 0).toLocaleString()}` : '—'}</dd></div>
                <div><dt>Current task</dt><dd>{selectedDelegateId ? (preparationByDelegate.get(selectedDelegateId)?.currentTask?.replaceAll('_', ' ') ?? '—') : '—'}</dd></div>
                <div><dt>Controller</dt><dd>{selectedController}</dd></div>
              </dl>
              <div className="prep-evidence__note"><AlertTriangle size={14} /><p>Reasoning traces depend on provider support. Missing reasoning does not mean that the agent did not reason.</p></div>
              {run?.phase === 'preparation_review' && selectedDelegateId ? (
                <div className="prep-review-actions">
                  <form
                    className="prep-return-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      preparationCommand.mutate({
                        action: 'return_for_revision',
                        delegateIds: [selectedDelegateId],
                        task: 'final_readiness',
                        text: returnFeedback.trim() || 'Operator requested another preparation pass.',
                      });
                    }}
                  >
                    <input
                      value={returnFeedback}
                      onChange={(event) => setReturnFeedback(event.target.value)}
                      placeholder="Feedback for the revision round…"
                      aria-label={'Return feedback for ' + (selectedDelegate?.country ?? 'delegate')}
                      maxLength={4000}
                    />
                    <Button type="submit" size="sm" disabled={preparationCommand.isPending}>Return for revision</Button>
                  </form>
                  <Button size="sm" variant="outline" onClick={() => preparationCommand.mutate({ action: 'accept_incomplete', delegateIds: [selectedDelegateId] })}>Accept incomplete</Button>
                </div>
              ) : null}
              <Button variant="outline" size="sm" icon={<Rows3 size={14} />} onClick={() => { setMonitorView('stream'); setActivityFilter('all'); }}>Open combined history</Button>
            </section>
          ) : null}
        </aside>

        <aside className={`prep-trace-overlay${traceSelection ? ' is-open' : ''}`} aria-label="Preparation tool trace inspector" aria-hidden={!traceSelection}>
          {selectedTraceInvocation ? (
            <ActivityTraceInspector
              activity={selectedTraceInvocation}
              trace={selectedTraceVm}
              delegates={delegates}
              historical={false}
              terminal={run?.status === 'completed' || run?.status === 'failed'}
              loading={!selectedTraceVm && (traceActivityDetail.isLoading || traceActivity.isLoading || traceActivityDetail.isFetching || traceActivity.isFetching)}
              traceError={traceActivityDetail.isError || traceActivity.isError}
              expandedIds={traceExpandedIds}
              collapsedIds={traceCollapsedIds}
              focusToolCallId={traceSelection?.providerCallId}
              reasoningRows={selectedTraceReasoning}
              focusReasoningId={undefined}
              onToggle={toggleTraceNode}
              onClose={() => setTraceSelection(undefined)}
              onSelectDelegate={(delegateId) => setSelectedDelegateId(delegateId)}
              onRetry={() => { void traceActivityDetail.refetch(); void traceActivity.refetch(); }}
            />
          ) : <p className="prep-empty">The recorded invocation for this tool call is unavailable.</p>}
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
