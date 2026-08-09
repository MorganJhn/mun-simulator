import { useMemo, useState, type ReactNode } from 'react';
import { ArrowsLeftRightIcon } from '@phosphor-icons/react/dist/csr/ArrowsLeftRight';
import { BookOpenTextIcon } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { CheckSquareIcon } from '@phosphor-icons/react/dist/csr/CheckSquare';
import { EarIcon } from '@phosphor-icons/react/dist/csr/Ear';
import { FileTextIcon } from '@phosphor-icons/react/dist/csr/FileText';
import { GaugeIcon } from '@phosphor-icons/react/dist/csr/Gauge';
import { GavelIcon } from '@phosphor-icons/react/dist/csr/Gavel';
import { HandIcon } from '@phosphor-icons/react/dist/csr/Hand';
import { MicrophoneStageIcon } from '@phosphor-icons/react/dist/csr/MicrophoneStage';
import { NotePencilIcon } from '@phosphor-icons/react/dist/csr/NotePencil';
import { PresentationChartIcon } from '@phosphor-icons/react/dist/csr/PresentationChart';
import { QuestionIcon } from '@phosphor-icons/react/dist/csr/Question';
import { ChatCircleDotsIcon } from '@phosphor-icons/react/dist/csr/ChatCircleDots';
import { XIcon } from '@phosphor-icons/react/dist/csr/X';
import { GitBranch, PanelsTopLeft } from 'lucide-react';
import type {
  ActivityDetail,
  CommitteeDocumentView,
  Delegate,
  DelegateDebug,
  Invocation,
  MotionView,
  ProceduralState,
  SubstreamSummary,
  ToolCallRecord,
  TraceEvent,
} from '../types.js';
import { useMotions } from '../api/motions-queries.js';
import { useDirectNotes, type DirectNoteView } from '../api/participation-queries.js';
import { useDelegateDebug, useWorkspaceState } from '../api/workspace-queries.js';
import { activityCopy, statusTone, title, toolCopy } from '../present.js';
import { formatClock, stepFromId } from '../lib.js';
import { motionFields, motionStatus, motionTypeLabel } from '../view-models/motions.js';
import type { ActivityTraceInspectorProps } from './ActivityTraceInspector.js';
import { ActivityTraceInspector } from './ActivityTraceInspector.js';
import { StatusIndicator } from './primitives.js';
import { FlagAvatar } from './workspace/ProceedingsStream.js';


type InspectorMode = 'resources' | 'trace';
type ResourceWorkspace = 'sources' | 'memory' | 'messages' | 'floor' | 'transcript' | 'points' | 'rooms' | 'documents' | 'state';

type ResourceSpec = {
  workspace: ResourceWorkspace;
  title: string;
  description: string;
  icon: ReactNode;
};

const iconProps = { size: 18, weight: 'duotone' as const };

