/**
 * §Phase-7 Chair control panel — the operator's procedural surface.
 *
 * Capabilities come from the server (never inferred here): each action
 * carries its enabled state, reason, eligible targets, and constraints. A
 * submission carries the exact expectations the server validated, so a
 * state change between render and submit surfaces as a 409 and a refetch.
 */
import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2, CircleX, DoorClosed, FileCheck2, Gavel, Loader2,
  MessagesSquare, Mic2, PanelTopClose, RefreshCw, Send, Users,
} from 'lucide-react';
import type { ChairActionName, ChairCapabilities, ChairCommandView, Delegate } from '../types.js';
import { request } from '../lib.js';
import { workspaceKeys } from '../api/query-keys.js';

export type ChairControlPanelProps = {
  runId: string;
  capabilities?: ChairCapabilities | undefined;
  delegates: Delegate[];
  onRefetch: () => void;
};

const ACTION_LABELS: Record<ChairActionName, string> = {
  open_unmoderated_caucus: 'Open unmoderated caucus',
  open_consultation_of_whole: 'Open consultation of the whole',
  open_draft_resolution_presentation: 'Present draft resolution',
  recognize_cotw_speaker: 'Recognize COTW speaker',
  close_active_session: 'Close active session',
  approve_draft_resolution: 'Approve draft resolution',
  reject_draft_resolution: 'Reject draft resolution',
  adjourn_committee: 'Adjourn committee',
};

const ACTION_ICONS: Record<ChairActionName, typeof Gavel> = {
  open_unmoderated_caucus: Users,
  open_consultation_of_whole: MessagesSquare,
  open_draft_resolution_presentation: FileCheck2,
  recognize_cotw_speaker: Mic2,
  close_active_session: PanelTopClose,
  approve_draft_resolution: CheckCircle2,
  reject_draft_resolution: CircleX,
  adjourn_committee: DoorClosed,
};

