import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowLeft, Send, TerminalSquare } from 'lucide-react';
import type {
  Delegate,
  SubstreamActionBody,
  SubstreamActionResponse,
  SubstreamDetail,
  SubstreamMessage,
  SubstreamOpportunity,
  SubstreamSubmissionBody,
  SubstreamSubmissionResponse,
  SubstreamSummary,
} from '../types.js';
import { formatClock, request, title } from '../lib.js';
import { useSubstreamMessagesNewer, useSubstreamMessagesOlder, useSubstreamMessagesTail } from '../api/substream-queries.js';
import { InlineNotice, SectionHeader, StatusIndicator, Tip } from './primitives.js';
import { Select, Textarea } from './ui/input.js';
import { Button } from './ui/button.js';
import { CountryFlag } from './ui/country-flag.js';
import type { DelegateGrantOption } from '../api/participation-queries.js';
import { SubstreamMembers } from './SubstreamMembers.js';
import { DocumentWorkspace } from './DocumentWorkspace.js';
import { RoomTurnBudget } from './RoomTurnBudget.js';
import { RoomAccessBadge } from './workspace/SubstreamLobbySurface.js';
import '../styles/substreams.css';

export type SubstreamRoomProps = {
  runId: string;
  room: SubstreamSummary;
  detail: SubstreamDetail | undefined;
  detailLoading: boolean;
  delegates: Delegate[];
  /** Server-authorized represented-delegate options (ui-revamp §15.3);
   * the adapter supplies observe-only options until the remediation binds
   * real grants. */
  grantOptions: DelegateGrantOption[];
  representedDelegateId: string | undefined;
  onRepresentedDelegateChange: (delegateId: string | undefined) => void;
  onBack: () => void;
  onChanged: () => void;
};

/** §perf: thread virtualization constants — same useVirtualizer pattern as
 * the proceedings stream. Short threads mount fully (cheap DOM, e2e
 * assertions intact); long threads mount viewport + overscan only. */
const THREAD_FULL_MOUNT = 50;
const THREAD_ESTIMATE_HEIGHT = 72;
const THREAD_OVERSCAN = 8;

/** One thread message — memoized (element refs are stable across merges). */
const SubstreamMessageRow = memo(function SubstreamMessageRow({ message, names }: { message: SubstreamMessage; names: Map<string, string> }) {
  const country = names.get(message.senderDelegateId) ?? message.senderDelegateId;
  return (
    <div className="substream-message">
      <span className="substream-message__avatar"><CountryFlag country={country} size={18} /></span>
      <div className="substream-message__body">
        <div className="substream-message__head">
          <span className="substream-message__sender">{country}</span>
          <span className="substream-message__time">{formatClock(message.createdAt)} · #{message.roomSeq}</span>
        </div>
        <p className="substream-message__text">{message.text}</p>
        {message.addressedDelegateIds.length > 0 ? (
          <span className="substream-message__addressed">
            <strong>To:</strong> {message.addressedDelegateIds.map((id) => names.get(id) ?? id).join(', ')}{message.responseRequested ? ' · response requested' : ''}
          </span>
        ) : null}
      </div>
    </div>
  );
});

