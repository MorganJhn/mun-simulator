import { Copy, Download, ExternalLink, RotateCcw } from 'lucide-react';
import { compactId, copyText, formatDate, title } from '../lib.js';
import { phaseLabel, statusTone } from '../present.js';
import type { ExportArtifact, IntegrityReport, Run, ScenarioSummary } from '../types.js';
import { Badge, DefinitionList, SectionHeader, SideSheet, StatusIndicator } from './primitives.js';
import '../styles/runs.css';

export type RunDetailsSheetProps = {
  open: boolean;
  onClose: () => void;
  run?: Run | undefined;
  scenario?: ScenarioSummary | undefined;
  integrity?: IntegrityReport | undefined;
  exports?: ExportArtifact[] | undefined;
  onOpen: (run: Run) => void;
  onResume: (run: Run) => void;
  onExport: (run: Run) => void;
};

/** Right-side sheet showing a saved run's snapshot, resolved config, audit and recovery state (§8.4). */
export function RunDetailsSheet({ open, onClose, run, scenario, integrity, exports, onOpen, onResume, onExport }: RunDetailsSheetProps) {
  if (!run) return null;
  const displayName = scenario?.name ?? title(run.config.scenarioId);
  const checksTotal = integrity ? Object.keys(integrity.checks).length : 0;
  const checksPassed = integrity ? Object.values(integrity.checks).filter(Boolean).length : 0;
  const endpointOrigin = (() => {
    try {
      return new URL(run.config.provider.endpoint).origin;
    } catch {
      return run.config.provider.endpoint;
    }
  })();
  const recoveryNote =
    run.status === 'failed'
      ? 'The run failed. Resume it to return to the last safe step.'
      : run.status === 'completed'
        ? 'The run is complete; it cannot be resumed.'
        : 'The run is ready for the next observer command.';

  const resumable = run.status === 'paused' || run.status === 'failed';

  return (
    <SideSheet
      open={open}
      onClose={onClose}
      title="Run details"
      width={520}
      maxWidth={640}
      subtitle={
        <span className="run-details__subtitle">
          <strong>{displayName}</strong>
          <span className="run-details__idline">
            <code title={run.id}>{compactId(run.id)}</code>
            <button
              type="button"
              className="copy-btn"
              aria-label="Copy run id"
              title="Copy run id"
              onClick={() => void copyText(run.id).catch(() => undefined)}
            >
              <Copy size={12} />
            </button>
          </span>
        </span>
      }
      footer={
        <>
          <button type="button" className="btn run-details__footer-close" onClick={onClose}>
            Close
          </button>
          {resumable ? (
            <button type="button" className="btn" onClick={() => onOpen(run)}>
              <ExternalLink size={15} />Open workspace
            </button>
          ) : null}
          {resumable ? (
            <button type="button" className="btn btn--primary" onClick={() => onResume(run)}>
              <RotateCcw size={15} />Resume
            </button>
          ) : (
            <button type="button" className="btn btn--primary" onClick={() => onOpen(run)}>
              <ExternalLink size={15} />Open workspace
            </button>
          )}
          <button type="button" className="btn" onClick={() => onExport(run)}>
            <Download size={15} />Export trace
          </button>
        </>
      }
    >
      <div className="run-details">
        <section className="run-details__section">
          <SectionHeader title="Scenario" />
          <DefinitionList
            items={[
              { term: 'Committee', detail: scenario?.committee ?? displayName },
              { term: 'Agenda', detail: scenario?.agenda ?? '—' },
              { term: 'Delegate count', detail: String(run.config.rosterSize), mono: true },
            ]}
          />
        </section>
        <section className="run-details__section">
          <SectionHeader title="Run status" />
          <DefinitionList
            items={[
              {
                term: 'Status',
                detail: <StatusIndicator tone={statusTone(run.status)} label={title(run.status)} />,
              },
              { term: 'Phase', detail: phaseLabel(run.phase), wide: true },
              { term: 'Committed step', detail: String(run.stepSeq), mono: true },
              { term: 'Seed', detail: run.seed, mono: true, copy: run.seed, wide: true },
            ]}
          />
        </section>
        <section className="run-details__section">
          <SectionHeader title="Resolver configuration" />
          <DefinitionList
            items={[
              {
                term: 'Mode',
                detail: <Badge kind={run.mode}>{run.mode === 'provider' ? 'Provider' : 'Mock'}</Badge>,
              },
              {
                term: 'Mock profile',
                detail: run.mode === 'mock' ? title(run.config.mockProfile) : '—',
              },
              { term: 'Model', detail: run.config.provider.model, mono: true },
              { term: 'Reasoning effort', detail: title(run.config.provider.reasoningEffort) },
              { term: 'Endpoint origin', detail: endpointOrigin, mono: true },
            ]}
          />
        </section>
        <section className="run-details__section">
          <SectionHeader title="Limits and concurrency" />
          <DefinitionList
            items={[
              { term: 'Speech rate', detail: `${run.config.limits.speechRate} words/min`, mono: true },
              { term: 'Bank ceiling', detail: `${run.config.limits.bankCodePoints.toLocaleString()} code points`, mono: true },
              { term: 'Notebook ceiling', detail: `${run.config.limits.notebookCodePoints.toLocaleString()} code points`, mono: true },
              {
                term: 'Timeout',
                detail: `${run.config.provider.timeoutSeconds}s per call · ${run.config.provider.opportunityTimeoutSeconds}s opportunity`,
                mono: true,
              },
              { term: 'Concurrency', detail: `${run.config.provider.concurrency} parallel calls`, mono: true },
              { term: 'Preparation continuations', detail: String(run.config.limits.preparationContinuations), mono: true },
              { term: 'Preparation token budget', detail: `${(run.config.limits.preparationGeneratedTokens ?? 48_000).toLocaleString()} generated`, mono: true },
              { term: 'Provider retries', detail: `${run.config.provider.maxAttempts ?? 3} attempts · ${run.config.provider.streamingIdleTimeoutSeconds ?? 60}s idle timeout`, mono: true },
              { term: 'Source reads', detail: String(run.config.limits.sourceReads), mono: true },
            ]}
          />
        </section>
        <section className="run-details__section">
          <SectionHeader title="Audit and integrity" />
          <DefinitionList
            items={[
              {
                term: 'Integrity',
                detail: integrity ? (
                  <StatusIndicator tone={integrity.ok ? 'success' : 'danger'} label={integrity.ok ? 'OK' : 'Failed'} />
                ) : (
                  <StatusIndicator tone="neutral" label="Checking" />
                ),
              },
              {
                term: 'Checks',
                detail: integrity ? `${checksPassed} of ${checksTotal} passed` : '—',
              },
            ]}
          />
          {exports && exports.length > 0 ? (
            <div className="run-details__artifact">
              <p className="run-details__artifact-note">
                Public record exports exclude private rooms, private documents, traces, memory, notes,
                principal identity, and controller assignments. Operator audit exports include authorized
                private committee data but exclude secrets. The audience is enforced by the backend —
                the frontend never filters the artifact list.
              </p>
              {exports.map((artifact) => (
                <div className="run-details__artifact-row" key={artifact.id}>
                  <div className="run-details__artifact-head">
                    <Download size={12} />
                    <span>{artifact.path}</span>
                    <button
                      type="button"
                      className="copy-btn"
                      aria-label={`Copy artifact hash ${compactId(artifact.contentHash)}`}
                      title="Copy content hash"
                      onClick={() => void copyText(artifact.contentHash).catch(() => undefined)}
                    >
                      <Copy size={11} />
                    </button>
                    <code>{compactId(artifact.contentHash)}</code>
                  </div>
                  <span className="run-details__artifact-date">{formatDate(artifact.createdAt)}</span>
                </div>
              ))}
            </div>
          ) : (
            <DefinitionList items={[{ term: 'Export artifacts', detail: '0 artifacts' }]} />
          )}
        </section>
        <section className="run-details__section">
          <SectionHeader title="Recovery state" />
          <DefinitionList items={[{ term: 'Resume', detail: recoveryNote, wide: true }]} />
        </section>
      </div>
    </SideSheet>
  );
}
