import { AlertCircle, Check, CheckCircle2, Gavel, Plus, RefreshCw, Settings2, X } from 'lucide-react';
import { title } from '../lib.js';
import { CloseButton, DefRows } from './primitives.js';
import type { DraftSettings, ScenarioSummary } from '../types.js';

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
  pending: boolean;
  error?: string | undefined;
  onScenario: (value: string) => void;
  onSeed: (value: string) => void;
  onMode: (value: 'mock' | 'provider') => void;
  onMockProfile: (value: 'happy_path' | 'no_action' | 'fault_injection') => void;
  onCreate: () => void;
  onSettings: () => void;
};

export function CreateRunSheet({ open, onClose, scenarios, scenarioId, seed, mode, mockProfile, draft, providerReady, pending, error, onScenario, onSeed, onMode, onMockProfile, onCreate, onSettings }: CreateRunSheetProps) {
  if (!open) return null;
  const selectedScenario = scenarios.find((item) => item.id === scenarioId);
  const providerUnavailable = mode === 'provider' && providerReady === false;
  const scenarioOk = scenarios.some((item) => item.id === scenarioId);
  const seedOk = seed.length <= 128 && !/[\u0000-\u001F\u007F]/.test(seed);
  const formId = 'create-run-form';
  return (
    <>
      <div className="drawer-scrim" role="presentation" onMouseDown={onClose} />
      <section className="drawer create-sheet" role="dialog" aria-modal="true" aria-labelledby="create-run-title">
        <header className="create-sheet__header">
          <h2 id="create-run-title">Create run</h2>
          <CloseButton onClick={onClose} />
        </header>
        <form id={formId} className="create-sheet__body" onSubmit={(event) => { event.preventDefault(); onCreate(); }}>
          <section className="insp-section">
            <h3>1. Scenario</h3>
            <label className="field">Scenario
              <select value={scenarioId} onChange={(event) => onScenario(event.target.value)}>
                {scenarios.length ? scenarios.map((scenario) => <option key={scenario.id} value={scenario.id}>{scenario.name}</option>) : <option value="paros-2024">PAROS 2024</option>}
              </select>
            </label>
            {selectedScenario ? (
              <div className="scenario-brief">
                <Gavel size={16} />
                <span><strong>{selectedScenario.committee}</strong><small>{selectedScenario.agenda} · {selectedScenario.delegates} delegates</small></span>
              </div>
            ) : null}
          </section>
          <section className="insp-section">
            <h3>2. Execution mode</h3>
            <label className="field">Execution
              <select value={mode} onChange={(event) => onMode(event.target.value as 'mock' | 'provider')}>
                <option value="mock">Deterministic mock</option>
                <option value="provider">OpenCode Go provider</option>
              </select>
            </label>
          </section>
          <section className="insp-section">
            <h3>{mode === 'mock' ? '3. Mock behavior' : '3. Provider'}</h3>
            {mode === 'mock' ? (
              <label className="field">Mock behavior
                <select value={mockProfile} onChange={(event) => onMockProfile(event.target.value as 'happy_path' | 'no_action' | 'fault_injection')}>
                  <option value="happy_path">Happy path</option>
                  <option value="no_action">No action</option>
                  <option value="fault_injection">Fault injection</option>
                </select>
              </label>
            ) : (
              <>
                <DefRows rows={[
                  { dt: 'Model', dd: draft.provider.model, mono: true },
                  { dt: 'Reasoning effort', dd: title(draft.provider.reasoningEffort) },
                  { dt: 'Concurrency', dd: `${draft.provider.concurrency} parallel calls`, mono: true },
                  { dt: 'Timeout', dd: `${draft.provider.timeoutSeconds}s per call · ${draft.provider.opportunityTimeoutSeconds}s opportunity`, mono: true },
                ]} />
                <button type="button" className="btn btn--ghost" onClick={onSettings}><Settings2 size={14} />Edit setup</button>
                {providerUnavailable ? <p className="inline-error" role="alert"><AlertCircle size={14} />The API server has no provider key configured.</p> : null}
              </>
            )}
          </section>
          <section className="insp-section">
            <h3>4. Seed</h3>
            <label className="field">Seed
              <input aria-label="Seed" value={seed} maxLength={128} placeholder="Scenario default" onChange={(event) => onSeed(event.target.value)} />
            </label>
          </section>
          <section className="insp-section">
            <h3>5. Limits and advanced</h3>
            <DefRows rows={[
              { dt: 'Preparation continuations', dd: draft.limits.preparationContinuations, mono: true },
              { dt: 'Source reads', dd: draft.limits.sourceReads, mono: true },
              { dt: 'Research bank', dd: `${draft.limits.bankCodePoints.toLocaleString()} code points`, mono: true },
              { dt: 'Conference notebook', dd: `${draft.limits.notebookCodePoints.toLocaleString()} code points`, mono: true },
              { dt: 'Conference continuations', dd: draft.limits.conferenceContinuations, mono: true },
              { dt: 'Speech rate', dd: `${draft.limits.speechRate} words per minute`, mono: true },
            ]} />
            <button type="button" className="btn btn--ghost" onClick={onSettings}><Settings2 size={14} />Edit limits in Settings</button>
          </section>
          <section className="insp-section">
            <h3>6. Validation</h3>
            <div className="validation-summary">
              <div className={`validation-summary__row ${scenarioOk ? 'is-ok' : 'is-bad'}`}>
                {scenarioOk ? <Check size={14} /> : <X size={14} />}
                <span>Scenario selected</span>
              </div>
              <div className={`validation-summary__row ${seedOk ? 'is-ok' : 'is-bad'}`}>
                {seedOk ? <Check size={14} /> : <X size={14} />}
                <span>Seed valid</span>
              </div>
              {mode === 'provider' ? (
                <div className={`validation-summary__row ${providerReady === true ? 'is-ok' : providerReady === false ? 'is-bad' : 'is-warn'}`}>
                  {providerReady === true ? <Check size={14} /> : providerReady === false ? <X size={14} /> : <RefreshCw size={14} />}
                  <span>{providerReady === true ? 'Provider ready' : providerReady === false ? 'Provider key missing' : 'Checking provider credentials'}</span>
                </div>
              ) : null}
            </div>
          </section>
        </form>
        <footer className="create-sheet__footer">
          <div className={`validation-note${error ? ' has-error' : ''}`}>
            {error ? <span role="alert"><AlertCircle size={14} />{error}</span> : <span><CheckCircle2 size={14} />Configuration validated</span>}
          </div>
          <button type="submit" form={formId} className="btn btn--primary" disabled={pending || providerUnavailable}>
            <Plus size={16} />{pending ? 'Creating run…' : 'Create run'}
          </button>
        </footer>
      </section>
    </>
  );
}
