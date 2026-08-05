import { Copy, Download, ExternalLink, RotateCcw } from 'lucide-react';
import type { ReactNode } from 'react';
import { compactId, copyText, formatDate, title } from '../lib.js';
import { phaseLabel, statusTone } from '../present.js';
import type { ExportArtifact, IntegrityReport, Run, ScenarioSummary } from '../types.js';
import { Badge, DefinitionList, Section, SideSheet, StatusIndicator } from './primitives.js';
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

/** Right-side sheet showing a saved run's snapshot, resolved config, audit and recovery state. */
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

  let primary: ReactNode;
  if (run.status === 'paused' || run.status === 'failed') {
    primary = (
      <button type="button" className="btn btn--primary" onClick={() => onResume(run)}>
        <RotateCcw size={15} />Resume
      </button>
    );
  } else if (run.status === 'completed') {
    primary = (
      <button type="button" className="btn btn--primary" onClick={() => onExport(run)}>
        <Download size={15} />Export trace
      </button>
    );
  } else {
    primary = (
      <button type="button" className="btn btn--primary" onClick={() => onOpen(run)}>
        <ExternalLink size={15} />Open workspace
      </button>
    );
  }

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
          <code title={run.id}>{compactId(run.id)}</code>
          <button
            type="button"
            className="run-details__copy"
            aria-label="Copy run id"
            title="Copy run id"
            onClick={() => void copyText(run.id).catch(() => undefined)}
          >
            <Copy size={12} />
          </button>
        </span>
      }
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          {primary}
        </>
      }
    >
      <div className="run-details">
        <Section title="Scenario snapshot">
          <DefinitionList
            items={[
              { term: 'Committee', detail: scenario?.committee ?? displayName },
              { term: 'Agenda', detail: scenario?.agenda ?? '—' },
              { term: 'Delegate count', detail: String(run.config.rosterSize), mono: true },
            ]}
          />
        </Section>
        <Section title="Run status">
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
        </Section>
        <Section title="Resolver configuration">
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
        </Section>
        <Section title="Limits and concurrency">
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
              { term: 'Source reads', detail: String(run.config.limits.sourceReads), mono: true },
            ]}
          />
        </Section>
        <Section title="Audit & integrity">
          <DefinitionList
            items={[
              {
                term: 'Integrity',
                detail: integrity ? (
                  <StatusIndicator tone={integrity.ok ? 'success' : 'danger'} label={integrity.ok ? 'ok' : 'check failed'} />
                ) : (
                  <StatusIndicator tone="neutral" label="checking" />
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
              {exports.map((artifact) => (
                <div className="run-details__artifact-row" key={artifact.id}>
                  <div className="run-details__artifact-head">
                    <Download size={12} />
                    {artifact.path}
                    <button
                      type="button"
                      className="run-details__copy"
                      aria-label={`Copy artifact hash ${compactId(artifact.contentHash)}`}
                      title="Copy content hash"
                      onClick={() => void copyText(artifact.contentHash).catch(() => undefined)}
                    >
                      <Copy size={11} />
                    </button>
                    {compactId(artifact.contentHash)}
                  </div>
                  <span className="run-details__artifact-date">{formatDate(artifact.createdAt)}</span>
                </div>
              ))}
            </div>
          ) : (
            <DefinitionList items={[{ term: 'Export artifacts', detail: '0 artifacts' }]} />
          )}
        </Section>
        <Section title="Recovery / resume state">
          <DefinitionList items={[{ term: 'Resume', detail: recoveryNote, wide: true }]} />
        </Section>
      </div>
    </SideSheet>
  );
}
