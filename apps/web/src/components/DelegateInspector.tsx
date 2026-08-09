import { useMemo, useState, type ReactNode } from 'react';
import { ArticleIcon } from '@phosphor-icons/react/dist/csr/Article';
import { BrainIcon } from '@phosphor-icons/react/dist/csr/Brain';
import { ChartBarIcon } from '@phosphor-icons/react/dist/csr/ChartBar';
import { ClockIcon } from '@phosphor-icons/react/dist/csr/Clock';
import { FileTextIcon } from '@phosphor-icons/react/dist/csr/FileText';
import { GaugeIcon } from '@phosphor-icons/react/dist/csr/Gauge';
import { MegaphoneIcon } from '@phosphor-icons/react/dist/csr/Megaphone';
import { ChatCircleDotsIcon } from '@phosphor-icons/react/dist/csr/ChatCircleDots';
import { PaperPlaneTiltIcon } from '@phosphor-icons/react/dist/csr/PaperPlaneTilt';
import { NotePencilIcon } from '@phosphor-icons/react/dist/csr/NotePencil';
import { PulseIcon } from '@phosphor-icons/react/dist/csr/Pulse';
import { ToolboxIcon } from '@phosphor-icons/react/dist/csr/Toolbox';
import { XIcon } from '@phosphor-icons/react/dist/csr/X';
import type { ContextReading, Delegate, DelegateDebug, Invocation, ProceduralState, Run, ToolCallRecord, TraceEvent } from '../types.js';
import { formatClock } from '../lib.js';
import { activityCopy, contextPct, delegateStatus, pctLabel, prettyJson, statusTone, title, toolCopy } from '../present.js';
import { StatusIndicator, UtilizationBar } from './primitives.js';
import { FlagAvatar } from './workspace/ProceedingsStream.js';
import { useDirectNotes, useSendDirectNote, type DirectNoteView } from '../api/participation-queries.js';
import '../styles/workspace.css';

export type DelegateInspectorProps = {
  delegate: Delegate;
  delegates: Delegate[];
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  invocations: Invocation[];
  toolCalls: ToolCallRecord[];
  context: ContextReading[];
  delegateDebug?: DelegateDebug | undefined;
  /** Public floor events, chronological. */
  events: TraceEvent[];
  onSelectActivity: (activityId: string) => void;
  onClose: () => void;
  overlay?: boolean;
};

type InspectorTab = 'overview' | 'activity' | 'notes' | 'messaging';

type DelegateHistoryItem = {
  id: string;
  kind: 'invocation' | 'tool' | 'public';
  createdAt: string;
  label: string;
  status: string;
  detail?: unknown;
  activityId?: string;
};

const PANEL_TABS: Array<{ id: InspectorTab; label: string; icon: ReactNode }> = [
  { id: 'overview', label: 'Overview', icon: <ChartBarIcon size={15} weight="bold" /> },
  { id: 'activity', label: 'Activity', icon: <PulseIcon size={15} weight="bold" /> },
  { id: 'notes', label: 'Notes', icon: <NotePencilIcon size={15} weight="bold" /> },
  { id: 'messaging', label: 'Messaging', icon: <ChatCircleDotsIcon size={15} weight="bold" /> },
];

function noteRecipientIds(note: DirectNoteView): string[] {
  try {
    const parsed = JSON.parse(note.recipient_json) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
    if (parsed && typeof parsed === 'object' && typeof (parsed as { delegateId?: unknown }).delegateId === 'string') return [(parsed as { delegateId: string }).delegateId];
  } catch { /* An invalid legacy recipient has no visible conversation. */ }
  return [];
}

function historyIcon(kind: DelegateHistoryItem['kind']): ReactNode {
  if (kind === 'tool') return <ToolboxIcon size={14} weight="bold" />;
  if (kind === 'public') return <MegaphoneIcon size={14} weight="bold" />;
  return <PulseIcon size={14} weight="bold" />;
}

function memoryPct(value: number, limit: number | undefined): number {
  if (!limit || limit <= 0) return 0;
  return Math.max(0, Math.min(100, (value / limit) * 100));
}

function excerpt(value: string | undefined, lines = 8): string | undefined {
  const content = value?.trim();
  if (!content) return undefined;
  return content.split('\n').slice(0, lines).join('\n');
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value || '{}') as unknown;
  } catch {
    return value;
  }
}

