import { ArrowLeft, ArrowRight, Dices, FileText, Handshake, MessageCircleMore, Play, Settings2, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { DocumentTemplateView, DraftSettings, RuntimeSettings, ScenarioSummary, SourceSearchRunConfig } from '../types.js';
import { SectionHeader, SideSheet, StatusIndicator } from './primitives.js';
import { RunStartReview } from './RunStartReview.js';
import { Switch } from './ui/checkbox.js';
import { useModelCatalog } from '../api/catalog-queries.js';
import { useSourceIndexStatus, useScheduleSourceIndex } from '../api/source-index-queries.js';
import { SourceIndexPreflightDialog } from './SourceIndexPreflightDialog.js';
import '../styles/runs.css';

export type CreateRunSheetProps = {
  open: boolean;
  onClose: () => void;
  scenarios: ScenarioSummary[];
  scenarioId: string;
  seed: string;
  mode: 'mock' | 'provider';
  mockProfile: 'happy_path' | 'no_action' | 'fault_injection';
  documentTemplates: DocumentTemplateView[];
  documentTemplateIds: Record<'position_paper' | 'working_paper' | 'draft_resolution', string>;
  templateWarnings: string[];
  draft: DraftSettings;
  providerReady?: boolean | undefined;
  runtime?: RuntimeSettings | undefined;
  pending: boolean;
  error?: string | undefined;
  onScenario: (value: string) => void;
  onSeed: (value: string) => void;
  onMode: (value: 'mock' | 'provider') => void;
  onMockProfile: (value: 'happy_path' | 'no_action' | 'fault_injection') => void;
  onDocumentTemplate: (type: 'position_paper' | 'working_paper' | 'draft_resolution', templateId: string) => void;
  onMessaging: (patch: Partial<DraftSettings['messaging']>) => void;
  onDiplomacy: (patch: Partial<DraftSettings['diplomacy']>) => void;
  onLimit: (name: keyof DraftSettings['limits'], value: number) => void;
  onCreate: (overrides?: { delegateModels?: Record<string, string>; roleModels?: { chair?: string; monitor?: string }; monitorMode?: string; sourceSearch?: SourceSearchRunConfig }) => void;
  onSettings: () => void;
};

const MOCK_PROFILES: Array<{ value: 'happy_path' | 'no_action' | 'fault_injection'; label: string; consequence: string }> = [
  { value: 'happy_path', label: 'Happy path', consequence: 'Every delegate completes each requested step without errors.' },
  { value: 'no_action', label: 'No action', consequence: 'Delegates never act: motions and speeches lapse into silence.' },
  { value: 'fault_injection', label: 'Fault injection', consequence: 'Random steps fail or stall to exercise recovery paths.' },
];

const LIMIT_FIELDS: Array<{ key: keyof DraftSettings['limits']; label: string; min: number; max: number }> = [
  { key: 'preparationContinuations', label: 'Preparation continuations', min: 0, max: 64 },
  { key: 'preparationGeneratedTokens', label: 'Preparation generated tokens', min: 1000, max: 1000000 },
  { key: 'sourceReads', label: 'Source reads', min: 0, max: 64 },
  { key: 'bankCodePoints', label: 'Research bank characters', min: 1, max: 64000 },
  { key: 'notebookCodePoints', label: 'Notebook characters', min: 1, max: 32000 },
  { key: 'conferenceContinuations', label: 'Conference continuations', min: 1, max: 32 },
  { key: 'speechRate', label: 'Speech rate (words/min)', min: 1, max: 400 },
];

// Seeds are user-supplied free text; strip ASCII control characters before
// persisting so they cannot smuggle terminal/UI control sequences.
// eslint-disable-next-line no-control-regex
const SEED_CONTROL_RE = /[\u0000-\u001F\u007F]/;

function randomSeed(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const byte of bytes) out += alphabet[byte % alphabet.length] ?? '';
  return out;
}

