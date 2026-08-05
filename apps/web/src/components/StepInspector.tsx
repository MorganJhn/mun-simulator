import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import type { Delegate, StepDetail } from '../types.js';
import { request } from '../lib.js';
import '../styles/workspace.css';

/** Step inspector: committed-step detail from the v2 endpoint (§20.5, §21.1). */
export function StepInspector({ runId, stepId, delegates, onClose, overlay = false }: {
  runId: string;
  stepId: string;
  delegates: Delegate[];
  onClose: () => void;
  overlay?: boolean;
}) {
  const detail = useQuery({
    queryKey: ['step-detail', runId, stepId],
    queryFn: () => request<StepDetail>(`/api/v2/runs/${runId}/steps/${stepId}`),
    enabled: Boolean(runId && stepId),
  });
  const data = detail.data;
  const step = data?.step as Record<string, unknown> | undefined;
  const attempt = data?.attempt as Record<string, unknown> | undefined;
  const stepType = step?.type;
  const stepSummary = step?.summary;
  const phaseBefore = step?.phase_before;
  const phaseAfter = step?.phase_after;
  const countryOf = (delegateId: unknown): string => {
    if (typeof delegateId !== 'string') return 'Chair';
    return delegates.find((delegate) => delegate.id === delegateId)?.country ?? delegateId;
  };

  return (
    <section className="inspector" aria-label="Step inspector">
      {!overlay ? (
        <header className="inspector__header">
          <span className="inspector__eyebrow">COMMITTED STEP</span>
          <button type="button" className="btn btn--icon" aria-label="Close inspector" onClick={onClose}><X size={16} /></button>
        </header>
      ) : null}
      {data === undefined ? (
        <div className="inspector__skeleton" aria-label="Loading step">
          {[0, 1, 2].map((indent, index) => (
            <span key={index} className="inspector__skeleton-line" style={{ marginLeft: indent * 20 }} />
          ))}
        </div>
      ) : (
        <div className="inspector__body">
          <div className="inspector__summary">
            <div className="inspector__summary-main">
              <span className="inspector__title">Step {String(step?.step_seq ?? '')}</span>
              <span className="inspector__meta mono">{typeof stepType === 'string' ? stepType : ''}</span>
            </div>
            <div className="inspector__summary-status">
              <span className={`trace-status trace-status--${step?.status === 'committed' || step?.status === 'completed' ? 'success' : 'pending'}`}>{String(step?.status ?? '')}</span>
            </div>
          </div>
          {typeof stepSummary === 'string' ? <p className="inspector__meta">{stepSummary}</p> : null}
          {typeof phaseBefore === 'string' && typeof phaseAfter === 'string' ? (
            <p className="inspector__meta mono">{phaseBefore} → {phaseAfter}</p>
          ) : null}
          {data.streamRange ? (
            <p className="inspector__meta mono">Stream {data.streamRange.first}–{data.streamRange.last}</p>
          ) : null}
          {typeof step?.completed_at === 'string' ? (
            <p className="inspector__meta mono">Committed {step.completed_at}</p>
          ) : null}
          {data.stateBeforeHash ? <p className="inspector__meta mono">State before {String(data.stateBeforeHash).slice(0, 12)}…</p> : null}
          {data.stateAfterHash ? <p className="inspector__meta mono">State after {String(data.stateAfterHash).slice(0, 12)}…</p> : null}

          {attempt ? (
            <section className="inspector__section">
              <h3 className="inspector__section-title">Step attempt</h3>
              <dl className="inspector__kv">
                <div><dt>Resolution</dt><dd>{String(attempt.resolution_type ?? '')}</dd></div>
                <div><dt>Status</dt><dd>{String(attempt.status ?? '')}</dd></div>
                <div><dt>Worker</dt><dd>{String(attempt.worker_owner ?? '')} · epoch {String(attempt.worker_epoch ?? '')}</dd></div>
                {attempt.retry_of_attempt_id ? <div><dt>Retry of</dt><dd className="mono">{String(attempt.retry_of_attempt_id)}</dd></div> : null}
              </dl>
            </section>
          ) : null}

          {data.activities.length > 0 ? (
            <section className="inspector__section">
              <h3 className="inspector__section-title">Activities</h3>
              <ul className="inspector__list">
                {data.activities.map((activity) => (
                  <li key={String(activity.id)} className="inspector__list-row">
                    <span className="inspector__list-label">{countryOf(activity.actor_id)}</span>
                    <span className="inspector__list-text">{String(activity.activity_type ?? '')}</span>
                    <span className={`trace-status trace-status--${activity.status === 'completed' ? 'success' : activity.status === 'failed' ? 'error' : 'running'}`}>{String(activity.status ?? '')}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {data.events.length > 0 ? (
            <section className="inspector__section">
              <h3 className="inspector__section-title">Stream events</h3>
              <ul className="inspector__list">
                {data.events.map((event) => (
                  <li key={Number(event.streamSeq)} className="inspector__list-row">
                    <span className="mono inspector__list-label">#{Number(event.streamSeq)}</span>
                    <span className="inspector__list-text">{String(event.eventType ?? '')}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {data.randomDraws.length > 0 ? (
            <section className="inspector__section">
              <h3 className="inspector__section-title">Random draws</h3>
              <ul className="inspector__list">
                {data.randomDraws.map((draw) => (
                  <li key={String((draw as { id?: unknown }).id)} className="inspector__list-row">
                    <span className="inspector__list-label">{String((draw as { purpose?: unknown }).purpose ?? '')}</span>
                    <span className="inspector__list-text mono">{String((draw as { result?: unknown }).result ?? '')}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      )}
    </section>
  );
}