/** Every canonical activity type owns a resource presentation. */
const RESOURCE_SPECS: Record<string, ResourceSpec> = {
  research_assignment: { workspace: 'memory', title: 'Research brief', description: 'Live research memory and the change made by this activity.', icon: <BookOpenTextIcon {...iconProps} /> },
  preparation_finalization: { workspace: 'memory', title: 'Final preparation brief', description: 'The delegate record at the preparation boundary.', icon: <CheckSquareIcon {...iconProps} /> },
  conference_session_reset: { workspace: 'state', title: 'Conference opening state', description: 'The committee state released to delegates.', icon: <GaugeIcon {...iconProps} /> },
  pass_diplomatic_note: { workspace: 'messages', title: 'Private diplomatic channel', description: 'The note, recipient, and prior private exchange.', icon: <ChatCircleDotsIcon {...iconProps} /> },
  prepare_motion: { workspace: 'floor', title: 'Motion floor', description: 'Motions from this window, order, and ballot outcome.', icon: <GavelIcon {...iconProps} /> },
  evaluate_motion: { workspace: 'floor', title: 'Motion ruling', description: 'Validity rulings and procedural order.', icon: <GavelIcon {...iconProps} /> },
  validate_and_order_motions: { workspace: 'floor', title: 'Motion order', description: 'The ordered docket and voting state.', icon: <CheckSquareIcon {...iconProps} /> },
  cast_vote: { workspace: 'floor', title: 'Procedural ballot', description: 'The motion under vote and the recorded roll call.', icon: <CheckSquareIcon {...iconProps} /> },
  open_caucus: { workspace: 'floor', title: 'Caucus order', description: 'The passed motion and the session it opened.', icon: <GavelIcon {...iconProps} /> },
  request_floor: { workspace: 'transcript', title: 'Speaker queue', description: 'Floor requests and the resulting recognition.', icon: <HandIcon {...iconProps} /> },
  recognize_speaker: { workspace: 'transcript', title: 'Recognition record', description: 'The speaker queue and Chair recognition.', icon: <MicrophoneStageIcon {...iconProps} /> },
  draft_speech: { workspace: 'transcript', title: 'Speech context', description: 'The floor record used to prepare the statement.', icon: <MicrophoneStageIcon {...iconProps} /> },
  deliver_speech: { workspace: 'transcript', title: 'Delivered speech', description: 'The published statement and nearby floor events.', icon: <MicrophoneStageIcon {...iconProps} /> },
  listen_to_speech: { workspace: 'memory', title: 'Listening notes', description: 'The speech context and the note change it produced.', icon: <EarIcon {...iconProps} /> },
  update_notes: { workspace: 'memory', title: 'Conference notes', description: 'The delegate notebook with additions and deletions.', icon: <NotePencilIcon {...iconProps} /> },
  raise_point: { workspace: 'points', title: 'Point from the floor', description: 'The point, target, and Chair ruling.', icon: <QuestionIcon {...iconProps} /> },
  answer_point: { workspace: 'points', title: 'Point response', description: 'The directed point and the recorded response.', icon: <QuestionIcon {...iconProps} /> },
  compact_delegate_session: { workspace: 'state', title: 'Context compaction', description: 'Delegate context state after compaction.', icon: <GaugeIcon {...iconProps} /> },
  chair_ruling: { workspace: 'state', title: 'Chair ruling', description: 'The procedural state and ruling record.', icon: <GavelIcon {...iconProps} /> },
  complete_run: { workspace: 'state', title: 'Final committee state', description: 'The closing state and final public record.', icon: <CheckSquareIcon {...iconProps} /> },
  deliberation_room_turn: { workspace: 'rooms', title: 'Room exchange', description: 'The delegate room, linked document, and room status.', icon: <ArrowsLeftRightIcon {...iconProps} /> },
  administer_deliberation_room: { workspace: 'rooms', title: 'Room administration', description: 'Active rooms, access, and membership limits.', icon: <ArrowsLeftRightIcon {...iconProps} /> },
  settle_deliberation_cycle: { workspace: 'rooms', title: 'Cycle settlement', description: 'Room outputs at the cycle boundary.', icon: <CheckSquareIcon {...iconProps} /> },
  request_cotw_floor: { workspace: 'transcript', title: 'Consultation queue', description: 'Requests for the consultation floor.', icon: <HandIcon {...iconProps} /> },
  deliver_cotw_speech: { workspace: 'transcript', title: 'Consultation statement', description: 'The statement and referenced public record.', icon: <MicrophoneStageIcon {...iconProps} /> },
  listen_to_cotw_speech: { workspace: 'memory', title: 'Consultation notes', description: 'The statement context and notebook change.', icon: <EarIcon {...iconProps} /> },
  present_draft_resolution: { workspace: 'documents', title: 'Draft resolution presentation', description: 'The presented document and sponsor record.', icon: <PresentationChartIcon {...iconProps} /> },
  ask_draft_resolution_question: { workspace: 'documents', title: 'Question docket', description: 'The document under review and questions from the floor.', icon: <QuestionIcon {...iconProps} /> },
  answer_draft_resolution_question: { workspace: 'documents', title: 'Sponsor response', description: 'The draft resolution and the recorded answer.', icon: <FileTextIcon {...iconProps} /> },
};

/** Tool-row selections refine the activity workspace to the exact resource
 * that the selected call read or changed. */
const TOOL_RESOURCE_SPECS: Record<string, ResourceSpec> = {
  search_sources: { workspace: 'sources', title: 'Source search', description: 'Queries, returned references, and selection context.', icon: <BookOpenTextIcon {...iconProps} /> },
  read_source: { workspace: 'sources', title: 'Source reader', description: 'The source record and text returned to the delegate.', icon: <BookOpenTextIcon {...iconProps} /> },
  read_research_bank: { workspace: 'memory', title: 'Research brief', description: 'The research memory available to this call.', icon: <BookOpenTextIcon {...iconProps} /> },
  write_research_bank: { workspace: 'memory', title: 'Research brief change', description: 'The exact research memory change made by this call.', icon: <NotePencilIcon {...iconProps} /> },
  end_preparation: { workspace: 'memory', title: 'Final preparation brief', description: 'The delegate record at the preparation boundary.', icon: <CheckSquareIcon {...iconProps} /> },
  read_conference_notes: { workspace: 'memory', title: 'Conference notes', description: 'The notebook available to this call.', icon: <BookOpenTextIcon {...iconProps} /> },
  write_conference_notes: { workspace: 'memory', title: 'Conference notes change', description: 'The exact notebook change made by this call.', icon: <NotePencilIcon {...iconProps} /> },
  read_direct_notes: { workspace: 'messages', title: 'Private note inbox', description: 'The private messages available to this delegate.', icon: <ChatCircleDotsIcon {...iconProps} /> },
  send_direct_note: { workspace: 'messages', title: 'Diplomatic note', description: 'The private note and its conversation context.', icon: <ChatCircleDotsIcon {...iconProps} /> },
  read_transcript: { workspace: 'transcript', title: 'Debate transcript', description: 'The public record read by the delegate.', icon: <EarIcon {...iconProps} /> },
  inspect_current_state: { workspace: 'state', title: 'Committee state', description: 'The procedural state returned to the delegate.', icon: <GaugeIcon {...iconProps} /> },
  raise_motion: { workspace: 'floor', title: 'Motion floor', description: 'Motions from this window, order, and ballot outcome.', icon: <GavelIcon {...iconProps} /> },
  request_floor: { workspace: 'transcript', title: 'Speaker queue', description: 'Floor requests and the resulting recognition.', icon: <HandIcon {...iconProps} /> },
  give_speech: { workspace: 'transcript', title: 'Delivered speech', description: 'The published statement and nearby floor events.', icon: <MicrophoneStageIcon {...iconProps} /> },
  raise_point: { workspace: 'points', title: 'Point from the floor', description: 'The point, target, and Chair ruling.', icon: <QuestionIcon {...iconProps} /> },
  answer_point: { workspace: 'points', title: 'Point response', description: 'The directed point and recorded response.', icon: <QuestionIcon {...iconProps} /> },
  cast_vote: { workspace: 'floor', title: 'Procedural ballot', description: 'The motion under vote and recorded roll call.', icon: <CheckSquareIcon {...iconProps} /> },
  end_turn: { workspace: 'state', title: 'Turn handoff', description: 'The committee state when the delegate returned the floor.', icon: <GaugeIcon {...iconProps} /> },
  submit_room_turn: { workspace: 'rooms', title: 'Room exchange', description: 'The negotiation room and linked document.', icon: <ArrowsLeftRightIcon {...iconProps} /> },
  request_cotw_floor: { workspace: 'transcript', title: 'Consultation queue', description: 'Requests for the consultation floor.', icon: <HandIcon {...iconProps} /> },
  give_cotw_speech: { workspace: 'transcript', title: 'Consultation statement', description: 'The statement and referenced public record.', icon: <MicrophoneStageIcon {...iconProps} /> },
  present_draft_resolution: { workspace: 'documents', title: 'Draft resolution presentation', description: 'The presented document and sponsor record.', icon: <PresentationChartIcon {...iconProps} /> },
  ask_draft_resolution_question: { workspace: 'documents', title: 'Question docket', description: 'The draft under review and question record.', icon: <QuestionIcon {...iconProps} /> },
  answer_draft_resolution_question: { workspace: 'documents', title: 'Sponsor response', description: 'The draft resolution and recorded answer.', icon: <FileTextIcon {...iconProps} /> },
};

