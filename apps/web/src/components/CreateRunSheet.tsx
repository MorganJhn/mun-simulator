import { AlertTriangle, Check, CheckCircle2, Dices, Plus, RefreshCw, Settings2, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { title } from '../lib.js';
import type { DraftSettings, RuntimeSettings, ScenarioSummary } from '../types.js';
import { DefinitionList, SideSheet } from './primitives.js';
import '../styles/runs.css';

export type CreateRunSheetProps = {
  open: boolean;
  onClose: () => void;
  scenarios: ScenarioSummary[];
  scenarioId: string;
  seed: string;
  mode: 'mock' | 'provider';
  mockProfile: 'happy_path' | 'no_action' | 'fault_injection';
  draft: DraftSettings;
  providerReady?: boolean | undefined;
  runtime?: RuntimeSettings | undefined;
  pending: boolean;
  error?: string | undefined;
  onScenario: (value: string) => void;
  onSeed: (value: string) => void;
  onMode: (value: 'mock' | 'provider') => void;
  onMockProfile: (value: 'happy_path' | 'no_action' | 'fault_injection') => void;
  onCreate: () => void;
  onSettings: () => void;
};

const MOCK_PROFILES: Array<{ value: 'happy_path' | 'no_action' | 'fault_injection'; label: string; consequence: string }> = [
  { value: 'happy_path', label: 'Happy path', consequence: 'Every delegate completes each requested step without errors.' },
  { value: 'no_action', label: 'No action', consequence: 'Delegates never act: motions and speeches lapse into silence.' },
  { value: 'fault_injection', label: 'Fault injection', consequence: 'Random steps fail or stall to exercise recovery paths.' },
];

const SEED_CONTROL_RE = /[\u0000-\u001F\u007F]/;

function randomSeed(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const byte of bytes) out += alphabet[byte % alphabet.length] ?? '';
  return out;
}

function ValidRow({ ok, label, flag, warn }: { ok: boolean; label: string; flag?: string; warn?: boolean }) {
  const cls = warn ? 'is-warn' : ok ? 'is-ok' : 'is-bad';
  const icon = warn ? <RefreshCw size={14} /> : ok ? <Check size={14} /> : <X size={14} />;
  return (
    <div className={`create-valid__row ${cls}`}>
      <span className="create-valid__icon" aria-hidden="true">{icon}</span>
      <span>{label}</span>
      {flag ? <span className="create-valid__flag">{flag}</span> : null}
    </div>
  );
}

