import { useQueries } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Copy, Database, Download, MoreHorizontal, Plus, Search } from 'lucide-react';
import { compactId, copyText, formatDate, request, title } from '../lib.js';
import { phaseLabel, statusTone } from '../present.js';
import type { ExportArtifact, IntegrityReport, Run, ScenarioSummary } from '../types.js';
import { Badge, EmptyState, Menu, PageHeader, SkeletonRows, StatusIndicator, Toolbar } from './primitives.js';
import { RunDetailsSheet } from './RunDetailsSheet.js';
import '../styles/runs.css';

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

const RUN_STATUSES = ['paused', 'running', 'completed', 'failed', 'created'] as const;
const SORT_OPTIONS = [
  { value: 'updated-desc', label: 'Updated (newest)' },
  { value: 'updated-asc', label: 'Updated (oldest)' },
  { value: 'created', label: 'Created' },
  { value: 'name', label: 'Name' },
] as const;

type SortKey = (typeof SORT_OPTIONS)[number]['value'];

function runDisplayName(run: Run, scenarios: ScenarioSummary[]): string {
  return scenarios.find((item) => item.id === run.config.scenarioId)?.name ?? title(run.config.scenarioId);
}

/** Filtered + sorted registry rows, backed by per-run integrity and export queries. */
export function RunsPage({ runs, runsLoading, scenarios, onCreate, onOpen, onResume, onExport }: RunsPageProps) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [mode, setMode] = useState<'all' | 'mock' | 'provider'>('all');
  const [scenarioId, setScenarioId] = useState('all');
  const [sort, setSort] = useState<SortKey>('updated-desc');
  const [details, setDetails] = useState<Run | undefined>();

  const integrityQueries = useQueries({
    queries: runs.map((run) => ({
      queryKey: ['integrity', run.id],
      queryFn: () => request<IntegrityReport>(`/api/v1/runs/${run.id}/integrity`),
    })),
  });
  const exportQueries = useQueries({
    queries: runs.map((run) => ({
      queryKey: ['exports', run.id],
      queryFn: () => request<ExportArtifact[]>(`/api/v1/runs/${run.id}/exports`),
    })),
  });

  const anyFilterActive = query.trim() !== '' || status !== 'all' || mode !== 'all' || scenarioId !== 'all';

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const rows = runs.filter((run) => {
      if (needle !== '') {
        const displayName = runDisplayName(run, scenarios).toLowerCase();
        if (!displayName.includes(needle) && !run.id.toLowerCase().includes(needle)) return false;
      }
      if (status !== 'all' && run.status !== status) return false;
      if (mode !== 'all' && run.mode !== mode) return false;
      if (scenarioId !== 'all' && run.config.scenarioId !== scenarioId) return false;
      return true;
    });
    const sorted = [...rows];
    switch (sort) {
      case 'updated-asc':
        sorted.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
        break;
      case 'created':
        sorted.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        break;
      case 'name':
        sorted.sort((a, b) => runDisplayName(a, scenarios).localeCompare(runDisplayName(b, scenarios)));
        break;
      case 'updated-desc':
      default:
        sorted.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        break;
    }
    return sorted;
  }, [runs, scenarios, query, status, mode, scenarioId, sort]);

  const clearFilters = () => {
    setQuery('');
    setStatus('all');
    setMode('all');
    setScenarioId('all');
  };

  const detailsIndex = details ? runs.findIndex((run) => run.id === details.id) : -1;
  const detailsScenario = details ? scenarios.find((item) => item.id === details.config.scenarioId) : undefined;
  const detailsIntegrity = detailsIndex >= 0 ? integrityQueries[detailsIndex]?.data : undefined;
  const detailsExports = detailsIndex >= 0 ? exportQueries[detailsIndex]?.data : undefined;

  return (
    <section className="runs-page" aria-labelledby="runs-title">
      <PageHeader
        eyebrow="Runs"
        title="Runs"
        description="Create a deterministic run or return to a saved record."
        actions={
          <button type="button" className="btn btn--primary" onClick={onCreate}>
            <Plus size={16} />Create run
          </button>
        }
      />

      <Toolbar>
        <div className="runs-filter">
          <Search size={15} className="runs-filter__icon" aria-hidden="true" />
          <input
            className="runs-filter__input"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search name or run id"
            aria-label="Search runs"
          />
        </div>
        <label className="sr-only" htmlFor="runs-status">Status</label>
        <select id="runs-status" className="runs-select" value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Status">
          <option value="all">All statuses</option>
          {RUN_STATUSES.map((item) => (
            <option key={item} value={item}>{title(item)}</option>
          ))}
        </select>
        <label className="sr-only" htmlFor="runs-mode">Mode</label>
        <select id="runs-mode" className="runs-select" value={mode} onChange={(event) => setMode(event.target.value as 'all' | 'mock' | 'provider')} aria-label="Mode">
          <option value="all">All modes</option>
          <option value="mock">Mock</option>
          <option value="provider">Provider</option>
        </select>
        <label className="sr-only" htmlFor="runs-scenario">Scenario</label>
        <select id="runs-scenario" className="runs-select" value={scenarioId} onChange={(event) => setScenarioId(event.target.value)} aria-label="Scenario">
          <option value="all">All scenarios</option>
          {scenarios.map((scenario) => (
            <option key={scenario.id} value={scenario.id}>{scenario.name}</option>
          ))}
        </select>
        <label className="sr-only" htmlFor="runs-sort">Sort</label>
        <select id="runs-sort" className="runs-select" value={sort} onChange={(event) => setSort(event.target.value as SortKey)} aria-label="Sort">
          {SORT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        {anyFilterActive ? (
          <button type="button" className="btn btn--ghost btn--sm runs-toolbar__clear" onClick={clearFilters}>
            Clear filters
          </button>
        ) : null}
      </Toolbar>

      {runsLoading ? (
        <div className="data-table-wrap runs-skeleton">
          <SkeletonRows rows={6} />
        </div>
      ) : runs.length === 0 ? (
        <div className="runs-empty">
          <EmptyState
            icon={<Database size={22} />}
            title="No runs yet"
            text="Create a run to begin a committee simulation."
            action={
              <button type="button" className="btn btn--primary" onClick={onCreate}>
                <Plus size={16} />Create run
              </button>
            }
          />
        </div>
      ) : visible.length === 0 ? (
        <div className="runs-empty">
          <EmptyState
            icon={<Search size={22} />}
            title="No runs match these filters"
            text="Clear filters or search by another run name or ID."
            action={
              <button type="button" className="btn" onClick={clearFilters}>
                Clear filters
              </button>
            }
          />
        </div>
      ) : (
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Status</th>
                <th scope="col">Phase</th>
                <th scope="col">Mode / model</th>
                <th scope="col" className="table-hide-md">Step</th>
                <th scope="col">Updated</th>
                <th scope="col" className="table-hide-lg">Integrity</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {visible.map((run) => {
                const runIndex = runs.indexOf(run);
                const integrity = integrityQueries[runIndex]?.data;
                const artifacts = exportQueries[runIndex]?.data;
                const isResumable = run.status === 'paused' || run.status === 'failed';
                return (
                  <tr key={run.id}>
                    <td>
                      <div className="run-cell">
                        <span className="run-cell__name" title={runDisplayName(run, scenarios)}>{runDisplayName(run, scenarios)}</span>
                        <span className="run-cell__id">
                          <button
                            type="button"
                            className="run-cell__copy"
                            aria-label={`Copy run id ${compactId(run.id)}`}
                            title="Copy run id"
                            onClick={() => void copyText(run.id).catch(() => undefined)}
                          >
                            <Copy size={11} />
                          </button>
                          <code title={run.id}>{compactId(run.id)}</code>
                          <span className="run-cell__meta">· {run.config.rosterSize} delegates</span>
                        </span>
                      </div>
                    </td>
                    <td>
                      <StatusIndicator tone={statusTone(run.status)} label={title(run.status)} />
                    </td>
                    <td>
                      <span className="run-phase" title={run.phase}>{phaseLabel(run.phase)}</span>
                    </td>
                    <td>
                      <span className="run-mode">
                        <Badge kind={run.mode}>{run.mode === 'provider' ? 'Provider' : 'Mock'}</Badge>
                        <code className="run-mode__model">{run.config.provider.model}</code>
                      </span>
                    </td>
                    <td className="table-hide-md"><span className="run-step">{run.stepSeq}</span></td>
                    <td>
                      <time className="run-updated" dateTime={run.updatedAt} title={run.updatedAt}>{formatDate(run.updatedAt)}</time>
                    </td>
                    <td className="table-hide-lg">
                      <span className="run-integrity">
                        {integrity ? (
                          <StatusIndicator tone={integrity.ok ? 'success' : 'danger'} label={integrity.ok ? 'ok' : 'failed'} />
                        ) : (
                          <StatusIndicator tone="neutral" label="checking" />
                        )}
                        <span className="run-integrity__exports">{artifacts?.length ?? 0} exports</span>
                      </span>
                    </td>
                    <td>
                      <span className="run-actions">
                        <button
                          type="button"
                          className={`btn btn--sm${isResumable ? ' btn--primary' : ''}`}
                          onClick={() => (isResumable ? onResume(run) : onOpen(run))}
                        >
                          {isResumable ? 'Resume' : 'Open'}
                        </button>
                        <Menu
                          label=""
                          icon={<><span className="sr-only">More actions</span><MoreHorizontal size={15} /></>}
                          align="right"
                          items={[
                            { label: 'Details', icon: <Database size={14} />, onClick: () => setDetails(run) },
                            { label: 'Export trace', icon: <Download size={14} />, onClick: () => onExport(run) },
                          ]}
                        />
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <RunDetailsSheet
        open={details !== undefined}
        onClose={() => setDetails(undefined)}
        run={details}
        scenario={detailsScenario}
        integrity={detailsIntegrity}
        exports={detailsExports}
        onOpen={onOpen}
        onResume={onResume}
        onExport={onExport}
      />
    </section>
  );
}