const FALLBACK_SPEC: ResourceSpec = {
  workspace: 'state',
  title: 'Activity resources',
  description: 'Committee state and public records linked to this activity.',
  icon: <PanelsTopLeft size={18} />,
};

export type ActivityInspectorProps = ActivityTraceInspectorProps & {
  runId: string | undefined;
  detail: ActivityDetail | undefined;
  events: TraceEvent[];
  documents: CommitteeDocumentView[];
  rooms: SubstreamSummary[];
  currentState: ProceduralState | undefined;
  activityToolCalls: ToolCallRecord[];
  focusedToolName: string | undefined;
};

export function ActivityInspector(props: ActivityInspectorProps) {
  const {
    runId,
    detail,
    events,
    documents,
    rooms,
    currentState,
    activityToolCalls,
    focusedToolName,
    activity,
    trace,
    delegates,
    historical,
    terminal,
    loading,
    traceError,
    expandedIds,
    collapsedIds,
    focusToolCallId,
    reasoningRows,
    focusReasoningId,
    onToggle,
    onClose,
    onSelectDelegate,
    onRetry,
    overlay = false,
  } = props;
  const selectionKey = `${activity.id}:${focusToolCallId ?? ''}:${focusReasoningId ?? ''}`;
  const defaultMode: InspectorMode = focusReasoningId ? 'trace' : 'resources';
  const [view, setView] = useState<{ key: string; mode: InspectorMode }>({ key: selectionKey, mode: defaultMode });
  const mode = view.key === selectionKey ? view.mode : defaultMode;
  const setMode = (next: InspectorMode) => setView({ key: selectionKey, mode: next });

  const activityType = detail?.activity.activityType ?? activity.reason;
  const spec = (focusedToolName ? TOOL_RESOURCE_SPECS[focusedToolName] : undefined) ?? RESOURCE_SPECS[activityType] ?? FALLBACK_SPEC;
  const step = detail?.committedStep?.stepSeq ?? trace?.step ?? activity.step_seq ?? 0;
  const actorId = detail?.activity.actorId ?? activity.delegate_id;
  const delegate = delegates.find((item) => item.id === actorId);
  const country = delegate?.country ?? actorId ?? 'System';
  const resourcesOpen = mode === 'resources';
  const stateAtStep = useWorkspaceState(resourcesOpen ? runId : undefined, step > 0 ? step : undefined);
  const afterMemory = useDelegateDebug(resourcesOpen && actorId ? runId : undefined, actorId || undefined, step > 0 ? step : undefined, resourcesOpen && Boolean(actorId));
  const beforeMemory = useDelegateDebug(resourcesOpen && actorId && step > 1 ? runId : undefined, actorId || undefined, step > 1 ? step - 1 : undefined, resourcesOpen && Boolean(actorId) && step > 1);
  const relevantState = stateAtStep.data ?? currentState;
  const motionContext = useMemo(() => motionWindowContext(events, step), [events, step]);
  const motionQueries = useMotions(resourcesOpen && spec.workspace === 'floor' ? runId : undefined, motionContext.motionIds);
  const motions = motionQueries.flatMap((query) => query.data ? [query.data] : []);
  const directNotes = useDirectNotes(resourcesOpen && spec.workspace === 'messages' ? runId : undefined, actorId || undefined);
  const resourceLoading = resourcesOpen && (
    (!detail && loading)
    || stateAtStep.isLoading
    || (spec.workspace === 'memory' && afterMemory.isLoading)
    || (spec.workspace === 'floor' && motionQueries.some((query) => query.isLoading))
    || (spec.workspace === 'messages' && directNotes.isLoading)
  );
  const statusLabel = trace ? `${title(trace.status)} · record ${step || 'live'}` : title(activity.status);
  const historicLabel = historical ? 'Historical activity' : terminal ? 'Completed activity' : undefined;

  return (
    <section className="inspector activity-context" aria-label="Activity inspector">
      {!overlay ? (
        <header className="inspector__header">
          <span className="inspector__eyebrow">Selected activity</span>
          <span className="inspector__header-actions">
            <button type="button" className="btn btn--icon" aria-label="Close inspector" onClick={onClose}><XIcon size={16} weight="bold" /></button>
          </span>
        </header>
      ) : null}


      <div className="inspector__summary activity-context__summary">
        <FlagAvatar country={country} size={30} />
        <div className="inspector__summary-main">
          <span className="inspector__country">{country}</span>
          <span className="inspector__title">{activityCopy(activityType, activity.id)}</span>
        </div>
        <div className="inspector__summary-status">
          {historicLabel ? <span className="inspector__historic">{historicLabel}</span> : null}
          <StatusIndicator tone={statusTone(activity.status)} label={statusLabel} />
        </div>
      </div>

      <nav className="activity-context__tabs" aria-label="Activity inspector views">
        <button type="button" className={mode === 'resources' ? 'is-active' : ''} aria-pressed={mode === 'resources'} onClick={() => setMode('resources')}>
          {spec.icon}<span>Resources</span>
        </button>
        <button type="button" className={mode === 'trace' ? 'is-active' : ''} aria-pressed={mode === 'trace'} onClick={() => setMode('trace')}>
          <GitBranch size={16} /><span>Trace</span>
        </button>
      </nav>

      {mode === 'trace' ? (
        <ActivityTraceInspector
          activity={activity}
          trace={trace}
          delegates={delegates}
          historical={historical}
          terminal={terminal}
          loading={loading}
          traceError={traceError}
          expandedIds={expandedIds}
          collapsedIds={collapsedIds}
          focusToolCallId={focusToolCallId}
          reasoningRows={reasoningRows}
          focusReasoningId={focusReasoningId}
          onToggle={onToggle}
          onClose={onClose}
          onSelectDelegate={onSelectDelegate}
          onRetry={onRetry}
          overlay={overlay}
          embedded
        />
      ) : (
        <ActivityResources
          spec={spec}
          activityType={activityType}
          step={step}
          actorId={actorId}
          delegates={delegates}
          detail={detail}
          state={relevantState}
          events={events}
          documents={documents}
          rooms={rooms}
          motions={motions}
          motionContext={motionContext}
          beforeMemory={beforeMemory.data}
          afterMemory={afterMemory.data}
          toolCalls={activityToolCalls}
          notes={directNotes.data ?? []}
          focusedToolName={focusedToolName}
          focusToolCallId={focusToolCallId}
          loading={resourceLoading}
        />
      )}
    </section>
  );
}

