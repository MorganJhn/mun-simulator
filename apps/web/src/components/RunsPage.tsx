import { useQueries } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { AlertCircle, Database, Download, FileJson, Info, Plus, RefreshCw, RotateCcw, Settings2, ShieldCheck } from 'lucide-react';
import { compactId, formatDate, request, title } from '../lib.js';
import { Badge, CloseButton, DefRows, EmptyState, Kicker, SkeletonRows, StatusDot } from './primitives.js';
import type { DefRow } from './primitives.js';
import type { ExportArtifact, IntegrityReport, Run, ScenarioSummary } from '../types.js';

export type RunsPageProps = {
  runs: Run[];
  runsLoading: boolean;
  scenarios: ScenarioSummary[];
  onCreate: () => void;
  onOpen: (run: Run) => void;
  onResume: (run: Run) => void;
  onExport: (run: Run) => void;
  onSettings: () => void;
};

export function RunsPage({ runs, runsLoading, scenarios, onCreate, onOpen, onResume, onExport, onSettings }: RunsPageProps) {
  const [details, setDetails] = useState<Run | undefined>();
  const integrityQueries = useQueries({ queries: runs.map((run) => ({ queryKey: ['integrity', run.id], queryFn: () => request<IntegrityReport>(`/api/v1/runs/${run.id}/integrity`) })) });
  const exportQueries = useQueries({ queries: runs.map((run) => ({ queryKey: ['exports', run.id], queryFn: () => request<ExportArtifact[]>(`/api/v1/runs/${run.id}/exports`) }) ) });
  const detailsIndex = details ? runs.findIndex((run) => run.id === details.id) : -1;
  useEffect(() => {
    if (!details) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDetails(undefined); };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [details]);
  const detailsScenario = details ? scenarios.find((item) => item.id === details.config.scenarioId) : undefined;
  const detailsIntegrity = detailsIndex >= 0 ? integrityQueries[detailsIndex]?.data : undefined;
  const detailsArtifacts = detailsIndex >= 0 ? exportQueries[detailsIndex]?.data : undefined;
  const detailsRows: DefRow[] = details ? [
    { dt: 'Run ID', dd: details.id, mono: true, title: details.id },
    { dt: 'Status', dd: details.status },
    { dt: 'Phase', dd: title(details.phase) },
    { dt: 'Committed step', dd: String(details.stepSeq), mono: true },
    { dt: 'Created', dd: formatDate(details.createdAt) },
    { dt: 'Updated', dd: formatDate(details.updatedAt) },
  ] : [];
  const configRows: DefRow[] = details ? [
    { dt: 'Seed', dd: details.seed, mono: true, title: details.seed },
    { dt: 'Roster size', dd: String(details.config.rosterSize), mono: true },
    { dt: 'Execution', dd: details.mode === 'provider' ? 'OpenCode Go provider' : 'Deterministic mock' },
    { dt: 'Mock profile', dd: details.mode === 'mock' ? details.config.mockProfile : '—' },
    { dt: 'Model', dd: details.config.provider.model, mono: true },
    { dt: 'Reasoning effort', dd: details.config.provider.reasoningEffort },
    { dt: 'Concurrency', dd: String(details.config.provider.concurrency), mono: true },
    { dt: 'Timeout', dd: `${details.config.provider.timeoutSeconds}s`, mono: true },
    { dt: 'Speech rate', dd: `${details.config.limits.speechRate} words/min`, mono: true },
    { dt: 'Bank ceiling', dd: details.config.limits.bankCodePoints.toLocaleString(), mono: true },
  ] : [];

  return (
    <section className="runs-page" aria-labelledby="runs-title">
      <div className="runs-head">
        <div className="runs-head__title">
          <Kicker>Simulation registry</Kicker>
          <h1 id="runs-title">Runs</h1>
          <p>Create a deterministic run or return to a saved committee record.</p>
        </div>
        <div className="runs-head__actions">
          <button type="button" className="btn btn--primary" onClick={onCreate}><Plus size={16} />Create run</button>
          <button type="button" className="btn" onClick={onSettings}><Settings2 size={16} />Settings</button>
        </div>
      </div>
      <div className="runs-table-wrap">
        {runsLoading ? <SkeletonRows rows={5} /> : runs.length === 0 ? (
          <EmptyState icon={<Database size={22} />} title="No saved runs" text="Create a run to start the audit record." />
        ) : (
          <table className="runs-table">
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Status</th>
                <th scope="col">Procedure</th>
                <th scope="col">Mode</th>
                <th scope="col">Step</th>
                <th scope="col">Created</th>
                <th scope="col">Audit</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run, index) => {
                const scenario = scenarios.find((item) => item.id === run.config.scenarioId);
                const integrity = integrityQueries[index]?.data;
                const artifacts = exportQueries[index]?.data;
                return (
                  <tr key={run.id}>
                    <td>
                      <div className="run-name">
                        <strong>{scenario?.name ?? run.config.scenarioId}</strong>
                        <small title={run.id}>{compactId(run.id)}</small>
                      </div>
                    </td>
                    <td><span className="run-status"><StatusDot status={run.status} />{title(run.status)}</span></td>
                    <td>{title(run.phase)}</td>
                    <td><Badge kind={run.mode}>{run.mode === 'provider' ? 'Provider' : 'Mock'}</Badge> <small className="mono">{run.config.provider.model}</small></td>
                    <td><span className="run-step">{run.stepSeq}</span></td>
                    <td><time dateTime={run.createdAt}>{formatDate(run.createdAt)}</time></td>
                    <td>
                      <span className="run-status">
                        {integrity?.ok ? <ShieldCheck size={14} /> : integrity ? <AlertCircle size={14} /> : <RefreshCw size={14} />}
                        {integrity?.ok ? 'Verified' : integrity ? 'Check failed' : 'Checking'}
                      </span>
                      <small className="tabular"> · {artifacts?.length ?? 0} exports</small>
                    </td>
                    <td>
                      <div className="run-actions">
                        <button type="button" className="btn btn--sm" onClick={() => onOpen(run)}>Open</button>
                        <button type="button" className="btn btn--sm btn--icon" aria-label={`Details ${compactId(run.id)}`} title="Run details" onClick={() => setDetails(run)}><Info size={14} /></button>
                        <button type="button" className="btn btn--sm btn--icon" aria-label={`Resume ${compactId(run.id)}`} onClick={() => onResume(run)} disabled={run.status === 'completed'}><RotateCcw size={14} /></button>
                        <button type="button" className="btn btn--sm btn--icon" aria-label={`Export ${compactId(run.id)}`} onClick={() => onExport(run)}><Download size={15} /></button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {details ? (
        <>
          <div className="drawer-scrim" aria-hidden="true" onClick={() => setDetails(undefined)} />
          <div className="drawer create-sheet" role="dialog" aria-modal="true" aria-labelledby="run-details-title">
            <div className="create-sheet__header">
              <h2 id="run-details-title">Run details</h2>
              <span className="mono" style={{ color: 'var(--text-tertiary)' }}>{compactId(details.id)}</span>
              <CloseButton onClick={() => setDetails(undefined)} label="Close run details" />
            </div>
            <div className="create-sheet__body">
              <section className="insp-section" aria-label="Scenario snapshot">
                <h3>Scenario snapshot</h3>
                <div className="scenario-brief">
                  <FileJson size={16} />
                  <span>
                    <strong>{detailsScenario?.name ?? details.config.scenarioId}</strong>
                    <small>{detailsScenario?.committee ?? '—'} · {detailsScenario?.agenda ?? '—'} · {detailsScenario?.delegates ?? details.config.rosterSize} delegates</small>
                  </span>
                </div>
              </section>
              <section className="insp-section" aria-label="Run facts">
                <h3>Run</h3>
                <DefRows rows={detailsRows} />
              </section>
              <section className="insp-section" aria-label="Resolved configuration">
                <h3>Resolved configuration</h3>
                <DefRows rows={configRows} />
              </section>
              <section className="insp-section" aria-label="Audit state">
                <h3>Audit state</h3>
                <DefRows rows={[
                  { dt: 'Integrity', dd: detailsIntegrity?.ok === undefined ? 'Checking…' : detailsIntegrity.ok ? 'Verified' : 'Check failed' },
                  { dt: 'Checks', dd: detailsIntegrity ? `${Object.values(detailsIntegrity.checks).filter(Boolean).length} of ${Object.keys(detailsIntegrity.checks).length} passed` : '—' },
                  { dt: 'Export files', dd: `${detailsArtifacts?.length ?? 0} artifact${(detailsArtifacts?.length ?? 0) === 1 ? '' : 's'}` },
                  ...(details.status === 'failed' ? [{ dt: 'Resume', dd: 'The run failed. Resume it to return to the last safe step.' }] : details.status === 'completed' ? [{ dt: 'Resume', dd: 'The run is complete; it cannot be resumed.' }] : [{ dt: 'Resume', dd: 'The run is ready for the next observer command.' }]),
                ]} />
                {detailsArtifacts && detailsArtifacts.length > 0 ? (
                  <div className="call-row__body" style={{ padding: 0, marginTop: 8 }}>
                    {detailsArtifacts.map((artifact) => (
                      <div className="tool-row" key={artifact.id}>
                        <div className="tool-row__head"><Download size={13} /><b className="mono">{artifact.path}</b><span className="tool-status">{compactId(artifact.contentHash)}</span></div>
                        <small className="tabular" style={{ color: 'var(--text-tertiary)' }}>{formatDate(artifact.createdAt)}</small>
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            </div>
            <div className="create-sheet__footer">
              <button type="button" className="btn" onClick={() => onOpen(details)}>Open workspace</button>
              <button type="button" className="btn btn--primary" onClick={() => { setDetails(undefined); onExport(details); }}><Download size={15} />Export trace</button>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