export function ChairControlPanel({ runId, capabilities, delegates, onRefetch }: ChairControlPanelProps) {
  const queryClient = useQueryClient();
  const [openForm, setOpenForm] = useState<ChairActionName | undefined>(undefined);
  const [busy, setBusy] = useState<ChairActionName | undefined>(undefined);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | undefined>(undefined);
  const [purpose, setPurpose] = useState('');
  const [topic, setTopic] = useState('');
  const [duration, setDuration] = useState(300);
  const [turnSeconds, setTurnSeconds] = useState(60);
  const [reason, setReason] = useState('');
  const [documentId, setDocumentId] = useState('');
  const [delegateId, setDelegateId] = useState('');

  const byAction = useMemo(() => new Map((capabilities?.actions ?? []).map((entry) => [entry.action, entry])), [capabilities]);

  const doSubmit = async (action: ChairActionName, command: Record<string, unknown>, expectations: ChairCapabilities, retried: boolean) => {
    setBusy(action);
    setNotice(undefined);
    const requestBody = {
      command: { action, ...command },
      expectedStepSeq: expectations.stepSeq,
      expectedPhase: expectations.phase,
      expectedControlRevision: expectations.controlRevision,
      expectedActiveSessionId: expectations.activeSessionId,
    };
    try {
      const accepted = await request<ChairCommandView>(`/api/v2/runs/${runId}/chair-commands`, {
        method: 'POST',
        headers: { 'Idempotency-Key': `chair-${crypto.randomUUID()}` },
        body: JSON.stringify(requestBody),
      });
      setNotice({ tone: 'ok', text: `${ACTION_LABELS[action]} accepted (${accepted.status}).` });
      setOpenForm(undefined);
      setPurpose(''); setTopic(''); setReason(''); setDocumentId(''); setDelegateId('');
      // Capabilities change as soon as the command lands.
      setTimeout(onRefetch, 300);
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.chairCommands(runId) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // §Phase-7: a stale render (the state advanced between fetch and
      // submit) is safe to retry once — the 409 recorded nothing. The
      // operator's intent is unchanged; only the expectations were stale.
      // The retry awaits the REAL refetch (onRefetch returns void) and
      // re-reads the cache; the closure capabilities are stale by
      // definition, so the recursion must not reuse them.
      if (!retried && /expectations do not match|stale/.test(message)) {
        await queryClient.refetchQueries({ queryKey: workspaceKeys.chairCapabilities(runId) });
        const latest = queryClient.getQueryData<ChairCapabilities>(workspaceKeys.chairCapabilities(runId)) ?? expectations;
        await doSubmit(action, command, latest, true);
        return;
      }
      setNotice({ tone: 'error', text: message });
      if (/expectations do not match|stale/.test(message)) onRefetch();
    } finally {
      setBusy(undefined);
    }
  };

  const submit = (action: ChairActionName, command: Record<string, unknown>, retried = false): Promise<void> => {
    if (!capabilities) return Promise.resolve();
    const fresh = queryClient.getQueryData<ChairCapabilities>(workspaceKeys.chairCapabilities(runId)) ?? capabilities;
    return doSubmit(action, command, fresh, retried);
  };

  const constraintsOf = (action: ChairActionName): { min?: number; max?: number } => {
    const constraints = byAction.get(action)?.constraints ?? {};
    const result: { min?: number; max?: number } = {};
    if (typeof constraints.minTotalSeconds === 'number') result.min = constraints.minTotalSeconds;
    if (typeof constraints.maxTotalSeconds === 'number') result.max = constraints.maxTotalSeconds;
    return result;
  };

  const eligible = (action: ChairActionName) => {
    const entry = byAction.get(action);
    const documentOptions = (entry?.eligibleDocumentIds ?? []).map((id) => ({ id, label: id.slice(0, 18) }));
    const delegateOptions = (entry?.eligibleDelegateIds ?? []).map((id) => ({ id, label: delegates.find((item) => item.id === id)?.country ?? id }));
    return { documentOptions, delegateOptions };
  };

  const renderForm = (action: ChairActionName) => {
    if (openForm !== action) return null;
    const constraints = constraintsOf(action);
    const { documentOptions, delegateOptions } = eligible(action);
    return (
      <form
        className="chair-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          const command: Record<string, unknown> = {};
          if (action === 'open_unmoderated_caucus') { command.purpose = purpose; command.totalDurationSeconds = duration; }
          else if (action === 'open_consultation_of_whole') { command.topic = topic; command.totalDurationSeconds = duration; command.turnDurationSeconds = turnSeconds; }
          else if (action === 'open_draft_resolution_presentation') { command.draftResolutionId = documentId; }
          else if (action === 'recognize_cotw_speaker') { command.delegateId = delegateId; }
          else if (action === 'close_active_session') { command.reason = reason; }
          else if (action === 'approve_draft_resolution') { command.documentId = documentId; command.expectedRevision = 0; }
          else if (action === 'reject_draft_resolution') { command.documentId = documentId; command.reason = reason; }
          else if (action === 'adjourn_committee') { command.reason = reason; }
          void submit(action, command);
        }}
      >
        {action === 'open_unmoderated_caucus' ? (
          <>
            <label className="chair-form__field"><span>Purpose</span><input value={purpose} onChange={(event) => setPurpose(event.target.value)} required placeholder="Purpose of the caucus" /></label>
            <label className="chair-form__field"><span>Duration (seconds)</span><input type="number" min={constraints.min} max={constraints.max} value={duration} onChange={(event) => setDuration(Number(event.target.value))} required /></label>
          </>
        ) : null}
        {action === 'open_consultation_of_whole' ? (
          <>
            <label className="chair-form__field"><span>Topic</span><input value={topic} onChange={(event) => setTopic(event.target.value)} required placeholder="Topic of the consultation" /></label>
            <label className="chair-form__field"><span>Duration (seconds)</span><input type="number" min={constraints.min} max={constraints.max} value={duration} onChange={(event) => setDuration(Number(event.target.value))} required /></label>
            <label className="chair-form__field"><span>Turn (seconds)</span><input type="number" value={turnSeconds} onChange={(event) => setTurnSeconds(Number(event.target.value))} required /></label>
          </>
        ) : null}
        {action === 'open_draft_resolution_presentation' || action === 'approve_draft_resolution' || action === 'reject_draft_resolution' ? (
          <label className="chair-form__field"><span>Document</span>
            <select value={documentId} onChange={(event) => setDocumentId(event.target.value)} required>
              <option value="">Select…</option>
              {documentOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </label>
        ) : null}
        {action === 'recognize_cotw_speaker' ? (
          <label className="chair-form__field"><span>Delegate</span>
            <select value={delegateId} onChange={(event) => setDelegateId(event.target.value)} required>
              <option value="">Select…</option>
              {delegateOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </label>
        ) : null}
        {action === 'close_active_session' || action === 'reject_draft_resolution' || action === 'adjourn_committee' ? (
          <label className="chair-form__field"><span>Reason</span><input value={reason} onChange={(event) => setReason(event.target.value)} required placeholder="Reason" /></label>
        ) : null}
        <button type="submit" className="chair-form__submit" disabled={busy === action}>
          {busy === action ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
          {busy === action ? 'Submitting…' : 'Submit order'}
        </button>
      </form>
    );
  };

  return (
    <section className="chair-panel">
      <div className="chair-panel__header">
        <Gavel size={15} />
        <span>Chair controls</span>
        <button type="button" className="chair-panel__refresh" onClick={onRefetch} title="Refresh capabilities" aria-label="Refresh chair capabilities">
          <RefreshCw size={13} />
        </button>
      </div>
      {!capabilities ? (
        <p className="chair-panel__muted">Capabilities unavailable.</p>
      ) : (
        <div className="chair-panel__actions">
          {capabilities.actions.map((entry) => {
            const disabled = !entry.enabled || busy !== undefined;
            const ActionIcon = ACTION_ICONS[entry.action];
            return (
              <div key={entry.action} className="chair-panel__action">
                <button
                  type="button"
                  className="chair-panel__action-button"
                  disabled={disabled}
                  onClick={() => setOpenForm(openForm === entry.action ? undefined : entry.action)}
                  title={entry.enabled ? undefined : entry.reason}
                >
                  <span className="chair-panel__action-label"><ActionIcon size={15} aria-hidden="true" />{ACTION_LABELS[entry.action]}</span>
                  <span className={`chair-panel__badge ${entry.enabled ? 'chair-panel__badge--on' : ''}`}>{entry.enabled ? 'Available' : 'Unavailable'}</span>
                </button>
                {!entry.enabled && entry.reason ? <p className="chair-panel__reason">{entry.reason}</p> : null}
                {renderForm(entry.action)}
              </div>
            );
          })}
        </div>
      )}
      {notice ? <p className={`chair-panel__notice chair-panel__notice--${notice.tone}`}>{notice.text}</p> : null}
    </section>
  );
}