function ActivityResources(props: {
  spec: ResourceSpec;
  activityType: string;
  step: number;
  actorId: string;
  delegates: Delegate[];
  detail: ActivityDetail | undefined;
  state: ProceduralState | undefined;
  events: TraceEvent[];
  documents: CommitteeDocumentView[];
  rooms: SubstreamSummary[];
  motions: MotionView[];
  motionContext: MotionContext;
  beforeMemory: DelegateDebug | undefined;
  afterMemory: DelegateDebug | undefined;
  toolCalls: ToolCallRecord[];
  notes: DirectNoteView[];
  focusedToolName: string | undefined;
  focusToolCallId: string | undefined;
  loading: boolean;
}) {
  const { spec, activityType, step, actorId, delegates, detail, state, events, documents, rooms, motions, motionContext, beforeMemory, afterMemory, toolCalls, notes, focusedToolName, focusToolCallId, loading } = props;
  const stepEvents = useMemo(() => eventsNearStep(events, step, detail?.committedStep?.id), [events, step, detail?.committedStep?.id]);

  return (
    <div className="activity-resources">
      <header className="activity-resources__header">
        <span className="activity-resources__icon">{spec.icon}</span>
        <div><h3>{spec.title}</h3><p>{spec.description}</p></div>
      </header>
      {loading ? <ResourceSkeleton /> : null}
      {!loading && spec.workspace === 'sources' ? <SourceResource toolCalls={toolCalls} focusToolCallId={focusToolCallId} /> : null}
      {!loading && spec.workspace === 'memory' ? (
        <MemoryResource
          activityType={activityType}
          focusedToolName={focusedToolName}
          before={beforeMemory}
          after={afterMemory}
          toolCalls={toolCalls}
          events={stepEvents}
        />
      ) : null}
      {!loading && spec.workspace === 'messages' ? <MessageResource notes={notes} toolCalls={toolCalls} activityId={detail?.activity.id} invocationIds={detail?.invocations.map((item) => item.id) ?? []} delegates={delegates} actorId={actorId} /> : null}
      {!loading && spec.workspace === 'floor' ? <FloorResource motions={motions} context={motionContext} state={state} delegates={delegates} /> : null}
      {!loading && spec.workspace === 'transcript' ? <TranscriptResource events={stepEvents} actorId={actorId} delegates={delegates} /> : null}
      {!loading && spec.workspace === 'points' ? <PointResource events={stepEvents} delegates={delegates} /> : null}
      {!loading && spec.workspace === 'rooms' ? <RoomResource rooms={rooms} documents={documents} step={step} /> : null}
      {!loading && spec.workspace === 'documents' ? <DocumentResource documents={documents} toolCalls={toolCalls} delegates={delegates} events={stepEvents} step={step} /> : null}
      {!loading && spec.workspace === 'state' ? <StateResource state={state} events={stepEvents} delegates={delegates} /> : null}
    </div>
  );
}