/** Create-run form in a 560px side sheet (§8.5). */
export function CreateRunSheet({ open, onClose, scenarios, scenarioId, seed, mode, mockProfile, documentTemplates, documentTemplateIds, templateWarnings, draft, providerReady, runtime, pending, error, onScenario, onSeed, onMode, onMockProfile, onDocumentTemplate, onMessaging, onDiplomacy, onLimit, onCreate, onSettings }: CreateRunSheetProps) {
  const [step, setStep] = useState<'configure' | 'review'>('configure');
  const selectedScenario = scenarios.find((item) => item.id === scenarioId);
  const scenarioOk = scenarios.some((item) => item.id === scenarioId);
  const seedOk = seed.length <= 128 && !SEED_CONTROL_RE.test(seed);
  const providerBlocked = mode === 'provider' && providerReady === false;
  const templatesOk = (['position_paper', 'working_paper', 'draft_resolution'] as const).every((type) => documentTemplates.some((item) => item.id === documentTemplateIds[type] && item.documentType === type));
  const invalid = !scenarioOk || !seedOk || providerBlocked || !templatesOk;
  const effectiveSeed = seed.trim() || selectedScenario?.defaultSeed || '';
  const [delegateModels, setDelegateModels] = useState<Record<string, string>>({});
  const [roleModels, setRoleModels] = useState<{ chair?: string; monitor?: string }>({});
  const globalMonitorMode = runtime?.settings.find((s) => s.id === 'monitor.mode')?.value ?? 'deterministic';
  const [monitorMode, setMonitorMode] = useState<string>(globalMonitorMode);

  useEffect(() => {
    setMonitorMode(globalMonitorMode);
  }, [globalMonitorMode]);

  const globalDefaultModel = runtime?.settings.find((s) => s.id === 'model.default')?.value ?? '';
  const globalChairModel = runtime?.settings.find((s) => s.id === 'model.chair')?.value;
  const globalMonitorModel = runtime?.settings.find((s) => s.id === 'model.monitor')?.value;
  const catalogQuery = useModelCatalog();
  const catalogProviders = catalogQuery.data?.providers ?? [];
  const catalogFlat = catalogProviders.flatMap((p) => p.models.map((m) => ({ value: m.id, label: `${p.providerName} — ${m.name} (${m.id})`, providerId: p.providerId })));

  const delegations = selectedScenario?.delegations ?? [];

  // source-index preflight state
  const sourceIndex = useSourceIndexStatus(scenarioId, open && step === 'review');
  const scheduleIndex = useScheduleSourceIndex();
  const [preflightOpen, setPreflightOpen] = useState(false);
  const [startWhenReady, setStartWhenReady] = useState(false);
  const [indexRequestInFlight, setIndexRequestInFlight] = useState(false);
  const [preflightError, setPreflightError] = useState<string | undefined>();

  useEffect(() => { setStep('configure'); }, [open, scenarioId]);

  useEffect(() => {
    setDelegateModels({});
    setRoleModels({});
  }, [scenarioId]);

  useEffect(() => {
    if (!open) {
      setDelegateModels({});
      setRoleModels({});
    }
  }, [open]);

  // clear preflight when sheet closes or scenario changes
  useEffect(() => {
    if (!open) {
      setPreflightOpen(false);
      setStartWhenReady(false);
      setIndexRequestInFlight(false);
      setPreflightError(undefined);
    }
  }, [open]);

  useEffect(() => {
    setPreflightOpen(false);
    setStartWhenReady(false);
    setIndexRequestInFlight(false);
    setPreflightError(undefined);
  }, [scenarioId]);

  // handle indexing failed while waiting
  useEffect(() => {
    if (startWhenReady && !indexRequestInFlight && sourceIndex.data?.state === 'failed') {
      setStartWhenReady(false);
      setPreflightError(sourceIndex.data.error ?? 'Indexing failed.');
    }
  }, [indexRequestInFlight, sourceIndex.data, startWhenReady]);

  // handle schedule mutation error
  useEffect(() => {
    if (scheduleIndex.isError) {
      const msg = scheduleIndex.error instanceof Error ? scheduleIndex.error.message : 'Indexing could not start.';
      setStartWhenReady(false);
      setPreflightError(msg);
    }
  }, [scheduleIndex.isError, scheduleIndex.error]);

  const buildModelOptions = (includeGlobalDefaultLabel = true) => {
    const base = catalogFlat.length ? [...catalogFlat] : [];
    const extras: string[] = [];
    if (globalDefaultModel && !base.some((o) => o.value === globalDefaultModel)) extras.push(globalDefaultModel);
    if (globalChairModel && !base.some((o) => o.value === globalChairModel)) extras.push(globalChairModel);
    if (globalMonitorModel && !base.some((o) => o.value === globalMonitorModel)) extras.push(globalMonitorModel);
    for (const v of Object.values(delegateModels)) if (v && !base.some((o) => o.value === v) && !extras.includes(v)) extras.push(v);
    if (roleModels.chair && !base.some((o) => o.value === roleModels.chair) && !extras.includes(roleModels.chair)) extras.push(roleModels.chair);
    if (roleModels.monitor && !base.some((o) => o.value === roleModels.monitor) && !extras.includes(roleModels.monitor)) extras.push(roleModels.monitor);
    for (const v of extras) base.push({ value: v, label: `${v} (current)`, providerId: '__extra' });
    if (includeGlobalDefaultLabel) {
      return [{ value: '', label: `— Global default (${globalDefaultModel || 'not set'}) —`, providerId: '__global' }, ...base];
    }
    return base;
  };

  const delegateSelectOptions = buildModelOptions(true);
  const roleSelectOptions = buildModelOptions(false);
  const roleSelectOptionsWithDefault = [{ value: '', label: '— Global default —', providerId: '__global' }, ...roleSelectOptions];

  const submitCreate = useCallback((sourceSearch: SourceSearchRunConfig) => {
    const delegatePayload = Object.fromEntries(Object.entries(delegateModels).filter(([, v]) => v && v.trim() !== ''));
    const rolePayload: { chair?: string; monitor?: string } = {};
    if (roleModels.chair && roleModels.chair.trim() !== '') rolePayload.chair = roleModels.chair.trim();
    if (roleModels.monitor && roleModels.monitor.trim() !== '') rolePayload.monitor = roleModels.monitor.trim();
    const hasDelegate = Object.keys(delegatePayload).length > 0;
    const hasRole = Object.keys(rolePayload).length > 0;
    const monitorChanged = monitorMode !== globalMonitorMode;
    if (hasDelegate || hasRole || monitorChanged) {
      onCreate({
        ...(hasDelegate ? { delegateModels: delegatePayload } : {}),
        ...(hasRole ? { roleModels: rolePayload } : {}),
        ...(monitorChanged ? { monitorMode } : {}),
        sourceSearch,
      });
    } else {
      onCreate({ sourceSearch });
    }
  }, [delegateModels, globalMonitorMode, monitorMode, onCreate, roleModels]);

  useEffect(() => {
    if (!startWhenReady || sourceIndex.data?.state !== 'ready') return;
    setStartWhenReady(false);
    setPreflightOpen(false);
    submitCreate({
      mode: 'adaptive_hybrid',
      modelFingerprint: sourceIndex.data.model.fingerprint,
    });
  }, [sourceIndex.data, startWhenReady, submitCreate]);

  const handleCreate = () => {
    if (sourceIndex.data?.state === 'ready') {
      submitCreate({
        mode: 'adaptive_hybrid',
        modelFingerprint: sourceIndex.data.model.fingerprint,
      });
      return;
    }
    setPreflightError(undefined);
    setPreflightOpen(true);
  };

  const handleIndexAndStart = () => {
    setPreflightError(undefined);
    setStartWhenReady(true);
    if (sourceIndex.data?.state !== 'indexing') {
      setIndexRequestInFlight(true);
      scheduleIndex.mutate(scenarioId, { onSettled: () => setIndexRequestInFlight(false) });
    }
  };

  const handleLexicalOnly = () => {
    setStartWhenReady(false);
    setPreflightOpen(false);
    setPreflightError(undefined);
    submitCreate({ mode: 'lexical_only' });
  };

  const handlePreflightCancel = () => {
    setStartWhenReady(false);
    setIndexRequestInFlight(false);
    setPreflightOpen(false);
    setPreflightError(undefined);
  };

  let footerStatus: ReactNode;
  let footerClass = '';
  if (error) {
    footerStatus = <span role="alert">{error}</span>;
    footerClass = ' is-error';
  } else if (invalid) {
    footerStatus = (
      <span role="alert">
        {!scenarioOk ? 'Select a scenario.' : !seedOk ? 'Seed must be 128 characters or fewer, with no control characters.' : providerBlocked ? 'Provider key unavailable — configure it in Settings.' : 'Choose one available template for each document type.'}
      </span>
    );
    footerClass = ' is-error';
  } else {
    footerStatus = <span>Configuration validated</span>;
    footerClass = ' is-ok';
  }

  const waiting = startWhenReady || scheduleIndex.isPending;

  return (
    <SideSheet
      open={open}
      onClose={onClose}
      title={step === 'configure' ? 'Create run' : 'Review run'}
      width={560}
      maxWidth={560}
      footer={
        <>
          <div className={`create-sheet__footer-status${footerClass}`}>{footerStatus}</div>
          {step === 'configure' ? <button type="button" className="btn" onClick={onClose}>Cancel</button> : <button type="button" className="btn" onClick={() => setStep('configure')}><ArrowLeft size={15} />Back</button>}
          {step === 'configure' ? (
            <button type="button" className="btn btn--primary" onClick={() => setStep('review')} disabled={invalid}><ArrowRight size={16} />Review run</button>
          ) : (
            <button type="button" className="btn btn--primary" onClick={handleCreate} disabled={invalid || pending}><Play size={16} />{pending ? 'Starting…' : 'Start preparation'}</button>
          )}
        </>
      }
    >
      {step === 'review' && selectedScenario ? (
        <>
          <RunStartReview scenario={selectedScenario} seed={effectiveSeed} mode={mode} mockProfile={mockProfile} draft={draft} documentTemplates={documentTemplates} documentTemplateIds={documentTemplateIds} templateWarnings={templateWarnings} />
          <section className="create-section" aria-label="Source search" style={{ marginTop: 16 }}>
            <SectionHeader title="Source search" />
            <StatusIndicator
              tone={sourceIndex.data?.state === 'ready' ? 'success' : sourceIndex.data?.state === 'failed' ? 'danger' : 'warning'}
              label={sourceIndex.data?.state === 'ready'
                ? 'Semantic search ready'
                : sourceIndex.data?.state === 'indexing'
                  ? `Indexing ${sourceIndex.data.indexedResources}/${sourceIndex.data.totalResources}`
                  : 'Semantic index needs attention'}
            />
            {sourceIndex.isError ? <small className="create-role-help" role="alert">{sourceIndex.error instanceof Error ? sourceIndex.error.message : 'Could not load index status.'}</small> : null}
            {sourceIndex.data?.state === 'failed' && sourceIndex.data.error ? <small className="create-role-help" role="alert">{sourceIndex.data.error}</small> : null}
          </section>
          <section className="create-section" aria-label="Monitor confirmation" style={{ marginTop: 16 }}>
            <SectionHeader title="Monitor confirmation" detail="Confirm preparation monitor for this run. This updates the global Monitor mode if changed." />
            <div className="create-choices" role="radiogroup" aria-label="Monitor mode confirmation" data-testid="monitor-mode-toggle-review">
              <label className={`radio-row${monitorMode === 'deterministic' ? ' is-selected' : ''}`}>
                <input className="radio-row__input" type="radio" name="monitor-mode-review" value="deterministic" checked={monitorMode === 'deterministic'} onChange={() => setMonitorMode('deterministic')} data-testid="monitor-mode-deterministic-review" />
                <span className="radio-row__body"><span className="radio-row__title">Deterministic</span><span className="radio-row__desc">Task alternator only</span></span>
              </label>
              <label className={`radio-row${monitorMode === 'llm' ? ' is-selected' : ''}`}>
                <input className="radio-row__input" type="radio" name="monitor-mode-review" value="llm" checked={monitorMode === 'llm'} onChange={() => setMonitorMode('llm')} data-testid="monitor-mode-llm-review" />
                <span className="radio-row__body"><span className="radio-row__title">LLM judge</span><span className="radio-row__desc">At trigger points</span></span>
              </label>
            </div>
            {monitorMode !== globalMonitorMode ? <small className="create-role-help" style={{ color: 'var(--amber-600)' }}>Will update global <code>monitor.mode</code> to <code>{monitorMode}</code> on Start</small> : <small className="create-role-help">Using global <code>{globalMonitorMode}</code></small>}
          </section>
          <SourceIndexPreflightDialog
            open={preflightOpen}
            status={sourceIndex.data}
            waiting={waiting}
            error={preflightError ?? (scheduleIndex.error instanceof Error ? scheduleIndex.error.message : undefined)}
            onIndexAndStart={handleIndexAndStart}
            onLexicalOnly={handleLexicalOnly}
            onCancel={handlePreflightCancel}
          />
        </>
      ) : <div className="create-sections">
        <section className="create-section" aria-label="Scenario">
          <SectionHeader title="Scenario" />
          <label className="field">Scenario
            <select value={scenarioId} onChange={(event) => onScenario(event.target.value)}>
              <option value="" disabled>Select a scenario</option>
              {scenarios.map((scenario) => (
                <option key={scenario.id} value={scenario.id}>{scenario.name}</option>
              ))}
            </select>
          </label>
          {selectedScenario ? (
            <div className="create-scenario">
              <span className="create-scenario__comm">{selectedScenario.committee}</span>
              <span className="create-scenario__meta">{selectedScenario.agenda}</span>
              <span className="create-scenario__meta">{selectedScenario.delegates} delegates</span>
            </div>
          ) : null}
        </section>

        <section className="create-section" aria-label="Execution mode">
          <SectionHeader title="Execution mode" />
          <div className="create-choices" role="radiogroup" aria-label="Execution mode">
            <label className={`radio-row${mode === 'mock' ? ' is-selected' : ''}`}>
              <input className="radio-row__input" type="radio" name="run-mode" checked={mode === 'mock'} onChange={() => onMode('mock')} />
              <span className="radio-row__body">
                <span className="radio-row__title">Deterministic mock</span>
                <span className="radio-row__desc">Scripted delegates; every run with the same seed is reproducible.</span>
              </span>
            </label>
            <label className={`radio-row${mode === 'provider' ? ' is-selected' : ''}`}>
              <input className="radio-row__input" type="radio" name="run-mode" checked={mode === 'provider'} onChange={() => onMode('provider')} />
              <span className="radio-row__body">
                <span className="radio-row__title">Provider</span>
                <span className="radio-row__desc">Live model invocations through the configured API process.</span>
              </span>
            </label>
          </div>
        </section>

        {mode === 'mock' ? (
          <section className="create-section" aria-label="Mock behavior">
            <SectionHeader title="Mock behavior" />
            <div className="create-choices" role="radiogroup" aria-label="Mock behavior">
              {MOCK_PROFILES.map((profile) => (
                <label key={profile.value} className={`radio-row${mockProfile === profile.value ? ' is-selected' : ''}`}>
                  <input className="radio-row__input" type="radio" name="mock-profile" checked={mockProfile === profile.value} onChange={() => onMockProfile(profile.value)} />
                  <span className="radio-row__body">
                    <span className="radio-row__title">{profile.label}</span>
                    <span className="radio-row__desc">{profile.consequence}</span>
                  </span>
                </label>
              ))}
            </div>
          </section>
        ) : (
          <section className="create-section" aria-label="Provider readiness">
            <SectionHeader title="Provider readiness" />
            {providerReady === true ? (
              <StatusIndicator tone="success" label="Provider ready" detail="Live model calls are available." />
            ) : providerReady === false ? (
              <div className="create-provider">
                <StatusIndicator
                  tone="danger"
                  label="Provider key unavailable"
                  detail="Provider runs cannot start until the API process receives the credential."
                />
                <button type="button" className="btn btn--ghost btn--sm" onClick={onSettings}>
                  <Settings2 size={14} />Settings
                </button>
              </div>
            ) : (
              <StatusIndicator tone="neutral" label="Checking provider credentials" />
            )}
          </section>
        )}

        {selectedScenario && delegations.length > 0 ? (
          <section className="create-section" aria-label="Delegate models">
            <SectionHeader title="Delegate models" detail="Override the global delegate model per country. Endpoint and credentials stay global; only the model varies. Clear to use the global default." />
            <div className="create-delegate-models">
              {delegations.map((country) => (
                <div key={country} className="create-delegate-row">
                  <span className="create-delegate-flag" aria-hidden="true">{country.trim().slice(0, 2).toUpperCase()}</span>
                  <span className="create-delegate-country">{country}</span>
                  <select
                    value={delegateModels[country] ?? ''}
                    aria-label={`Model for ${country}`}
                    data-testid={`delegate-model-${country}`}
                    onChange={(e) => {
                      const v = e.target.value;
                      setDelegateModels((prev) => {
                        if (v === '') {
                          const next = { ...prev };
                          delete next[country];
                          return next;
                        }
                        return { ...prev, [country]: v };
                      });
                    }}
                  >
                    <option value="">— Global default ({globalDefaultModel || 'not set'}) —</option>
                    {catalogProviders.map((p) => (
                      <optgroup key={p.providerId} label={p.providerName}>
                        {p.models.map((m) => (
                          <option key={`${p.providerId}:${m.id}`} value={m.id}>{m.name} ({m.id})</option>
                        ))}
                      </optgroup>
                    ))}
                    {delegateSelectOptions.filter((o) => o.providerId === '__extra').map((o) => (
                      <option key={`extra-${country}-${o.value}`} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                  {delegateModels[country] ? (
                    <button type="button" className="btn btn--ghost btn--sm" aria-label={`Clear model for ${country}`} data-testid={`delegate-model-clear-${country}`} onClick={() => setDelegateModels((prev) => { const next = { ...prev }; delete next[country]; return next; })}>
                      <Trash2 size={12} />Clear
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
            {catalogProviders.length === 0 ? <p className="create-role-help" role="note">No authenticated models — authenticate a provider in Settings to populate the model catalog.</p> : null}
            {catalogQuery.isLoading ? <p className="create-role-help">Loading catalog…</p> : null}
          </section>
        ) : null}

        <section className="create-section" aria-label="Seed">
          <SectionHeader title="Seed" />
          <div className="create-seed">
            <label className="field">Seed
              <input aria-label="Seed" value={seed} maxLength={128} aria-invalid={!seedOk} placeholder="Scenario default" onChange={(event) => onSeed(event.target.value)} />
              <small>Up to 128 characters; no control characters. Leave empty to use the scenario default.</small>
            </label>
            <button type="button" className="btn" onClick={() => onSeed(randomSeed())}>
              <Dices size={15} />Generate
            </button>
          </div>
          {!seedOk ? (
            <span className="create-seed__error" role="alert">Seed must be 128 characters or fewer, with no control characters.</span>
          ) : null}
        </section>

        <section className="create-section" aria-label="Document templates">
          <SectionHeader title="Document templates" detail="Selections are snapshotted and cannot change after the run starts." />
          <div className="create-templates__intro"><span><FileText size={17} /></span><div><strong>Agent document contracts</strong><small>Each template guides external agents and controls the print viewer.</small></div></div>
          <div className="create-templates__grid">
            {(['position_paper', 'working_paper', 'draft_resolution'] as const).map((type) => (
              <label key={type} className="field">{type === 'position_paper' ? 'Position paper' : type === 'working_paper' ? 'Working paper' : 'Draft resolution'}
                <select value={documentTemplateIds[type]} onChange={(event) => onDocumentTemplate(type,event.target.value)}>
                  {documentTemplates.filter((item) => item.documentType === type).map((item) => <option key={item.id} value={item.id}>{item.name} · v{item.version}</option>)}
                </select>
              </label>
            ))}
          </div>
        </section>

        <section className="create-section create-messaging" aria-label="Private messaging">
          <SectionHeader title="Private messaging" detail="Scheduled delegate note exchanges during conference." />
          <div className="create-messaging__topline">
            <span className="create-messaging__icon"><MessageCircleMore size={18} /></span>
            <div><strong>Note-passing phase</strong><small>Private notes never enter the public record.</small></div>
            <Switch checked={draft.messaging.enabled} aria-label="Enable note-passing phase" onChange={(event) => onMessaging({ enabled: event.target.checked })} />
          </div>
          {draft.messaging.enabled ? (
            <div className="create-messaging__controls">
              <div className="create-messaging__mode" role="radiogroup" aria-label="Note-passing schedule">
                <button type="button" className={draft.messaging.mode === 'round_robin' ? 'is-active' : ''} aria-pressed={draft.messaging.mode === 'round_robin'} onClick={() => onMessaging({ mode: 'round_robin' })}><strong>Rotate</strong><span>One delegate per interval</span></button>
                <button type="button" className={draft.messaging.mode === 'all_at_interval' ? 'is-active' : ''} aria-pressed={draft.messaging.mode === 'all_at_interval'} onClick={() => onMessaging({ mode: 'all_at_interval' })}><strong>All delegates</strong><span>One shared interval</span></button>
              </div>
              <label className="field create-messaging__interval"><span>Open after</span><span className="create-messaging__number"><input type="number" min={1} max={100} value={draft.messaging.intervalTurns} onChange={(event) => onMessaging({ intervalTurns: Math.max(1, Math.min(100, Number(event.target.value) || 1)) })} /><b>delegate turns</b></span></label>
            </div>
          ) : null}
        </section>

        <section className="create-section create-messaging" aria-label="Backroom diplomacy">
          <SectionHeader title="Backroom diplomacy" detail="Scheduled private coalition work between formal committee turns." />
          <div className="create-messaging__topline">
            <span className="create-messaging__icon"><Handshake size={18} /></span>
            <div><strong>Diplomatic coordination rounds</strong><small>Selected delegates collaborate in private channels.</small></div>
            <Switch checked={draft.diplomacy.enabled} aria-label="Enable backroom diplomacy" onChange={(event) => onDiplomacy({ enabled: event.target.checked })} />
          </div>
          {draft.diplomacy.enabled ? (
            <div className="create-diplomacy__controls">
              <label className="field"><span>Open after</span><span className="create-messaging__number"><input type="number" min={1} max={100} value={draft.diplomacy.intervalTurns} onChange={(event) => onDiplomacy({ intervalTurns: Math.max(1, Math.min(100, Number(event.target.value) || 1)) })} /><b>delegate turns</b></span></label>
              <label className="field"><span>Participants</span><span className="create-messaging__number"><input type="number" min={1} max={50} value={draft.diplomacy.delegatesPerRound} onChange={(event) => onDiplomacy({ delegatesPerRound: Math.max(1, Math.min(50, Number(event.target.value) || 1)) })} /><b>delegates</b></span></label>
            </div>
          ) : null}
        </section>

        <section className="create-section" aria-label="Limits and advanced">
          <details className="create-disclosure">
            <summary className="create-disclosure__summary">
              <span>Limits and advanced</span>
              <span className="create-disclosure__summary--count">
                {draft.limits.speechRate} w/min · {draft.limits.bankCodePoints.toLocaleString()} bank
              </span>
            </summary>
            <div className="create-disclosure__body">
              <div className="create-limit-grid">
                {LIMIT_FIELDS.map((field) => (
                  <label key={field.key} className="field"><span>{field.label}</span><input type="number" min={field.min} max={field.max} value={draft.limits[field.key]} onChange={(event) => onLimit(field.key, Math.max(field.min, Math.min(field.max, Number(event.target.value) || field.min)))} /></label>
                ))}
              </div>
            </div>
          </details>
        </section>

        <section className="create-section" aria-label="Role models">
          <details className="create-disclosure" data-testid="role-models-disclosure">
            <summary className="create-disclosure__summary"><span>Advanced — Role models</span><span className="create-disclosure__summary--count">{roleModels.chair || globalChairModel || 'default'} / {roleModels.monitor || globalMonitorModel || 'default'}</span></summary>
            <div className="create-disclosure__body">
              <p className="create-role-help">Override models for chair and monitor. Defaults come from Settings → Models. Clear to use the global default.</p>
              <div className="create-role-grid">
                <label className="field">
                  <span>Chair model</span>
                  <select value={roleModels.chair ?? ''} aria-label="Chair model" data-testid="role-model-chair" onChange={(e) => {
                    const v = e.target.value;
                    setRoleModels((prev) => v === '' ? (() => { const n = { ...prev }; delete n.chair; return n; })() : { ...prev, chair: v });
                  }}>
                    <option value="">— Global default —</option>
                    {catalogProviders.map((p) => (
                      <optgroup key={p.providerId} label={p.providerName}>
                        {p.models.map((m) => (
                          <option key={`chair-${p.providerId}:${m.id}`} value={m.id}>{m.name} ({m.id})</option>
                        ))}
                      </optgroup>
                    ))}
                    {roleSelectOptionsWithDefault.filter((o) => o.providerId === '__extra').map((o) => (
                      <option key={`chair-extra-${o.value}`} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                  {globalChairModel ? <small>Global: {globalChairModel}</small> : <small>Global: {globalDefaultModel || 'not set'}</small>}
                </label>
                <label className="field">
                  <span>Monitor model</span>
                  <select value={roleModels.monitor ?? ''} aria-label="Monitor model" data-testid="role-model-monitor" onChange={(e) => {
                    const v = e.target.value;
                    setRoleModels((prev) => v === '' ? (() => { const n = { ...prev }; delete n.monitor; return n; })() : { ...prev, monitor: v });
                  }}>
                    <option value="">— Global default —</option>
                    {catalogProviders.map((p) => (
                      <optgroup key={p.providerId} label={p.providerName}>
                        {p.models.map((m) => (
                          <option key={`monitor-${p.providerId}:${m.id}`} value={m.id}>{m.name} ({m.id})</option>
                        ))}
                      </optgroup>
                    ))}
                    {roleSelectOptionsWithDefault.filter((o) => o.providerId === '__extra').map((o) => (
                      <option key={`monitor-extra-${o.value}`} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                  {globalMonitorModel ? <small>Global: {globalMonitorModel}</small> : <small>Global: {globalDefaultModel || 'not set'}</small>}
                </label>
              </div>
              {(roleModels.chair || roleModels.monitor) ? (
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setRoleModels({})}><Trash2 size={12} />Clear role overrides</button>
              ) : null}
            </div>
          </details>
        </section>

        <section className="create-section" aria-label="Monitor mode">
          <SectionHeader title="Monitor" detail="Preparation monitor — deterministic task alternator or LLM judge. Global setting is in Settings → Monitor; this toggle confirms the mode for the run about to start and updates the global if changed." />
          <div className="create-choices" role="radiogroup" aria-label="Monitor mode" data-testid="monitor-mode-toggle">
            <label className={`radio-row${monitorMode === 'deterministic' ? ' is-selected' : ''}`}>
              <input className="radio-row__input" type="radio" name="monitor-mode" value="deterministic" checked={monitorMode === 'deterministic'} onChange={() => setMonitorMode('deterministic')} data-testid="monitor-mode-deterministic" />
              <span className="radio-row__body">
                <span className="radio-row__title">Deterministic</span>
                <span className="radio-row__desc">Built-in priority alternator — no extra LLM cost, reproducible.</span>
              </span>
            </label>
            <label className={`radio-row${monitorMode === 'llm' ? ' is-selected' : ''}`}>
              <input className="radio-row__input" type="radio" name="monitor-mode" value="llm" checked={monitorMode === 'llm'} onChange={() => setMonitorMode('llm')} data-testid="monitor-mode-llm" />
              <span className="radio-row__body">
                <span className="radio-row__title">LLM judge</span>
                <span className="radio-row__desc">Nudges delegates at trigger points (Settings → Monitor). Incurs judge model cost.</span>
              </span>
            </label>
          </div>
          <small className="create-role-help">Global: <code>{globalMonitorMode}</code> {monitorMode !== globalMonitorMode ? <span style={{ color: 'var(--amber-600)' }}>→ will update to <code>{monitorMode}</code> on Start</span> : null} · Triggers: {runtime?.settings.find((s) => s.id === 'monitor.trigger.every-tokens')?.value ?? '0'} tokens / {runtime?.settings.find((s) => s.id === 'monitor.trigger.every-percent')?.value ?? '0'}% · <button type="button" className="btn btn--ghost btn--sm" onClick={onSettings} style={{ padding: 0, height: 'auto' }}>Open Monitor settings</button></small>
        </section>
      </div>}
    </SideSheet>
  );
}
