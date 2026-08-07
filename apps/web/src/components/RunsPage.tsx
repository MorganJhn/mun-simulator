import { useQueries } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Copy, Database, Download, MoreHorizontal, Plus, Search } from 'lucide-react';
import { compactId, copyText, formatDate, request, title } from '../lib.js';
import { phaseLabel, statusTone } from '../present.js';
import type { ExportArtifact, IntegrityReport, Run, ScenarioSummary } from '../types.js';
import { Badge, DataTable, EmptyState, Menu, PageHeader, SkeletonRows, StatusIndicator, Toolbar } from './primitives.js';
import type { TableColumn } from './primitives.js';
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

/** Filtered + sorted registry rows, backed by per-run integrity and export queries (§8.1-8.3). */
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
      // §audit PERF-09: fast per-run health — deep integrity is on-demand only.
      queryFn: () => request<IntegrityReport>(`/api/v2/runs/${run.id}/health`),
    })),
  });
  const exportQueries = useQueries({
    queries: runs.map((run) => ({
      queryKey: ['exports', run.id],
      queryFn: () => request<ExportArtifact[]>(`/api/v1/runs/${run.id}/exports`),
    })),
  });

  const anyFilterActive = query.trim() !== '' || status !== 'all' || mode !== 'all' || scenarioId !== 'all' || sort !== 'updated-desc';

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
    setSort('updated-desc');
  };

  const detailsIndex = details ? runs.findIndex((run) => run.id === details.id) : -1;
  const detailsScenario = details ? scenarios.find((item) => item.id === details.config.scenarioId) : undefined;
  const detailsIntegrity = detailsIndex >= 0 ? integrityQueries[detailsIndex]?.data : undefined;
  const detailsExports = detailsIndex >= 0 ? exportQueries[detailsIndex]?.data : undefined;

  const columns: TableColumn<Run>[] = [
    {
      key: 'run',
      header: 'Run',
      width: 'minmax(220px, 1.4fr)',
      render: (run) => (
        <div className="run-cell">
          <span className="run-cell__name" title={runDisplayName(run, scenarios)}>{runDisplayName(run, scenarios)}</span>
          <span className="run-cell__id">
            <code title={run.id}>{compactId(run.id)}</code>
            <span className="run-cell__meta">{run.config.rosterSize} delegates</span>
          </span>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: '96px',
      render: (run) => <StatusIndicator tone={statusTone(run.status)} label={title(run.status)} />,
    },
    {
      key: 'phase',
      header: 'Phase',
      width: 'minmax(140px, 1fr)',
      render: (run) => <span className="run-phase" title={run.phase}>{phaseLabel(run.phase)}</span>,
    },
    {
      key: 'mode',
      header: 'Mode · model',
      width: 'minmax(180px, 1.1fr)',
      render: (run) => (
        <span className="run-mode">
          <Badge kind={run.mode}>{run.mode === 'provider' ? 'Provider' : 'Mock'}</Badge>
          <code className="run-mode__model">{run.config.provider.model}</code>
        </span>
      ),
    },
    {
      key: 'step',
      header: 'Step',
      width: '64px',
      align: 'right',
      hide: 'md',
      render: (run) => <span className="run-step">{run.stepSeq}</span>,
    },
    {
      key: 'updated',
      header: 'Updated',
      width: '132px',
      render: (run) => <time className="run-updated" dateTime={run.updatedAt} title={run.updatedAt}>{formatDate(run.updatedAt)}</time>,
    },
    {
      key: 'integrity',
      header: 'Integrity',
      width: '104px',
      hide: 'lg',
      render: (run) => {
        const integrity = integrityQueries[runs.indexOf(run)]?.data;
        const artifacts = exportQueries[runs.indexOf(run)]?.data;
        return (
          <span className="run-integrity">
            {integrity ? (
              <StatusIndicator tone={integrity.ok ? 'success' : 'danger'} label={integrity.ok ? 'OK' : 'Failed'} />
            ) : (
              <StatusIndicator tone="neutral" label="Checking" />
            )}
            <span className="run-integrity__exports">{artifacts?.length ?? 0} exports</span>
          </span>
        );
      },
    },
    {
      key: 'action',
      header: <span className="sr-only">Action</span>,
      width: '104px',
      render: (run) => {
        const resumable = run.status === 'paused' || run.status === 'failed';
        return (
          <span className="run-actions" onClick={(event) => event.stopPropagation()}>
            <button type="button" className="btn btn--sm" onClick={() => (resumable ? onResume(run) : onOpen(run))}>
              {resumable ? 'Resume' : 'Open'}
            </button>
          </span>
        );
      },
    },
    {
      key: 'more',
      header: <span className="sr-only">More</span>,
      width: '36px',
      render: (run) => (
        <span className="run-more" onClick={(event) => event.stopPropagation()}>
          <Menu
            label=""
            align="right"
            icon={<><span className="sr-only">More actions</span><MoreHorizontal size={15} /></>}
            items={[
              { label: 'Details', icon: <Database size={14} />, onClick: () => setDetails(run) },
              { label: 'Copy run ID', icon: <Copy size={14} />, onClick: () => void copyText(run.id).catch(() => undefined) },
              { label: 'Export trace', icon: <Download size={14} />, onClick: () => onExport(run) },
            ]}
          />
        </span>
      ),
    },
  ];

  return (
    <section className="runs-page">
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
        <select id="runs-status" className="runs-select runs-select--status" value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Status">
          <option value="all">All statuses</option>
          {RUN_STATUSES.map((item) => (
            <option key={item} value={item}>{title(item)}</option>
          ))}
        </select>
        <label className="sr-only" htmlFor="runs-mode">Mode</label>
        <select id="runs-mode" className="runs-select runs-select--mode" value={mode} onChange={(event) => setMode(event.target.value as 'all' | 'mock' | 'provider')} aria-label="Mode">
          <option value="all">All modes</option>
          <option value="mock">Mock</option>
          <option value="provider">Provider</option>
        </select>
        <label className="sr-only" htmlFor="runs-scenario">Scenario</label>
        <select id="runs-scenario" className="runs-select runs-select--scenario" value={scenarioId} onChange={(event) => setScenarioId(event.target.value)} aria-label="Scenario">
          <option value="all">All scenarios</option>
          {scenarios.map((scenario) => (
            <option key={scenario.id} value={scenario.id}>{scenario.name}</option>
          ))}
        </select>
        <label className="sr-only" htmlFor="runs-sort">Sort</label>
        <select id="runs-sort" className="runs-select runs-select--sort" value={sort} onChange={(event) => setSort(event.target.value as SortKey)} aria-label="Sort">
          {SORT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        {anyFilterActive ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={clearFilters}>
            Clear filters
          </button>
        ) : null}
      </Toolbar>

      {runsLoading ? (
        <div className="runs-table">
          <div className="data-table-wrap runs-skeleton">
            <SkeletonRows rows={6} />
          </div>
        </div>
      ) : runs.length === 0 ? (
        <div className="runs-table runs-empty">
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
        <div className="runs-table runs-empty">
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
        <div className="runs-table">
          <DataTable
            columns={columns}
            rows={visible}
            rowKey={(run) => run.id}
            onRowClick={(run) => setDetails(run)}
          />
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