function ResourceSkeleton() {
  return <div className="activity-resource-skeleton" aria-label="Loading resources"><span /><span /><span /><span /></div>;
}

function directNoteRecipients(note: DirectNoteView): string[] {
  try {
    const parsed=JSON.parse(note.recipient_json) as unknown;
    if(Array.isArray(parsed))return parsed.filter((item):item is string=>typeof item==='string');
    if(parsed&&typeof parsed==='object'&&typeof(parsed as {delegateId?:unknown}).delegateId==='string')return[(parsed as {delegateId:string}).delegateId];
  } catch { /* Invalid legacy recipients stay hidden. */ }
  return [];
}

function MessageResource({ notes, toolCalls, activityId, invocationIds, delegates, actorId }: { notes: DirectNoteView[]; toolCalls: ToolCallRecord[]; activityId: string | undefined; invocationIds: string[]; delegates: Delegate[]; actorId: string }) {
  const invocationSet=new Set(invocationIds);
  const linked=notes.filter((note)=>note.context_id===activityId||(note.author_invocation_id!==null&&invocationSet.has(note.author_invocation_id)));
  const focal=linked.at(-1);
  const peerId=focal?(focal.sender_delegate_id===actorId?directNoteRecipients(focal)[0]:focal.sender_delegate_id):undefined;
  const conversation=peerId?notes.filter((note)=>{const recipients=directNoteRecipients(note);return(note.sender_delegate_id===actorId&&recipients.includes(peerId))||(note.sender_delegate_id===peerId&&recipients.includes(actorId));}):linked.length?linked:notes.slice(-12);
  const readCount=toolCalls.filter((call)=>call.name==='read_direct_notes').length;
  const country=(id:string)=>delegates.find((delegate)=>delegate.id===id)?.country??id;
  return conversation.length>0?(
    <section className="resource-section message-resource">
      <header><div><h4>{peerId?`${country(actorId)} ↔ ${country(peerId)}`:'Private note record'}</h4><span>{conversation.length} messages · {readCount} inbox checks</span></div></header>
      <div className="message-resource__thread">
        {conversation.map((note)=>{const outgoing=note.sender_delegate_id===actorId;const recipient=directNoteRecipients(note)[0];return <article key={note.id} className={`${outgoing?'is-outgoing':'is-incoming'}${linked.some((item)=>item.id===note.id)?' is-focal':''}`}><div className="message-resource__identity"><FlagAvatar country={country(note.sender_delegate_id)} size={24}/><strong>{country(note.sender_delegate_id)}</strong><span>to {recipient?country(recipient):'delegates'}</span><time>{formatClock(note.created_at)}</time></div><div className="message-resource__bubble">{note.subject?<strong>{note.subject}</strong>:null}<p>{note.text}</p></div><footer><span>{title(note.author_controller_type)}</span>{note.context_id?<span>Linked activity</span>:null}</footer></article>;})}
      </div>
    </section>
  ):<EmptyResource text="No private note is linked to this activity."/>;
}

function SourceResource({ toolCalls, focusToolCallId }: { toolCalls: ToolCallRecord[]; focusToolCallId: string | undefined }) {
  const sourceCalls = toolCalls.filter((call) => call.name === 'search_sources' || call.name === 'read_source');
  const ordered = [...sourceCalls].sort((a, b) => Number(b.id === focusToolCallId) - Number(a.id === focusToolCallId));
  return ordered.length > 0 ? (
    <>
      {ordered.map((call) => {
        const input = parseObject(call.argumentsJson);
        const result = parseValue(call.resultJson);
        const entries = sourceEntries(result);
        return (
          <section className="resource-section source-resource" key={call.id}>
            <header><h4>{toolCopy(call.name, call.id)}</h4><span>{formatClock(call.createdAt)}</span></header>
            <dl className="source-resource__query">
              {Object.entries(input).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)).map(([key, value]) => <div key={key}><dt>{title(key)}</dt><dd>{String(value)}</dd></div>)}
            </dl>
            {entries.length > 0 ? <div className="source-resource__results">{entries.map((entry, index) => <article key={`${call.id}-${index}`}><span>{String(index + 1).padStart(2, '0')}</span><div><strong>{entry.title}</strong>{entry.meta ? <small>{entry.meta}</small> : null}{entry.excerpt ? <p>{entry.excerpt}</p> : null}</div></article>)}</div> : <EmptyResource text="The call completed without a readable source record." />}
          </section>
        );
      })}
    </>
  ) : <EmptyResource text="No source query or source read is linked to this activity." />;
}

type SourceEntry = { title: string; meta?: string; excerpt?: string };

function sourceEntries(raw: unknown): SourceEntry[] {
  const value = unwrapData(raw);
  const candidates = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? ['sources', 'results', 'items', 'documents'].flatMap((key) => Array.isArray((value as Record<string, unknown>)[key]) ? (value as Record<string, unknown>)[key] as unknown[] : [])
      : [];
  if (candidates.length > 0) return candidates.slice(0, 12).map((item, index) => sourceEntry(item, index));
  if (value && typeof value === 'object') return [sourceEntry(value, 0)];
  if (typeof value === 'string' && value.trim()) return [{ title: 'Returned text', excerpt: value.slice(0, 1200) }];
  return [];
}