export function SubstreamRoom({ runId, room, detail, detailLoading, delegates, grantOptions, representedDelegateId, onRepresentedDelegateChange, onBack, onChanged }: SubstreamRoomProps) {
  const status = detail?.room.status ?? room.status;
  const session = detail?.session ?? undefined;
  const cycle = session?.cycle;
  const statusTone: 'active' | 'warning' | 'neutral' =
    status === 'active' ? 'active' : status === 'forming' ? 'warning' : 'neutral';

  // §corrective S10 (§12.6): the thread loads ONE latest page on open, an
  // explicit "load earlier" click prepends ONE older page at a time, and
  // the live poll asks only for messages after the newest SEEN roomSeq —
  // the UI never automatically chases history.
  const [thread, setThread] = useState<SubstreamMessage[]>([]);
  const [olderCursor, setOlderCursor] = useState<number | null>(null);
  const [olderRequested, setOlderRequested] = useState<number | null>(null);
  const [pollCursor, setPollCursor] = useState(0);
  const [tailReady, setTailReady] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [submitPending, setSubmitPending] = useState<string | undefined>();
  const [submitError, setSubmitError] = useState<Record<string, string>>({});
  const [submitDone, setSubmitDone] = useState<Record<string, string>>({});
  const [actionPending, setActionPending] = useState(false);
  const [actionError, setActionError] = useState<string | undefined>();
  const [actionDone, setActionDone] = useState<string | undefined>();
  // Form-based turn composer (ui-revamp §15.4): domain fields by default;
  // raw JSON behind an explicitly labeled developer control.
  const [formMessage, setFormMessage] = useState('');
  const [formAddressed, setFormAddressed] = useState<string[]>([]);
  const [formResponseRequested, setFormResponseRequested] = useState(false);
  const [formTerminalAction, setFormTerminalAction] = useState<'post_room_message' | 'yield_room_turn' | 'leave_room'>('post_room_message');
  const [showRaw, setShowRaw] = useState(false);

  useEffect(() => {
    setThread([]);
    setOlderCursor(null);
    setOlderRequested(null);
    setPollCursor(0);
    setTailReady(false);
    setDrafts({});
    setSubmitError({});
    setSubmitDone({});
    setActionError(undefined);
    setActionDone(undefined);
    setActionPending(false);
    setFormMessage('');
    setFormAddressed([]);
    setFormResponseRequested(false);
    setFormTerminalAction('post_room_message');
    setShowRaw(false);
  }, [room.id]);

  const tail = useSubstreamMessagesTail(runId, room.id, representedDelegateId);
  const older = useSubstreamMessagesOlder(runId, room.id, representedDelegateId, olderRequested, olderRequested !== null);
  const newer = useSubstreamMessagesNewer(runId, room.id, representedDelegateId, pollCursor, status === 'active' && tailReady ? 4000 : false);

  const mergeThread = useCallback((incoming: SubstreamMessage[] | undefined) => {
    if (!incoming || incoming.length === 0) return;
    setThread((current) => {
      const merged = current.slice();
      for (const message of incoming) {
        if (!merged.some((existing) => existing.roomSeq === message.roomSeq)) merged.push(message);
      }
      merged.sort((a, b) => a.roomSeq - b.roomSeq);
      return merged;
    });
  }, []);
  // Initial open: seed the latest tail once; the poll starts AT the tail.
  useEffect(() => {
    if (!tail.data) return;
    mergeThread(tail.data.messages);
    setPollCursor(tail.data.latestRoomSeq);
    setOlderCursor(tail.data.hasOlder ? tail.data.nextBefore : null);
    setTailReady(true);
  }, [tail.data, mergeThread]);
  // Load earlier: one explicit older page prepended per click.
  useEffect(() => {
    if (!older.data) return;
    mergeThread(older.data.messages);
    setOlderCursor(older.data.hasOlder ? older.data.nextBefore : null);
  }, [older.data, mergeThread]);
  const loadEarlier = () => {
    if (olderCursor === null || olderRequested === olderCursor) return;
    setOlderRequested(olderCursor);
  };
  // Live poll: only rows newer than the newest SEEN — never history.
  useEffect(() => {
    if (!newer.data || newer.data.messages.length === 0) return;
    mergeThread(newer.data.messages);
    setPollCursor((current) => (newer.data.nextAfter > current ? newer.data.nextAfter : current));
  }, [newer.data, mergeThread]);

  const countryOf = (delegateId: string): string =>
    delegates.find((delegate) => delegate.id === delegateId)?.country ?? delegateId;

  // §perf: stable id→country map for memoized rows (avoids an O(n) roster
  // scan per message on every render) + the thread virtualizer over the
  // list's own scroll container (.substream-thread has its own overflow).
  const namesById = useMemo(() => new Map(delegates.map((delegate) => [delegate.id, delegate.country] as const)), [delegates]);
  const threadParentRef = useRef<HTMLDivElement>(null);
  const threadVirtualizer = useVirtualizer({
    count: thread.length,
    getScrollElement: () => threadParentRef.current,
    estimateSize: () => THREAD_ESTIMATE_HEIGHT,
    overscan: THREAD_OVERSCAN,
    getItemKey: (index) => thread[index]?.roomSeq ?? index,
  });

  const openTurns = useMemo(
    () => (detail?.myOpportunities ?? []).filter((item) => item.actionKind === 'substream_room_turn' && item.status === 'open'),
    [detail],
  );
  const members = detail?.members ?? [];

  const submitTurn = async (opportunity: SubstreamOpportunity) => {
    setSubmitPending(opportunity.id);
    setSubmitError((current) => ({ ...current, [opportunity.id]: '' }));
    try {
      if (room.parentSessionId === null) {
        setSubmitError((current) => ({ ...current, [opportunity.id]: 'The room has no parent session; submissions are not possible.' }));
        return;
      }
      let submission: Record<string, unknown>;
      if (showRaw) {
        const raw = drafts[opportunity.id] ?? '';
        try {
          submission = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          setSubmitError((current) => ({ ...current, [opportunity.id]: 'Submission is not valid JSON.' }));
          return;
        }
        if (typeof submission !== 'object' || submission === null || Array.isArray(submission)) {
          setSubmitError((current) => ({ ...current, [opportunity.id]: 'Submission must be a JSON object.' }));
          return;
        }
      } else {
        if (formTerminalAction === 'post_room_message' && formMessage.trim() === '') {
          setSubmitError((current) => ({ ...current, [opportunity.id]: 'Enter a message for the room.' }));
          return;
        }
        submission = {
          opportunity_id: opportunity.id,
          room_id: room.id,
          room_actions: [],
          terminal_action: formTerminalAction,
          ...(formTerminalAction === 'post_room_message'
            ? {
                message: {
                  text: formMessage.trim(),
                  ...(formAddressed.length > 0 ? { addressed_delegate_ids: formAddressed } : {}),
                  response_requested: formResponseRequested,
                },
              }
            : {}),
        };
      }
      const body: SubstreamSubmissionBody = {
        expected_parent_session_id: room.parentSessionId,
        expected_cycle: opportunity.cycle ?? cycle ?? 0,
        expected_room_seq: detail?.room.latestRoomSeq ?? room.latestRoomSeq,
        submission,
      };
      const result = await request<SubstreamSubmissionResponse>(`/api/v2/runs/${runId}/substreams/${room.id}/submissions`, {
        method: 'POST',
        headers: { 'Idempotency-Key': `sub-${opportunity.id}`, 'X-MUN-Delegate': opportunity.delegateId },
        body: JSON.stringify(body),
      });
      setSubmitDone((current) => ({ ...current, [opportunity.id]: `Submitted as ${result.status}.` }));
      onChanged();
    } catch (error) {
      setSubmitError((current) => ({ ...current, [opportunity.id]: error instanceof Error ? error.message : 'The submission failed.' }));
    } finally {
      setSubmitPending(undefined);
    }
  };

  const applyAction = async (partial: Omit<SubstreamActionBody, 'expected_parent_session_id'>, key: string) => {
    if (!representedDelegateId) return;
    if (room.parentSessionId === null) {
      setActionError('The room has no parent session; actions are not possible.');
      return;
    }
    setActionPending(true);
    setActionError(undefined);
    setActionDone(undefined);
    try {
      const body: SubstreamActionBody = { expected_parent_session_id: room.parentSessionId, ...partial };
      await request<SubstreamActionResponse>(`/api/v2/runs/${runId}/substreams/${room.id}/actions`, {
        method: 'POST',
        headers: { 'Idempotency-Key': key, 'X-MUN-Delegate': representedDelegateId },
        body: JSON.stringify(body),
      });
      setActionDone('Applied.');
      onChanged();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'The action failed.');
    } finally {
      setActionPending(false);
    }
  };

  const requestToJoin = () => {
    void applyAction({ expected_cycle: cycle ?? 0, action: { action: 'request_to_join' } }, `join-${room.id}-${representedDelegateId}`);
  };
  const acceptInvite = () => {
    void applyAction({
      expected_cycle: cycle ?? 0,
      action: { action: 'respond_to_invite', invite_id: `rmem_${room.id}_${representedDelegateId}`, accept: true },
    }, `invite-${room.id}-${representedDelegateId}`);
  };

  const actingMembership = members.find((member) => member.delegateId === representedDelegateId);

  const canRequestJoin = !actingMembership && room.access !== 'invite_only';
  const invitedPending = actingMembership?.role === 'invited' && actingMembership.status === 'pending';

  if (detailLoading && !detail) {
    return <div className="substream-room"><InlineNotice title="Loading room">Reading room state…</InlineNotice></div>;
  }
  if (!detail) {
    return <div className="substream-room"><InlineNotice title="Room unavailable" tone="warning">The room detail could not be loaded.</InlineNotice></div>;
  }

  return (
    <div className="substream-room">
      <div className="substream-room__header">
        <button type="button" className="btn btn--ghost btn--sm" onClick={onBack}><ArrowLeft size={14} />All rooms</button>
        <span className="substream-room__title">{room.title}</span>
        <span className="substream-room__kind">{title(room.kind)}</span>
        <RoomAccessBadge access={room.access} />
        <StatusIndicator tone={statusTone} label={title(status)} />
        {session ? (
          <span className="substream-room__session">
            <strong>Cycle {session.cycle}</strong>
            <span>{Math.floor(session.remainingSeconds / 60)}m {session.remainingSeconds % 60}s remaining</span>
            {session.finalCycle ? <span className="access-badge access-badge--request_to_join">Final cycle</span> : null}
          </span>
        ) : null}
        {grantOptions.length > 1 ? (
          <span className="substream-join substream-join--header">
            <label htmlFor={`act-as-${room.id}`}>Representing</label>
            <select
              id={`act-as-${room.id}`}
              value={representedDelegateId ?? ''}
              onChange={(event) => onRepresentedDelegateChange(event.target.value || undefined)}
            >
              {grantOptions.map((option) => (
                <option key={option.delegateId} value={option.delegateId}>{option.country}{option.controllerType === 'human' ? ' · Human controlled' : option.controllerType === 'assisted' ? ' · Assisted' : ''}</option>
              ))}
            </select>
            {grantOptions.length === 1 ? <span className="substream-join__acting">Acting on behalf of {grantOptions[0]!.country}</span> : null}
          </span>
        ) : grantOptions.length === 1 ? (
          <span className="substream-join substream-join--header">
            <span className="substream-join__acting">Acting on behalf of {grantOptions[0]!.country}</span>
          </span>
        ) : null}
      </div>

      {openTurns.length > 0 ? (
        <div className="substream-section">
          <SectionHeader title="Your turn" detail={`${openTurns.length} open opportunity${openTurns.length === 1 ? '' : 's'}`} />
          {openTurns.map((opportunity) => (
            <div key={opportunity.id} className="substream-opportunity">
              <div className="substream-opportunity__head">
                <span className="substream-opportunity__title">Room turn for {countryOf(opportunity.delegateId)}</span>
                <span className="substream-opportunity__meta">
                  {opportunity.cycle !== null ? `Cycle ${opportunity.cycle}` : ''}
                  {opportunity.cycle !== null ? ' · ' : ''}expected room seq {detail.room.latestRoomSeq}
                </span>
              </div>
              <div className="substream-submit">
                {showRaw ? (
                  <>
                    <Textarea
                      aria-label={`Raw turn submission for ${countryOf(opportunity.delegateId)}`}
                      aria-invalid={Boolean(submitError[opportunity.id])}
                      value={drafts[opportunity.id] ?? defaultDraft(opportunity, room)}
                      onChange={(event) => setDrafts((current) => ({ ...current, [opportunity.id]: event.target.value }))}
                      spellCheck={false}
                    />
                    <p className="substream-submit__dev-note">Raw submission — developer control. Standard turns use the form above.</p>
                  </>
                ) : (
                  <div className="substream-turn-form">
                    <div className="ui-field">
                      <label className="ui-field__label" htmlFor={`msg-${opportunity.id}`}>Message</label>
                      <Textarea
                        id={`msg-${opportunity.id}`}
                        value={formMessage}
                        onChange={(event) => setFormMessage(event.target.value)}
                        placeholder="Message to the room"
                        aria-label="Message text"
                      />
                    </div>
                    <div className="substream-turn-form__row">
                      <div className="ui-field">
                        <label className="ui-field__label" htmlFor={`terminal-${opportunity.id}`}>End turn with</label>
                        <Select
                          id={`terminal-${opportunity.id}`}
                          value={formTerminalAction}
                          onChange={(event) => setFormTerminalAction(event.target.value as typeof formTerminalAction)}
                        >
                          <option value="post_room_message">Post room message</option>
                          <option value="yield_room_turn">Yield room turn</option>
                          <option value="leave_room">Leave room</option>
                        </Select>
                      </div>
                      <div className="ui-field">
                        <span className="ui-field__label">Response requested</span>
                        <label className="ui-checkbox-row">
                          <input
                            type="checkbox"
                            className="ui-checkbox"
                            checked={formResponseRequested}
                            onChange={(event) => setFormResponseRequested(event.target.checked)}
                          />
                          <span>Ask for a reply</span>
                        </label>
                      </div>
                    </div>
                    <div className="ui-field">
                      <span className="ui-field__label">Address delegates</span>
                      <div className="substream-turn-form__addressed">
                        {delegates
                          .filter((delegate) => delegate.id !== representedDelegateId)
                          .map((delegate) => (
                            <label key={delegate.id} className="ui-checkbox-row">
                              <input
                                type="checkbox"
                                className="ui-checkbox"
                                checked={formAddressed.includes(delegate.id)}
                                onChange={(event) => {
                                  setFormAddressed((current) =>
                                    event.target.checked ? [...current, delegate.id] : current.filter((id) => id !== delegate.id),
                                  );
                                }}
                              />
                              <span>{delegate.country}</span>
                            </label>
                          ))}
                      </div>
                    </div>
                  </div>
                )}
                <div className="substream-submit__row">
                  <Button size="sm" loading={submitPending === opportunity.id} onClick={() => void submitTurn(opportunity)}>
                    <Send size={13} />Submit turn
                  </Button>
                  <Tip label={showRaw ? 'Hide the raw JSON editor' : 'Raw JSON editor — developer control (ui-revamp §15.4)'}>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<TerminalSquare size={13} />}
                      aria-pressed={showRaw}
                      onClick={() => setShowRaw((current) => !current)}
                    >
                      {showRaw ? 'Hide raw JSON' : 'Raw submission'}
                    </Button>
                  </Tip>
                  {submitPending === opportunity.id ? <span className="substream-submit__done">Submitting…</span> : null}
                  {submitDone[opportunity.id] ? <span className="substream-submit__done">{submitDone[opportunity.id]}</span> : null}
                  {submitError[opportunity.id] ? <span className="substream-submit__error">{submitError[opportunity.id]}</span> : null}
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="substream-section">
        <SectionHeader title="Messages" {...(thread.length > 0 ? { detail: `${thread.length} message${thread.length === 1 ? '' : 's'}` } : {})} />
        {!tailReady && tail.isLoading ? (
          <InlineNotice title="Loading messages">Fetching the latest room activity…</InlineNotice>
        ) : thread.length === 0 ? (
          <InlineNotice title="No messages yet">Messages appear when delegates take turns in this room.</InlineNotice>
        ) : (
          <div className="substream-thread" ref={threadParentRef}>
            {olderCursor !== null ? (
              <button type="button" className="substream-thread__older" onClick={loadEarlier} disabled={olderRequested === olderCursor && older.isFetching}>
                {olderRequested === olderCursor && older.isFetching ? 'Loading earlier messages…' : 'Load earlier messages'}
              </button>
            ) : null}
            {thread.length <= THREAD_FULL_MOUNT ? (
              thread.map((message) => (
                <SubstreamMessageRow key={message.roomSeq} message={message} names={namesById} />
              ))
            ) : (
              <div style={{ height: threadVirtualizer.getTotalSize(), position: 'relative' }}>
                {threadVirtualizer.getVirtualItems().map((item) => {
                  const message = thread[item.index];
                  if (!message) return null;
                  return (
                    <div
                      key={message.roomSeq}
                      data-index={item.index}
                      ref={(el) => { threadVirtualizer.measureElement(el); }}
                      style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${item.start}px)` }}
                    >
                      <SubstreamMessageRow message={message} names={namesById} />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="substream-section">
        <SectionHeader title="Members" detail={`${members.length} member${members.length === 1 ? '' : 's'}`} />
        <SubstreamMembers members={members} delegates={delegates} />
      </div>

      {detail.document ? (
        <div className="substream-section">
          <SectionHeader title="Workspace" />
          <DocumentWorkspace document={detail.document} room={room} />
        </div>
      ) : null}

      <div className="substream-section">
        <SectionHeader title="Turn budget" {...(cycle !== undefined ? { detail: `Cycle ${cycle}` } : {})} />
        <RoomTurnBudget budgets={detail.budgets} cycle={cycle} />
      </div>

      {canRequestJoin || invitedPending ? (
        <div className="substream-join">
          <span>Acting as {representedDelegateId ? countryOf(representedDelegateId) : '—'}</span>
          {canRequestJoin ? (
            <button type="button" className="btn btn--sm" disabled={actionPending} onClick={requestToJoin}>Request to join</button>
          ) : null}
          {invitedPending ? (
            <button type="button" className="btn btn--sm" disabled={actionPending} onClick={acceptInvite}>Accept invite</button>
          ) : null}
          {actionDone ? <span className="substream-submit__done">{actionDone}</span> : null}
          {actionError ? <span className="substream-submit__error">{actionError}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Prefill the submission editor with a valid post-message turn; the
 * operator can extend it with room actions or a document batch. The tool
 * schema requires room_actions, so the template carries an empty array. */
function defaultDraft(opportunity: SubstreamOpportunity, room: SubstreamSummary): string {
  return JSON.stringify(
    {
      opportunity_id: opportunity.id,
      room_id: room.id,
      room_actions: [],
      terminal_action: 'post_room_message',
      message: { text: '' },
    },
    null,
    2,
  );
}
