import { useMemo, useRef, useState } from 'react';
import { ArrowRightIcon } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { BooksIcon } from '@phosphor-icons/react/dist/csr/Books';
import { CopyIcon } from '@phosphor-icons/react/dist/csr/Copy';
import { DatabaseIcon } from '@phosphor-icons/react/dist/csr/Database';
import { DotsThreeIcon } from '@phosphor-icons/react/dist/csr/DotsThree';
import { DownloadSimpleIcon } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { FileArrowUpIcon } from '@phosphor-icons/react/dist/csr/FileArrowUp';
import { FilePlusIcon } from '@phosphor-icons/react/dist/csr/FilePlus';
import { FolderOpenIcon } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { MagnifyingGlassIcon } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { PencilLineIcon } from '@phosphor-icons/react/dist/csr/PencilLine';
import { PlayCircleIcon } from '@phosphor-icons/react/dist/csr/PlayCircle';
import { PlayIcon } from '@phosphor-icons/react/dist/csr/Play';
import { PlusIcon } from '@phosphor-icons/react/dist/csr/Plus';
import { LayoutTemplate } from 'lucide-react';
import { compactId, copyText, formatDate, title } from '../lib.js';
import { phaseLabel, statusTone } from '../present.js';
import type { Run, ScenarioEditorDraft, ScenarioSummary } from '../types.js';
import { useRunExportsQueries, useRunHealthQueries } from '../api/runs-queries.js';
import { Badge, DataTable, EmptyState, Menu, PageHeader, SkeletonRows, StatusIndicator, Tip, Toolbar, type TableColumn } from './primitives.js';
import { RunDetailsSheet } from './RunDetailsSheet.js';
import { Button } from './ui/button.js';
import { TemplateManager } from './TemplateManager.js';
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
  onImportScenario: (draft: ScenarioEditorDraft) => void;
  onCreateScenario: () => void;
  onEditScenario: (scenarioId: string) => void;
  onCreateFromScenario: (scenarioId: string) => void;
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
export function RunsPage({ runs, runsLoading, scenarios, onCreate, onOpen, onResume, onExport, onImportScenario, onCreateScenario, onEditScenario, onCreateFromScenario }: RunsPageProps) {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [mode, setMode] = useState<'all' | 'mock' | 'provider'>('all');
  const [scenarioId, setScenarioId] = useState('all');
  const [sort, setSort] = useState<SortKey>('updated-desc');
  const [details, setDetails] = useState<Run | undefined>();
  const [importError, setImportError] = useState<string | undefined>();
  const [templateManagerOpen, setTemplateManagerOpen] = useState(false);
  const importInput = useRef<HTMLInputElement>(null);
  const registry = useRef<HTMLDivElement>(null);

  // §audit PERF-12/PERF-09: per-run fast health and exports come from the
  // runs registry hooks — one shared cache per key family.
  const integrityQueries = useRunHealthQueries(runs);
  const exportQueries = useRunExportsQueries(runs);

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
  const activeRuns = runs.filter((run) => run.status === 'running' || run.status === 'paused').length;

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
      hide: 'md',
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
      hide: 'md',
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
            <Tip label={resumable ? 'Resume run' : 'Open workspace'}>
              <button type="button" className="btn btn--sm btn--icon" aria-label={resumable ? 'Resume run' : 'Open workspace'} onClick={() => (resumable ? onResume(run) : onOpen(run))}>
                {resumable ? <PlayCircleIcon size={16} weight="duotone" /> : <ArrowRightIcon size={15} weight="bold" />}
              </button>
            </Tip>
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
            icon={<><span className="sr-only">More actions</span><DotsThreeIcon size={17} weight="bold" /></>}
            items={[
              { label: 'Details', icon: <DatabaseIcon size={14} />, onClick: () => setDetails(run) },
              { label: 'Copy run ID', icon: <CopyIcon size={14} />, onClick: () => void copyText(run.id).catch(() => undefined) },
              { label: 'Export trace', icon: <DownloadSimpleIcon size={14} />, onClick: () => onExport(run) },
            ]}
          />
        </span>
      ),
    },
  ];

  return (
    <section className="runs-page">
      <header className="start-head">
        <div className="start-head__copy">
          <div className="start-head__eyebrow">Operations desk</div>
          <h1>Simulation library</h1>
          <p>Open a committee run or prepare a new scenario.</p>
        </div>
        <dl className="start-head__stats" aria-label="Library summary">
          <div><dt>Runs</dt><dd>{runs.length}</dd></div>
          <div><dt>Active</dt><dd>{activeRuns}</dd></div>
          <div><dt>Scenarios</dt><dd>{scenarios.length}</dd></div>
        </dl>
      </header>

      <div className="start-actions" aria-label="Start actions">
        <button type="button" className="start-action start-action--primary" onClick={onCreate}>
          <span className="start-action__icon"><PlayIcon size={22} weight="fill" /></span>
          <span className="start-action__copy"><strong>New run</strong><small>Choose a scenario and execution mode.</small></span>
          <ArrowRightIcon size={18} weight="bold" />
        </button>
        <div className="start-actions__secondary">
          <button type="button" className="start-action" onClick={() => registry.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
            <span className="start-action__icon"><FolderOpenIcon size={20} weight="duotone" /></span>
            <span className="start-action__copy"><strong>Load runs</strong><small>{runs.length ? `${runs.length} saved run${runs.length === 1 ? '' : 's'}` : 'No saved runs'}</small></span>
            <ArrowRightIcon size={16} weight="bold" />
          </button>
          <button type="button" className="start-action" onClick={() => importInput.current?.click()}>
            <span className="start-action__icon"><FileArrowUpIcon size={20} weight="duotone" /></span>
            <span className="start-action__copy"><strong>Import scenario</strong><small>Open a .mun-scenario.json file.</small></span>
            <ArrowRightIcon size={16} weight="bold" />
          </button>
          <button type="button" className="start-action" onClick={onCreateScenario}>
            <span className="start-action__icon"><FilePlusIcon size={20} weight="duotone" /></span>
            <span className="start-action__copy"><strong>Create scenario</strong><small>Define a committee from a blank draft.</small></span>
            <ArrowRightIcon size={16} weight="bold" />
          </button>
          <button type="button" className="start-action" onClick={() => setTemplateManagerOpen(true)}>
            <span className="start-action__icon"><LayoutTemplate size={20} /></span>
            <span className="start-action__copy"><strong>Document templates</strong><small>Format the documents agents produce.</small></span>
            <ArrowRightIcon size={16} weight="bold" />
          </button>
        </div>
        <input
          ref={importInput}
          className="sr-only"
          type="file"
          accept=".json,.mun-scenario.json,application/json"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            setImportError(undefined);
            void file.text().then((text) => {
              const parsed = JSON.parse(text) as ScenarioEditorDraft;
              if (parsed.schemaVersion !== 1 || typeof parsed.id !== 'string' || !Array.isArray(parsed.resources)) throw new Error('This file is not a version 1 MUN scenario.');
              onImportScenario(parsed);
            }).catch((error) => setImportError(error instanceof Error ? error.message : 'The scenario file could not open.'));
            event.target.value = '';
          }}
        />
      </div>
      {importError ? <div className="start-import-error" role="alert">{importError}</div> : null}

      <section className="scenario-library" aria-labelledby="scenario-library-title">
        <div className="start-section-head">
          <div><span>Scenario library</span><h2 id="scenario-library-title">Committee definitions</h2></div>
          <Button variant="ghost" size="sm" icon={<PlusIcon size={14} weight="bold" />} onClick={onCreateScenario}>New scenario</Button>
        </div>
        <div className="scenario-library__list">
          {scenarios.map((scenario) => (
            <article key={scenario.id} className="scenario-library__row">
              <span className="scenario-library__glyph"><BooksIcon size={18} weight="duotone" /></span>
              <div className="scenario-library__identity"><strong>{scenario.name}</strong><span>{scenario.committee}</span></div>
              <p>{scenario.agenda}</p>
              <span className="scenario-library__count">{scenario.delegates} delegates</span>
              <Tip label="Edit scenario"><button type="button" className="btn btn--icon btn--sm" aria-label={`Edit ${scenario.name}`} onClick={() => onEditScenario(scenario.id)}><PencilLineIcon size={14} /></button></Tip>
              <Tip label="Create run"><button type="button" className="btn btn--icon btn--sm" aria-label={`Create run from ${scenario.name}`} onClick={() => onCreateFromScenario(scenario.id)}><PlayCircleIcon size={16} weight="duotone" /></button></Tip>
            </article>
          ))}
        </div>
      </section>

      <div ref={registry} id="run-registry" className="run-registry-anchor">
        <PageHeader title="Saved runs" actions={<Button onClick={onCreate} icon={<PlusIcon size={16} weight="bold" />}>New run</Button>} />
      </div>

      <Toolbar>
        <div className="runs-filter">
          <MagnifyingGlassIcon size={15} className="runs-filter__icon" aria-hidden="true" />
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
            icon={<DatabaseIcon size={22} weight="duotone" />}
            title="No runs yet"
            text="Create a run to begin a committee simulation."
            action={
              <button type="button" className="btn btn--primary" onClick={onCreate}>
                <PlusIcon size={16} weight="bold" />Create run
              </button>
            }
          />
        </div>
      ) : visible.length === 0 ? (
        <div className="runs-table runs-empty">
          <EmptyState
            icon={<MagnifyingGlassIcon size={22} />}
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
      {templateManagerOpen ? <TemplateManager open onClose={() => setTemplateManagerOpen(false)} /> : null}
    </section>
  );
}