function sourceEntry(raw: unknown, index: number): SourceEntry {
  if (typeof raw === 'string') return { title: `Reference ${index + 1}`, excerpt: raw.slice(0, 700) };
  if (!raw || typeof raw !== 'object') return { title: `Reference ${index + 1}`, excerpt: String(raw ?? '') };
  const item = raw as Record<string, unknown>;
  const heading = ['title', 'name', 'document_title', 'source_id', 'id'].map((key) => item[key]).find((value) => typeof value === 'string');
  const meta = ['url', 'publisher', 'author', 'document_type'].map((key) => item[key]).find((value) => typeof value === 'string');
  const excerpt = ['snippet', 'summary', 'text', 'content'].map((key) => item[key]).find((value) => typeof value === 'string');
  return {
    title: typeof heading === 'string' ? heading : `Reference ${index + 1}`,
    ...(typeof meta === 'string' ? { meta } : {}),
    ...(typeof excerpt === 'string' ? { excerpt: excerpt.slice(0, 1200) } : {}),
  };
}

function unwrapData(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const object = raw as Record<string, unknown>;
  return object.data ?? object.result ?? raw;
}

function MemoryResource({ activityType, focusedToolName, before, after, toolCalls, events }: {
  activityType: string;
  focusedToolName: string | undefined;
  before: DelegateDebug | undefined;
  after: DelegateDebug | undefined;
  toolCalls: ToolCallRecord[];
  events: TraceEvent[];
}) {
  const research = focusedToolName?.includes('research') || activityType === 'research_assignment' || activityType === 'preparation_finalization';
  const memoryName = research ? 'Research brief' : 'Conference notes';
  const previous = research ? before?.research : before?.notebook;
  const current = research ? after?.research : after?.notebook;
  const diff = useMemo(() => diffLines(previous?.content ?? '', current?.content ?? ''), [previous?.content, current?.content]);
  const additions = diff.filter((line) => line.kind === 'add').length;
  const deletions = diff.filter((line) => line.kind === 'remove').length;
  const sourceCalls = toolCalls.filter((call) => call.name === 'search_sources' || call.name === 'read_source' || call.name === 'read_transcript' || call.name === 'read_research_bank' || call.name === 'read_conference_notes');

  return (
    <>
      <div className="resource-metrics">
        <div><strong>r{current?.revision ?? 0}</strong><span>Revision</span></div>
        <div className="is-added"><strong>+{additions}</strong><span>Added lines</span></div>
        <div className="is-removed"><strong>−{deletions}</strong><span>Removed lines</span></div>
      </div>
      {events.some((event) => event.type.includes('speech')) ? <PublicRecordStrip events={events.filter((event) => event.type.includes('speech'))} /> : null}
      <section className="resource-section">
        <header><h4>{memoryName}</h4><span>{current?.codePoints ?? 0} characters</span></header>
        {diff.length > 0 ? (
          <ol className="memory-diff" aria-label={`${memoryName} changes`}>
            {diff.map((line, index) => (
              <li key={`${line.kind}-${index}`} data-kind={line.kind}>
                <span className="memory-diff__mark">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}</span>
                <code>{line.text || ' '}</code>
              </li>
            ))}
          </ol>
        ) : <EmptyResource text="This activity did not change the selected document." />}
      </section>
      {sourceCalls.length > 0 ? (
        <section className="resource-section">
          <header><h4>Resources accessed</h4><span>{sourceCalls.length}</span></header>
          <ul className="resource-action-list">
            {sourceCalls.map((call) => <li key={call.id}><BookOpenTextIcon size={14} weight="duotone" /><span>{toolCopy(call.name, call.id)}</span><StatusIndicator tone={call.status === 'success' ? 'success' : 'warning'} label={title(call.status)} /></li>)}
          </ul>
        </section>
      ) : null}
    </>
  );
}

type DiffLine = { kind: 'same' | 'add' | 'remove'; text: string };

function diffLines(before: string, after: string): DiffLine[] {
  const left = before.split('\n');
  const right = after.split('\n');
  if (!before && !after) return [];
  if (left.length * right.length > 250_000) {
    return [...left.map((text) => ({ kind: 'remove' as const, text })), ...right.map((text) => ({ kind: 'add' as const, text }))];
  }
  const table = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) table[i]![j] = left[i] === right[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) { lines.push({ kind: 'same', text: left[i]! }); i += 1; j += 1; }
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) { lines.push({ kind: 'remove', text: left[i]! }); i += 1; }
    else { lines.push({ kind: 'add', text: right[j]! }); j += 1; }
  }
  while (i < left.length) { lines.push({ kind: 'remove', text: left[i]! }); i += 1; }
  while (j < right.length) { lines.push({ kind: 'add', text: right[j]! }); j += 1; }
  return lines;
}

type MotionContext = { windowStep: number; motionIds: string[]; orderedIds: string[]; voteEvents: TraceEvent[]; result: TraceEvent | undefined };