/** Operator panel for one conference delegate. */
export function DelegateInspector({ delegate, delegates, run, state, invocations, toolCalls, context, delegateDebug, events, onSelectActivity, onClose, overlay = false }: DelegateInspectorProps) {
  const [tab, setTab] = useState<InspectorTab>('overview');
  const [expandedItemId, setExpandedItemId] = useState<string | undefined>();
  const notesQuery = useDirectNotes(run?.id, delegate.id);
  const sendNote = useSendDirectNote(run?.id);
  const contacts = useMemo(() => delegates.filter((item) => item.id !== delegate.id), [delegates, delegate.id]);
  const [selectedPeerId, setSelectedPeerId] = useState<string | undefined>();
  const [messageDraft, setMessageDraft] = useState('');
  const notes = useMemo(() => notesQuery.data ?? [], [notesQuery.data]);
  const recentPeerId = useMemo(() => {
    const last = [...notes].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    if (!last) return undefined;
    return last.sender_delegate_id === delegate.id ? noteRecipientIds(last)[0] : last.sender_delegate_id;
  }, [notes, delegate.id]);
  const activePeerId = selectedPeerId ?? recentPeerId ?? contacts[0]?.id;
  const activePeer = contacts.find((item) => item.id === activePeerId);
  const conversation = useMemo(() => notes.filter((note) => {
    if (!activePeerId) return false;
    const recipients = noteRecipientIds(note);
    return (note.sender_delegate_id === delegate.id && recipients.includes(activePeerId)) || (note.sender_delegate_id === activePeerId && recipients.includes(delegate.id));
  }).sort((a, b) => a.created_at.localeCompare(b.created_at)), [notes, delegate.id, activePeerId]);
  const status = delegateStatus(delegate, run, state, invocations);
  const terminal = run?.status === 'completed' || run?.status === 'failed';

  const mine = useMemo(
    () => invocations.filter((item) => item.delegate_id === delegate.id).sort((a, b) => a.created_at.localeCompare(b.created_at)),
    [invocations, delegate.id],
  );
  const latest = mine.at(-1);
  const ownEvents = useMemo(
    () => events.filter((item) => item.actorId === delegate.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [events, delegate.id],
  );
  const ownToolCalls = useMemo(() => {
    const ids = new Set(mine.map((item) => item.id));
    return toolCalls.filter((item) => ids.has(item.invocationId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [toolCalls, mine]);
  const readings = useMemo(
    () => context.filter((item) => item.delegateId === delegate.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [context, delegate.id],
  );
  const latestReading = readings.at(-1);

  const history = useMemo<DelegateHistoryItem[]>(() => [
    ...mine.map((item) => ({
      id: `invocation:${item.id}`,
      kind: 'invocation' as const,
      createdAt: item.created_at,
      label: activityCopy(item.reason, item.id),
      status: item.status,
      activityId: item.activity_id ?? item.id,
      detail: { stage: item.stage, status: item.status, reason: item.reason },
    })),
    ...ownToolCalls.map((call) => ({
      id: `tool:${call.id}`,
      kind: 'tool' as const,
      createdAt: call.createdAt,
      label: toolCopy(call.name, call.id),
      status: call.status,
      detail: { arguments: parseJson(call.argumentsJson), result: parseJson(call.resultJson), status: call.status },
    })),
    ...ownEvents.map((event) => ({
      id: `public:${event.id}`,
      kind: 'public' as const,
      createdAt: event.createdAt,
      label: event.content,
      status: 'recorded',
      detail: { content: event.content, ...event.payload },
    })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [mine, ownEvents, ownToolCalls]);

  const contextUse = latestReading ? contextPct(latestReading.estimatedTokens) : 0;
  const researchUse = memoryPct(delegateDebug?.research.codePoints ?? 0, run?.config.limits.bankCodePoints);
  const notesUse = memoryPct(delegateDebug?.notebook.codePoints ?? 0, run?.config.limits.notebookCodePoints);

  return (
    <section className="inspector delegate-panel" aria-label={`${delegate.country} delegate panel`}>
      {!overlay ? (
        <header className="inspector__header delegate-panel__topbar">
          <span className="inspector__eyebrow">Delegate record</span>
          <button type="button" className="btn btn--icon" aria-label="Close delegate panel" onClick={onClose}><XIcon size={16} weight="bold" /></button>
        </header>
      ) : null}

      <header className="delegate-panel__identity">
        <span className="delegate-panel__flag"><FlagAvatar country={delegate.country} size={38} /></span>
        <div className="delegate-panel__identity-copy">
          <span>Seat {String(delegate.rosterPosition).padStart(2, '0')}</span>
          <h3>{delegate.country}</h3>
        </div>
        <div className="delegate-panel__status">
          <StatusIndicator tone={statusTone(status)} label={title(status)} />
          {terminal ? <small>Archived</small> : null}
        </div>
      </header>

      <div className="delegate-panel__metrics" aria-label={`${delegate.country} metrics`}>
        <div><MegaphoneIcon size={15} weight="bold" /><strong>{delegate.speakingCount}</strong><span>Speeches</span></div>
        <div><PulseIcon size={15} weight="bold" /><strong>{history.length}</strong><span>Records</span></div>
        <div><ToolboxIcon size={15} weight="bold" /><strong>{ownToolCalls.length}</strong><span>Tools</span></div>
        <div><GaugeIcon size={15} weight="bold" /><strong>{pctLabel(contextUse)}</strong><span>Context</span></div>
      </div>

      <nav className="delegate-panel__tabs" aria-label="Delegate information sections">
        {PANEL_TABS.map((item) => (
          <button key={item.id} type="button" className={tab === item.id ? 'is-active' : ''} aria-pressed={tab === item.id} onClick={() => setTab(item.id)}>
            {item.icon}<span>{item.label}</span>
          </button>
        ))}
      </nav>

      <div className="delegate-panel__body">
        {tab === 'overview' ? (
          <>
            <section className="delegate-panel__operation">
              <header><span className={`delegate-panel__pulse${latest?.status === 'running' ? ' is-live' : ''}`}><PulseIcon size={16} weight="bold" /></span><div><small>Current state</small><strong>{terminal ? 'Historical record' : latest ? activityCopy(latest.reason, latest.id) : 'Awaiting committee action'}</strong></div></header>
              {latest ? (
                <button type="button" onClick={() => onSelectActivity(latest.activity_id ?? latest.id)}>
                  <span>{title(latest.stage)}</span>
                  <time><ClockIcon size={12} />{formatClock(latest.created_at)}</time>
                </button>
              ) : null}
            </section>

            <section className="delegate-panel__block">
              <header><span>Context</span><strong>{latestReading ? latestReading.estimatedTokens.toLocaleString() : '0'} tokens</strong></header>
              <UtilizationBar pct={contextUse} level={latestReading?.level ?? 'normal'} ceilingLabel={latestReading ? `${pctLabel(contextUse)} · ${title(latestReading.level)}` : 'No context reading'} />
            </section>

            <section className="delegate-panel__block">
              <header><span>Public record</span><strong>{ownEvents.length}</strong></header>
              <div className="delegate-panel__signal-line" aria-label={`${ownEvents.length} public actions and ${mine.length} agent turns`}>
                <span className="is-public"><MegaphoneIcon size={13} weight="bold" />{ownEvents.length}</span>
                <span className="is-agent"><PulseIcon size={13} weight="bold" />{mine.length}</span>
                <span className="is-tool"><ToolboxIcon size={13} weight="bold" />{ownToolCalls.length}</span>
              </div>
              <div className="delegate-panel__recent">
                {history.slice(0, 5).map((item) => (
                  <button key={item.id} type="button" onClick={() => {
                    if (item.activityId) {
                      onSelectActivity(item.activityId);
                      return;
                    }
                    setTab('activity');
                    setExpandedItemId(item.id);
                  }}>
                    <span>{historyIcon(item.kind)}</span><strong>{item.label}</strong><time>{formatClock(item.createdAt)}</time>
                  </button>
                ))}
                {history.length === 0 ? <p>No activity recorded.</p> : null}
              </div>
            </section>
          </>
        ) : null}

        {tab === 'activity' ? (
          <section className="delegate-panel__history" aria-label="Delegate activity history">
            <header><span>Newest first</span><strong>{history.length} records</strong></header>
            <div className="delegate-panel__timeline">
              {history.map((item) => {
                const expanded = expandedItemId === item.id;
                return (
                  <article key={item.id} className={`delegate-panel__timeline-item${expanded ? ' is-expanded' : ''}`}>
                    <button
                      type="button"
                      aria-expanded={item.activityId ? undefined : expanded}
                      onClick={() => item.activityId ? onSelectActivity(item.activityId) : setExpandedItemId((current) => current === item.id ? undefined : item.id)}
                    >
                      <time>{formatClock(item.createdAt)}</time>
                      <span className={`delegate-panel__timeline-icon is-${item.kind}`}>{historyIcon(item.kind)}</span>
                      <span className="delegate-panel__timeline-copy"><strong>{item.label}</strong><small>{item.kind === 'public' ? 'Public floor' : item.kind === 'tool' ? 'Agent action' : title(item.status)}</small></span>
                      <StatusIndicator tone={statusTone(item.status)} label={item.activityId ? 'Open' : title(item.status)} />
                    </button>
                    {expanded ? <pre>{prettyJson(item.detail ?? { status: item.status })}</pre> : null}
                  </article>
                );
              })}
              {history.length === 0 ? <p className="delegate-panel__empty">No delegate history exists.</p> : null}
            </div>
          </section>
        ) : null}

        {tab === 'notes' ? (
          <section className="delegate-panel__documents">
            <article>
              <header><span className="delegate-panel__document-icon"><ArticleIcon size={16} weight="bold" /></span><div><strong>Research bank</strong><small>Revision {delegateDebug?.research.revision ?? 0}</small></div><b>{pctLabel(researchUse)}</b></header>
              <UtilizationBar pct={researchUse} level={researchUse >= 90 ? 'warning' : 'normal'} ceilingLabel={`${(delegateDebug?.research.codePoints ?? 0).toLocaleString()} / ${(run?.config.limits.bankCodePoints ?? 0).toLocaleString()} characters`} />
              {excerpt(delegateDebug?.research.content) ? <pre>{excerpt(delegateDebug?.research.content)}</pre> : <p>No research recorded.</p>}
            </article>
            <article>
              <header><span className="delegate-panel__document-icon"><FileTextIcon size={16} weight="bold" /></span><div><strong>Conference notes</strong><small>Revision {delegateDebug?.notebook.revision ?? 0}</small></div><b>{pctLabel(notesUse)}</b></header>
              <UtilizationBar pct={notesUse} level={notesUse >= 90 ? 'warning' : 'normal'} ceilingLabel={`${(delegateDebug?.notebook.codePoints ?? 0).toLocaleString()} / ${(run?.config.limits.notebookCodePoints ?? 0).toLocaleString()} characters`} />
              {excerpt(delegateDebug?.notebook.content) ? <pre>{excerpt(delegateDebug?.notebook.content)}</pre> : <p>No conference notes recorded.</p>}
            </article>
            <div className="delegate-panel__document-footnote"><BrainIcon size={14} weight="bold" /><span>Live memory from the selected delegate.</span></div>
          </section>
        ) : null}

        {tab === 'messaging' ? (
          <section className="delegate-messaging" aria-label={`${delegate.country} private messages`}>
            <aside className="delegate-messaging__contacts" aria-label="Delegate conversations">
              <header><span>Conversations</span><strong>{contacts.length}</strong></header>
              <div>
                {contacts.map((contact) => {
                  const contactNotes=notes.filter((note)=>{const recipients=noteRecipientIds(note);return(note.sender_delegate_id===delegate.id&&recipients.includes(contact.id))||(note.sender_delegate_id===contact.id&&recipients.includes(delegate.id));});
                  const last=contactNotes.sort((a,b)=>b.created_at.localeCompare(a.created_at))[0];
                  return <button key={contact.id} type="button" className={activePeerId===contact.id?'is-active':''} onClick={()=>setSelectedPeerId(contact.id)}><FlagAvatar country={contact.country} size={28}/><span><strong>{contact.country}</strong><small>{last?.text??'No notes yet'}</small></span>{last?<time>{formatClock(last.created_at)}</time>:null}</button>;
                })}
              </div>
            </aside>
            <div className="delegate-messaging__thread">
              <header>{activePeer?<><FlagAvatar country={activePeer.country} size={30}/><div><strong>{activePeer.country}</strong><small>Private diplomatic channel</small></div></>:<span>Select a delegate</span>}</header>
              <div className="delegate-messaging__messages" aria-live="polite">
                {conversation.map((note) => {
                  const outgoing=note.sender_delegate_id===delegate.id;
                  return <article key={note.id} className={outgoing?'is-outgoing':'is-incoming'}><div>{note.subject?<strong>{note.subject}</strong>:null}<p>{note.text}</p></div><footer><span>{outgoing?'Sent':'Received'} · {title(note.author_controller_type)}</span><time>{formatClock(note.created_at)}</time></footer></article>;
                })}
                {notesQuery.isLoading?<p className="delegate-messaging__empty">Loading private notes…</p>:conversation.length===0?<p className="delegate-messaging__empty">No notes in this channel.</p>:null}
              </div>
              <form className="delegate-messaging__composer" onSubmit={(event)=>{event.preventDefault();const text=messageDraft.trim();if(!activePeerId||!text)return;sendNote.mutate({senderDelegateId:delegate.id,recipientDelegateId:activePeerId,text},{onSuccess:()=>setMessageDraft('')});}}>
                <textarea value={messageDraft} maxLength={4000} rows={2} placeholder={activePeer?`Private note to ${activePeer.country}`:'Select a delegate'} disabled={!activePeer} onChange={(event)=>setMessageDraft(event.target.value)}/>
                <button type="submit" className="btn btn--icon btn--primary" aria-label="Send private note" title="Send private note" disabled={!activePeer||!messageDraft.trim()||sendNote.isPending}><PaperPlaneTiltIcon size={17} weight="fill"/></button>
                {sendNote.isError?<span role="alert">{sendNote.error instanceof Error?sendNote.error.message:'The note could not send.'}</span>:null}
              </form>
            </div>
          </section>
        ) : null}
      </div>
    </section>
  );
}
