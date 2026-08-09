import { X } from 'lucide-react';
import type { Delegate, StepDetail } from '../types.js';
import { useStepDetail } from '../api/workspace-queries.js';
import { activityCopy, eventLabel } from '../present.js';
import '../styles/workspace.css';

/** Step inspector: committed-step detail from the v2 endpoint (§20.5, §21.1).
 * Fetched only while a step is selected (shared workspace cache). */
export function StepInspector({ runId, stepId, delegates, onClose, overlay = false }: {
  runId: string;
  stepId: string;
  delegates: Delegate[];
  onClose: () => void;
  overlay?: boolean;
}) {
  const detail = useStepDetail(runId, stepId);
  const data = detail.data;
  const step = data?.step;
  const attempt = data?.attempt;
  const stepType = step?.type;
  const stepSummary = step?.summary;
  const phaseBefore = step?.phaseBefore;
  const phaseAfter = step?.phaseAfter;
  const countryOf = (delegateId: unknown): string => {
    if (typeof delegateId !== 'string') return 'Chair';
    return delegates.find((delegate) => delegate.id === delegateId)?.country ?? delegateId;
  };
  const activityLabel = (activity: StepDetail['activities'][number]): string => {
    if (activity.activityType && activity.activityType !== 'undefined') return activityCopy(activity.activityType, activity.id);
    if (activity.summary && activity.summary !== 'undefined') {
      const type = activity.summary.match(/^([a-z0-9_]+)\s+(?:scheduled|started|completed|failed)\.?$/i)?.[1];
      return type ? activityCopy(type, activity.id) : activity.summary.replace(/\.$/, '');
    }
    return 'System operation';
  };
  const streamEventLabel = (event: StepDetail['events'][number]): string => {
    if (event.eventType && event.eventType !== 'undefined') return eventLabel(event.eventType);
    if (event.summary && event.summary !== 'undefined') return event.summary.replace(/\.$/, '');
    return 'System event';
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
              <span className="inspector__title">Step {String(step?.stepSeq ?? '')}</span>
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
          {typeof step?.completedAt === 'string' ? (
            <p className="inspector__meta mono">Committed {step.completedAt}</p>
          ) : null}
          {data.stateBeforeHash ? <p className="inspector__meta mono">State before {String(data.stateBeforeHash).slice(0, 12)}…</p> : null}
          {data.stateAfterHash ? <p className="inspector__meta mono">State after {String(data.stateAfterHash).slice(0, 12)}…</p> : null}

          {attempt ? (
            <section className="inspector__section">
              <h3 className="inspector__section-title">Step attempt</h3>
              <dl className="inspector__kv">
                <div><dt>Resolution</dt><dd>{attempt.resolutionType}</dd></div>
                <div><dt>Status</dt><dd>{attempt.status}</dd></div>
                <div><dt>Worker</dt><dd>{attempt.workerOwner} · epoch {attempt.workerEpoch}</dd></div>
                {attempt.retryOfAttemptId ? <div><dt>Retry of</dt><dd className="mono">{attempt.retryOfAttemptId}</dd></div> : null}
              </dl>
            </section>
          ) : null}

          {data.activities.length > 0 ? (
            <section className="inspector__section">
              <h3 className="inspector__section-title">Activities</h3>
              <ul className="inspector__list">
                {data.activities.map((activity) => (
                  <li key={activity.id} className="inspector__list-row">
                    <span className="inspector__list-label">{countryOf(activity.actorId)}</span>
                    <span className="inspector__list-text">{activityLabel(activity)}</span>
                    <span className={`trace-status trace-status--${activity.status === 'completed' ? 'success' : activity.status === 'failed' ? 'error' : 'running'}`}>{activity.status}</span>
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
                  <li key={event.streamSeq} className="inspector__list-row">
                    <span className="mono inspector__list-label">#{event.streamSeq}</span>
                    <span className="inspector__list-text">{streamEventLabel(event)}</span>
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
                  <li key={draw.id} className="inspector__list-row" aria-label={`Draw ${draw.purpose}`}>
                    <span className="inspector__list-label">{draw.purpose}</span>
                    <span className="inspector__list-text mono">{draw.result}</span>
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