function motionWindowContext(events: TraceEvent[], selectedStep: number): MotionContext {
  const submitted = events.filter((event) => event.type === 'motion.submitted');
  const steps = [...new Set(submitted.map((event) => stepFromId(event.stepId)))].sort((a, b) => a - b);
  const windowStep = [...steps].reverse().find((step) => step <= selectedStep) ?? steps[0] ?? selectedStep;
  const nextWindow = steps.find((step) => step > windowStep) ?? Number.POSITIVE_INFINITY;
  const windowEvents = events.filter((event) => {
    const step = stepFromId(event.stepId);
    return step >= windowStep && step < nextWindow;
  });
  const motionIds = windowEvents.filter((event) => event.type === 'motion.submitted').flatMap((event) => typeof event.payload.motionId === 'string' ? [event.payload.motionId] : []);
  const order = windowEvents.find((event) => event.type === 'chair.motion_order');
  const orderedIds = Array.isArray(order?.payload.motionIds) ? order.payload.motionIds.filter((item): item is string => typeof item === 'string') : [];
  return {
    windowStep,
    motionIds,
    orderedIds,
    voteEvents: windowEvents.filter((event) => event.type === 'vote.cast'),
    result: windowEvents.find((event) => event.type === 'chair.ballot_result'),
  };
}

function FloorResource({ motions, context, state, delegates }: { motions: MotionView[]; context: MotionContext; state: ProceduralState | undefined; delegates: Delegate[] }) {
  const yes = context.voteEvents.filter((event) => /\byes\b/i.test(event.content)).length;
  const no = context.voteEvents.filter((event) => /\bno\b/i.test(event.content)).length;
  const abstain = context.voteEvents.length - yes - no;
  const ordered = context.orderedIds.length > 0 ? context.orderedIds : motions.map((motion) => motion.id);
  const sorted = [...motions].sort((a, b) => {
    const ai = ordered.indexOf(a.id);
    const bi = ordered.indexOf(b.id);
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
  });
  return (
    <>
      <div className="floor-status">
        <span><small>Window</small><strong>{motions.length} motions</strong></span>
        <span><small>Order</small><strong>{context.orderedIds.length > 0 ? 'Settled' : 'Open'}</strong></span>
        <span><small>Result</small><strong>{context.result?.content ?? 'Pending'}</strong></span>
      </div>
      <section className="resource-section">
        <header><h4>Motion docket</h4><span>Procedural order</span></header>
        {sorted.length > 0 ? <div className="motion-docket">{sorted.map((motion) => {
          const proposer = delegates.find((item) => item.id === motion.proposerDelegateId)?.country ?? motion.proposerDelegateId;
          const fields = motionFields(motion.payload);
          const status = motionStatus(motion);
          const orderIndex = ordered.indexOf(motion.id);
          const active = state?.selectedMotionId === motion.id || (context.result && orderIndex === 0);
          return (
            <article key={motion.id} className={active ? 'is-active' : ''}>
              <span className="motion-docket__order">{orderIndex >= 0 ? String(orderIndex + 1).padStart(2, '0') : '—'}</span>
              <div className="motion-docket__body">
                <strong>{motionTypeLabel(motion.motionType)}</strong>
                <span>{proposer}</span>
                <p>{fields.fields.map((field) => field.value).join(' · ') || fields.draftResolutionId || 'Committee document'}</p>
              </div>
              <StatusIndicator tone={status.tone} label={status.validityLabel} />
            </article>
          );
        })}</div> : <EmptyResource text="No motions were recorded for this window." />}
      </section>
      <section className="resource-section">
        <header><h4>Roll call</h4><span>{context.voteEvents.length} votes</span></header>
        <div className="vote-meter" aria-label={`${yes} yes, ${no} no, ${abstain} abstentions`}>
          <span className="vote-meter__yes" style={{ flex: Math.max(yes, 0.001) }} />
          <span className="vote-meter__no" style={{ flex: Math.max(no, 0.001) }} />
          <span className="vote-meter__abstain" style={{ flex: Math.max(abstain, 0.001) }} />
        </div>
        <div className="vote-totals"><span><i className="is-yes" />Yes <strong>{yes}</strong></span><span><i className="is-no" />No <strong>{no}</strong></span><span><i className="is-abstain" />Abstain <strong>{abstain}</strong></span></div>
        {context.voteEvents.length > 0 ? <ul className="resource-action-list">{context.voteEvents.map((event) => <li key={event.id}><FlagAvatar country={delegates.find((item) => item.id === event.actorId)?.country ?? '—'} size={18} /><span>{event.content}</span><time>{formatClock(event.createdAt)}</time></li>)}</ul> : null}
      </section>
    </>
  );
}

function TranscriptResource({ events, actorId, delegates }: { events: TraceEvent[]; actorId: string; delegates: Delegate[] }) {
  const record = events.filter((event) => /speech|speaker|floor|caucus|cotw/i.test(event.type));
  return record.length > 0 ? <section className="resource-section"><header><h4>Floor record</h4><span>{record.length} entries</span></header><div className="transcript-resource">{record.map((event) => {
    const country = event.actorId ? delegates.find((item) => item.id === event.actorId)?.country : undefined;
    return <article key={event.id} className={event.actorId === actorId ? 'is-focal' : ''}><span className="transcript-resource__rail" /><span className="transcript-resource__icon">{event.type.includes('speech') ? <MicrophoneStageIcon size={14} weight="duotone" /> : event.type.includes('floor') ? <HandIcon size={14} weight="duotone" /> : <GavelIcon size={14} weight="duotone" />}</span><div><span>{country ?? 'Chair'} · {formatClock(event.createdAt)}</span><p>{event.content}</p></div></article>;
  })}</div></section> : <EmptyResource text="No public floor record is linked to this activity." />;
}

