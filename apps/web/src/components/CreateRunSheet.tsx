import { ArrowLeft, ArrowRight, Dices, FileText, Handshake, MessageCircleMore, Play, Settings2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { DocumentTemplateView, DraftSettings, RuntimeSettings, ScenarioSummary } from '../types.js';
import { SectionHeader, SideSheet, StatusIndicator } from './primitives.js';
import { RunStartReview } from './RunStartReview.js';
import { Switch } from './ui/checkbox.js';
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
  onCreate: () => void;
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
export function CreateRunSheet({ open, onClose, scenarios, scenarioId, seed, mode, mockProfile, documentTemplates, documentTemplateIds, templateWarnings, draft, providerReady, pending, error, onScenario, onSeed, onMode, onMockProfile, onDocumentTemplate, onMessaging, onDiplomacy, onLimit, onCreate, onSettings }: CreateRunSheetProps) {
  const [step, setStep] = useState<'configure' | 'review'>('configure');
  const selectedScenario = scenarios.find((item) => item.id === scenarioId);
  const scenarioOk = scenarios.some((item) => item.id === scenarioId);
  const seedOk = seed.length <= 128 && !SEED_CONTROL_RE.test(seed);
  const providerBlocked = mode === 'provider' && providerReady === false;
  const templatesOk = (['position_paper', 'working_paper', 'draft_resolution'] as const).every((type) => documentTemplates.some((item) => item.id === documentTemplateIds[type] && item.documentType === type));
  const invalid = !scenarioOk || !seedOk || providerBlocked || !templatesOk;
  const effectiveSeed = seed.trim() || selectedScenario?.defaultSeed || '';

  useEffect(() => { setStep('configure'); }, [open, scenarioId]);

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
            <button type="button" className="btn btn--primary" onClick={onCreate} disabled={invalid || pending}><Play size={16} />{pending ? 'Starting…' : 'Start preparation'}</button>
          )}
        </>
      }
    >
      {step === 'review' && selectedScenario ? (
        <RunStartReview scenario={selectedScenario} seed={effectiveSeed} mode={mode} mockProfile={mockProfile} draft={draft} documentTemplates={documentTemplates} documentTemplateIds={documentTemplateIds} templateWarnings={templateWarnings} />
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
      </div>}
    </SideSheet>
  );
}