/** Numbered create-run form in a 600px side sheet (§15.6). */
export function CreateRunSheet({ open, onClose, scenarios, scenarioId, seed, mode, mockProfile, draft, providerReady, pending, error, onScenario, onSeed, onMode, onMockProfile, onCreate, onSettings }: CreateRunSheetProps) {
  const selectedScenario = scenarios.find((item) => item.id === scenarioId);
  const scenarioOk = scenarios.some((item) => item.id === scenarioId);
  const seedOk = seed.length <= 128 && !SEED_CONTROL_RE.test(seed);
  const providerBlocked = mode === 'provider' && providerReady === false;
  const invalid = !scenarioOk || !seedOk || providerBlocked;

  let footerStatus: ReactNode;
  let footerClass = '';
  if (error) {
    footerStatus = <span role="alert"><AlertTriangle size={14} />{error}</span>;
    footerClass = ' is-error';
  } else if (invalid) {
    footerStatus = (
      <span role="alert"><AlertTriangle size={14} />
        {!scenarioOk ? 'Select a scenario.' : !seedOk ? 'Seed must be 128 characters or fewer, with no control characters.' : 'Provider key unavailable — configure it in Settings.'}
      </span>
    );
    footerClass = ' is-error';
  } else {
    footerStatus = <span><CheckCircle2 size={14} />Configuration validated</span>;
    footerClass = ' is-ok';
  }

  const mockProfileSelected = MOCK_PROFILES.some((profile) => profile.value === mockProfile);

  return (
    <SideSheet
      open={open}
      onClose={onClose}
      title="Create run"
      width={600}
      maxWidth={720}
      footer={
        <>
          <div className={`create-sheet__footer-status${footerClass}`}>{footerStatus}</div>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn--primary" onClick={onCreate} disabled={invalid || pending}>
            <Plus size={16} />{pending ? 'Creating run…' : 'Create run'}
          </button>
        </>
      }
    >
      <div className="create-sections">
        <section className="create-section" aria-label="1. Scenario">
          <div className="create-section__head">
            <h3 className="create-section__title">1. Scenario</h3>
          </div>
          <label className="field">Scenario
            <select value={scenarioId} onChange={(event) => onScenario(event.target.value)}>
              <option value="" disabled>Select a scenario</option>
              {scenarios.map((scenario) => (
                <option key={scenario.id} value={scenario.id}>{scenario.name}</option>
              ))}
            </select>
          </label>
          {selectedScenario ? (
            <div className="surface create-scenario">
              <span className="create-scenario__comm">{selectedScenario.committee}</span>
              <span className="create-scenario__meta">{selectedScenario.agenda}</span>
              <span className="create-scenario__meta">{selectedScenario.delegates} delegates</span>
            </div>
          ) : null}
        </section>

        <section className="create-section" aria-label="2. Execution mode">
          <div className="create-section__head">
            <h3 className="create-section__title">2. Execution mode</h3>
          </div>
          <div className="create-choices" role="radiogroup" aria-label="Execution mode">
            <label className={`create-choice${mode === 'mock' ? ' is-selected' : ''}`}>
              <input type="radio" name="run-mode" checked={mode === 'mock'} onChange={() => onMode('mock')} />
              <span className="create-choice__body">
                <span className="create-choice__title">Deterministic mock</span>
                <span className="create-choice__desc">Scripted delegates; every run with the same seed is reproducible.</span>
              </span>
            </label>
            <label className={`create-choice${mode === 'provider' ? ' is-selected' : ''}`}>
              <input type="radio" name="run-mode" checked={mode === 'provider'} onChange={() => onMode('provider')} />
              <span className="create-choice__body">
                <span className="create-choice__title">Provider</span>
                <span className="create-choice__desc">Live model invocations through the configured API process.</span>
              </span>
            </label>
          </div>
        </section>

        {mode === 'mock' ? (
          <section className="create-section" aria-label="3. Mock behavior">
            <div className="create-section__head">
              <h3 className="create-section__title">3. Mock behavior</h3>
            </div>
            <div className="create-choices" role="radiogroup" aria-label="Mock behavior">
              {MOCK_PROFILES.map((profile) => (
                <label key={profile.value} className={`create-choice${mockProfile === profile.value ? ' is-selected' : ''}`}>
                  <input type="radio" name="mock-profile" checked={mockProfile === profile.value} onChange={() => onMockProfile(profile.value)} />
                  <span className="create-choice__body">
                    <span className="create-choice__title">{profile.label}</span>
                    <span className="create-choice__desc">{profile.consequence}</span>
                  </span>
                </label>
              ))}
            </div>
          </section>
        ) : (
          <section className="create-section" aria-label="4. Provider configuration">
            <div className="create-section__head">
              <h3 className="create-section__title">4. Provider configuration</h3>
              <button type="button" className="btn btn--ghost btn--sm create-inherited__link" onClick={onSettings}>
                <Settings2 size={14} />Settings
              </button>
            </div>
            <div className="create-inherited">
              <DefinitionList
                variant="compact"
                items={[
                  { term: 'Model', detail: draft.provider.model, mono: true },
                  { term: 'Reasoning effort', detail: title(draft.provider.reasoningEffort) },
                  { term: 'Concurrency', detail: `${draft.provider.concurrency} parallel calls`, mono: true },
                  { term: 'Timeout', detail: `${draft.provider.timeoutSeconds}s per call`, mono: true },
                ]}
              />
              <span className="create-inherited__hint">Inherited from the current defaults. Edit them in Settings.</span>
            </div>
            {providerReady === false ? (
              <div className="create-warning" role="alert">
                <AlertTriangle size={16} className="create-warning__icon" aria-hidden="true" />
                <div>
                  <span className="create-warning__title">Provider key unavailable</span>
                  <p>Provider runs cannot start until the API process has the required credential.</p>
                </div>
              </div>
            ) : null}
          </section>
        )}

        <section className="create-section" aria-label="5. Seed">
          <div className="create-section__head">
            <h3 className="create-section__title">5. Seed</h3>
          </div>
          <div className="create-seed">
            <label className="field">Seed
              <input aria-label="Seed" value={seed} maxLength={128} placeholder="Scenario default" onChange={(event) => onSeed(event.target.value)} />
              <small>Up to 128 characters; no control characters. Leave empty to use the scenario default.</small>
            </label>
            <button type="button" className="btn" onClick={() => onSeed(randomSeed())}>
              <Dices size={15} />Generate
            </button>
          </div>
          {!seedOk ? <span className="create-seed__error">Seed must be 128 characters or fewer, with no control characters.</span> : null}
        </section>

        <section className="create-section" aria-label="6. Limits">
          <div className="create-section__head">
            <h3 className="create-section__title">6. Limits</h3>
            <button type="button" className="btn btn--ghost btn--sm create-inherited__link" onClick={onSettings}>
              <Settings2 size={14} />Settings
            </button>
          </div>
          <details className="create-disclosure">
            <summary className="create-disclosure__summary">
              <span>Advanced</span>
              <span className="create-disclosure__summary--count">
                {draft.limits.speechRate} w/min · {draft.limits.bankCodePoints.toLocaleString()} bank
              </span>
            </summary>
            <div className="create-disclosure__body">
              <div className="create-inherited">
                <DefinitionList
                  variant="compact"
                  items={[
                    { term: 'Speech rate', detail: `${draft.limits.speechRate} words per minute`, mono: true },
                    { term: 'Research bank', detail: `${draft.limits.bankCodePoints.toLocaleString()} code points`, mono: true },
                    { term: 'Conference notebook', detail: `${draft.limits.notebookCodePoints.toLocaleString()} code points`, mono: true },
                    { term: 'Preparation continuations', detail: String(draft.limits.preparationContinuations), mono: true },
                    { term: 'Source reads', detail: String(draft.limits.sourceReads), mono: true },
                    { term: 'Conference continuations', detail: String(draft.limits.conferenceContinuations), mono: true },
                  ]}
                />
                <span className="create-inherited__hint">Inherited from the current defaults. Edit them in Settings.</span>
              </div>
            </div>
          </details>
        </section>

        <section className="create-section" aria-label="Validation">
          <div className="create-section__head">
            <h3 className="create-section__title">Validation</h3>
          </div>
          <div className="create-valid">
            <ValidRow ok={scenarioOk} label="Scenario selected" />
            <ValidRow ok={seedOk} label="Seed valid" />
            {mode === 'mock' ? (
              <ValidRow ok={mockProfileSelected} label="Mock profile selected" />
            ) : (
              <ValidRow
                ok={providerReady === true}
                warn={providerReady === undefined}
                label={providerReady === true ? 'Provider ready' : providerReady === false ? 'Provider key missing' : 'Checking provider credentials'}
              />
            )}
          </div>
        </section>
      </div>
    </SideSheet>
  );
}