function PointResource({ events, delegates }: { events: TraceEvent[]; delegates: Delegate[] }) {
  const points = events.filter((event) => /point/i.test(event.type));
  return points.length > 0 ? <section className="resource-section"><header><h4>Point exchange</h4><span>{points.length} records</span></header><div className="point-exchange">{points.map((event, index) => <article key={event.id}><span>{String(index + 1).padStart(2, '0')}</span><div><strong>{event.actorId ? delegates.find((item) => item.id === event.actorId)?.country ?? 'Delegate' : 'Chair'}</strong><p>{event.content}</p></div></article>)}</div></section> : <EmptyResource text="No point exchange was committed near this activity." />;
}

function RoomResource({ rooms, documents, step }: { rooms: SubstreamSummary[]; documents: CommitteeDocumentView[]; step: number }) {
  const visible = rooms.filter((room) => room.createdStepSeq <= step || step === 0);
  return visible.length > 0 ? <section className="resource-section"><header><h4>Deliberation rooms</h4><span>{visible.length} rooms</span></header><div className="room-resource">{visible.map((room) => <article key={room.id}><ArrowsLeftRightIcon size={16} weight="duotone" /><div><strong>{room.title}</strong><span>{room.purpose}</span></div><div><strong>{room.memberCount}/{room.maxMembers}</strong><span>{room.status}</span></div>{room.primaryDocumentId ? <small>{documents.find((document) => document.id === room.primaryDocumentId)?.documentType.replaceAll('_', ' ') ?? 'Linked document'}</small> : null}</article>)}</div></section> : <EmptyResource text="No deliberation room was active at this point." />;
}

function DocumentResource({ documents, toolCalls, delegates, events, step }: { documents: CommitteeDocumentView[]; toolCalls: ToolCallRecord[]; delegates: Delegate[]; events: TraceEvent[]; step: number }) {
  const refs = new Set<string>();
  for (const call of toolCalls) {
    const input = parseObject(call.argumentsJson);
    for (const key of ['document_id', 'draft_resolution_id']) if (typeof input[key] === 'string') refs.add(input[key] as string);
  }
  const visible = documents.filter((document) => refs.has(document.id) || document.createdStepSeq <= step || step === 0).sort((a, b) => Number(refs.has(b.id)) - Number(refs.has(a.id)));
  return (
    <>
      {events.some((event) => /document|question|presentation/i.test(event.type)) ? <PublicRecordStrip events={events.filter((event) => /document|question|presentation/i.test(event.type))} /> : null}
      <section className="resource-section"><header><h4>Document docket</h4><span>{visible.length} documents</span></header>{visible.length > 0 ? <div className="document-resource">{visible.map((document) => <article key={document.id} className={refs.has(document.id) ? 'is-focal' : ''}><FileTextIcon size={17} weight="duotone" /><div><strong>{document.documentType.replaceAll('_', ' ')}</strong><span>{delegates.find((item) => item.id === document.ownerDelegateId)?.country ?? 'Committee'} · revision {document.currentRevision}</span></div><StatusIndicator tone={document.status === 'approved' ? 'success' : document.status === 'rejected' ? 'danger' : 'neutral'} label={title(document.status)} /></article>)}</div> : <EmptyResource text="No committee document is linked to this activity." />}</section>
    </>
  );
}

function StateResource({ state, events, delegates }: { state: ProceduralState | undefined; events: TraceEvent[]; delegates: Delegate[] }) {
  const session = state?.activeSession;
  const speaker = session?.currentSpeakerId ? delegates.find((item) => item.id === session.currentSpeakerId)?.country : undefined;
  return (
    <>
      <div className="state-resource">
        <div><small>Prepared</small><strong>{state?.prepared?.length ?? 0}/{delegates.length}</strong></div>
        <div><small>Sessions</small><strong>{state?.sessionCount ?? 0}</strong></div>
        <div><small>Active floor</small><strong>{session ? title(session.kind) : 'Committee'}</strong></div>
        <div><small>Speaker</small><strong>{speaker ?? 'None'}</strong></div>
      </div>
      {session ? <section className="resource-section"><header><h4>Session state</h4><span>{title(session.stage)}</span></header><dl className="state-ledger"><div><dt>Topic</dt><dd>{session.topic}</dd></div><div><dt>Status</dt><dd>{title(session.status)}</dd></div><div><dt>Time remaining</dt><dd>{Math.max(0, Math.round(session.remainingSeconds))} s</dd></div><div><dt>Return phase</dt><dd>{title(session.returnPhase)}</dd></div></dl></section> : null}
      {events.length > 0 ? <PublicRecordStrip events={events} /> : null}
    </>
  );
}

function PublicRecordStrip({ events }: { events: TraceEvent[] }) {
  return <section className="resource-section"><header><h4>Relevant public record</h4><span>{events.length}</span></header><ul className="public-record-strip">{events.map((event) => <li key={event.id}><time>{formatClock(event.createdAt)}</time><span>{event.content}</span></li>)}</ul></section>;
}

function EmptyResource({ text }: { text: string }) {
  return <div className="activity-resource-empty"><FileTextIcon size={20} weight="duotone" /><p>{text}</p></div>;
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function eventsNearStep(events: TraceEvent[], step: number, stepId: string | undefined): TraceEvent[] {
  return events.filter((event) => {
    if (stepId && event.stepId === stepId) return true;
    const eventStep = stepFromId(event.stepId);
    return eventStep >= Math.max(1, step - 1) && eventStep <= step + 1;
  });
}
