import { Fragment, useRef } from 'react';
import { AlertTriangle, Check, Radio, RotateCcw, Save, X } from 'lucide-react';
import { DefinitionList, PageHeader, Section, StatusIndicator, Surface } from './primitives.js';
import type { DraftSettings, Limits, ProviderConfig, RuntimeSettings } from '../types.js';
import '../styles/settings.css';

export type SettingsPageProps = {
  settings?: RuntimeSettings | undefined;
  draft: DraftSettings;
  notice?: string | undefined;
  probeResult?: Record<string, unknown> | undefined;
  pending?: string | undefined;
  onProvider: (name: keyof ProviderConfig, value: string | number) => void;
  onLimit: (name: keyof Limits, value: number) => void;
  onSave: () => void;
  onReset: () => void;
  onProbe: () => void;
};

const REASONING_OPTIONS = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

type LimitField = {
  key: keyof Limits;
  label: string;
  unit?: string;
  min: number;
  max: number;
  helper: string;
};

type LimitGroup = { id: string; label: string; fields: LimitField[] };

const LIMIT_GROUPS: LimitGroup[] = [
  {
    id: 'continuations',
    label: 'Continuations',
    fields: [
      { key: 'preparationContinuations', label: 'Preparation continuations', min: 0, max: 64, helper: 'Extra turns taken before the session opens.' },
      { key: 'conferenceContinuations', label: 'Conference continuations', min: 1, max: 32, helper: 'Extra speaker turns allowed within a caucus block.' },
    ],
  },
  {
    id: 'source-reads',
    label: 'Source reads',
    fields: [
      { key: 'sourceReads', label: 'Source reads', min: 0, max: 64, helper: 'Documents each delegate may read per step.' },
    ],
  },
  {
    id: 'memory-limits',
    label: 'Memory limits',
    fields: [
      { key: 'bankCodePoints', label: 'Research bank', unit: 'code points', min: 1, max: 64000, helper: 'Budget for research material stored per delegate.' },
      { key: 'notebookCodePoints', label: 'Conference notebook', unit: 'code points', min: 1, max: 32000, helper: "Budget for each delegate's live notes." },
    ],
  },
  {
    id: 'speech-constraints',
    label: 'Speech constraints',
    fields: [
      { key: 'speechRate', label: 'Speech rate', unit: 'words per minute', min: 1, max: 400, helper: 'Target speech pacing used for transcript output.' },
    ],
  },
];

function TextField({ label, value, wide, onChange, ariaLabel }: { label: string; value: string; wide?: boolean; onChange: (value: string) => void; ariaLabel?: string }) {
  return (
    <label className={`field settings-field${wide ? ' field--wide' : ''}`}>
      <span className="settings-field__label">{label}</span>
      <input value={value} aria-label={ariaLabel ?? label} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

function SelectField({ label, value, options, onChange, ariaLabel }: { label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void; ariaLabel?: string }) {
  return (
    <label className="field settings-field">
      <span className="settings-field__label">{label}</span>
      <select value={value} aria-label={ariaLabel ?? label} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </label>
  );
}

function NumericField({ label, value, min, max, unit, onChange, ariaLabel }: { label: string; value: number; min: number; max: number; unit: string; onChange: (value: number) => void; ariaLabel?: string }) {
  const displayValue = Number.isFinite(value) ? value : 0;
  return (
    <label className="field settings-field">
      <span className="settings-field__label">{label}</span>
      <span className="settings-field__control">
        <input type="number" min={min} max={max} value={displayValue} aria-label={ariaLabel ?? label} onChange={(event) => onChange(Number(event.target.value))} />
        <span className="settings-field__unit">{unit}</span>
      </span>
      <span className="settings-field__meta">Range {min}&ndash;{max}</span>
    </label>
  );
}

function LimitFieldRow({ field, value, onChange }: { field: LimitField; value: number; onChange: (name: keyof Limits, value: number) => void }) {
  const outOfRange = !Number.isFinite(value) || value < field.min || value > field.max;
  const displayValue = Number.isFinite(value) ? value : 0;
  return (
    <label className="field settings-field">
      <span className="settings-field__label">{field.label}</span>
      <span className="settings-field__control">
        <input
          type="number"
          min={field.min}
          max={field.max}
          value={displayValue}
          aria-invalid={outOfRange}
          onChange={(event) => onChange(field.key, Number(event.target.value))}
        />
        {field.unit ? <span className="settings-field__unit">{field.unit}</span> : null}
      </span>
      <span className="settings-field__meta">Range {field.min}&ndash;{field.max}</span>
      <span className="settings-field__helper">{field.helper}</span>
      {outOfRange ? <span className="settings-field__error">Between {field.min} and {field.max} required.</span> : null}
    </label>
  );
}

function ProbeRow({ ok, label }: { ok: boolean; label: string }) {
  return (
    <div className={`settings-probe__row${ok ? ' is-ok' : ' is-bad'}`}>
      {ok ? <Check size={14} /> : <X size={14} />}
      <span>{label}</span>
    </div>
  );
}

export function SettingsPage({ settings, draft, notice, probeResult, pending, onProvider, onLimit, onSave, onReset, onProbe }: SettingsPageProps) {
  const configured = settings?.provider.apiKeyConfigured;

  const snapshotRef = useRef<string>(JSON.stringify(draft));
  const dirty = JSON.stringify(draft) !== snapshotRef.current;

  const handleSave = () => {
    onSave();
    snapshotRef.current = JSON.stringify(draft);
  };

  const providerProbe = probeResult ? (
    <div className="settings-probe" role="status" aria-label="Connection probe results">
      <ProbeRow ok={probeResult.basicResponse === true} label="Basic response" />
      <ProbeRow ok={probeResult.toolCall === true} label="Tool calls" />
      <ProbeRow ok={probeResult.strictSchema === true} label="Strict schema" />
    </div>
  ) : null;

  return (
    <section className="settings-page" aria-labelledby="settings-title">
      <PageHeader
        eyebrow="Runtime and defaults"
        title="Settings"
        description="Defaults apply to newly created runs. Existing runs retain their saved configuration."
      />

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          <a href="#provider-settings">Provider</a>
          <a href="#simulation-settings">Simulation limits</a>
          <a href="#runtime-settings">Runtime</a>
        </nav>

        <div className="settings-form" aria-label="Settings form">
          <section id="provider-settings" className="settings-section">
            <Section
              title="Provider"
              description="Connection and model defaults for provider-backed runs."
              trailing={
                <button type="button" className="btn" onClick={onProbe} disabled={pending === 'probe' || !configured}>
                  <Radio size={14} />{pending === 'probe' ? 'Testing\u2026' : 'Test connection'}
                </button>
              }
            >
              {configured === false ? (
                <div className="settings-banner settings-banner--warning" role="status">
                  <AlertTriangle size={16} />
                  <div>
                    <strong>Provider key unavailable</strong>
                    <p>Provider runs cannot start until the API process has the required credential.</p>
                  </div>
                </div>
              ) : null}

              <div className="field-grid settings-provider-grid">
                <TextField label="Endpoint" wide value={draft.provider.endpoint} onChange={(value) => onProvider('endpoint', value)} ariaLabel="Provider endpoint" />
                <TextField label="Model" value={draft.provider.model} onChange={(value) => onProvider('model', value)} ariaLabel="Provider model" />
                <SelectField label="Reasoning" value={draft.provider.reasoningEffort} options={REASONING_OPTIONS} onChange={(value) => onProvider('reasoningEffort', value)} ariaLabel="Reasoning effort" />
                <NumericField label="Call timeout" value={draft.provider.timeoutSeconds} min={1} max={600} unit="seconds" onChange={(value) => onProvider('timeoutSeconds', value)} ariaLabel="Provider timeout seconds" />
                <NumericField label="Opportunity timeout" value={draft.provider.opportunityTimeoutSeconds} min={1} max={3600} unit="seconds" onChange={(value) => onProvider('opportunityTimeoutSeconds', value)} ariaLabel="Opportunity timeout seconds" />
                <NumericField label="Concurrency" value={draft.provider.concurrency} min={1} max={50} unit="parallel calls" onChange={(value) => onProvider('concurrency', value)} ariaLabel="Provider concurrency" />
              </div>

              {providerProbe}
            </Section>
          </section>

          <section id="simulation-settings" className="settings-section">
            <Section title="Simulation limits" description="Per-run execution bounds stored with each new run.">
              <div className="field-grid settings-limits-grid">
                {LIMIT_GROUPS.map((group) => (
                  <Fragment key={group.id}>
                    <h4 className="settings-limits__group" aria-hidden="true">{group.label}</h4>
                    {group.fields.map((field) => (
                      <LimitFieldRow key={field.key} field={field} value={draft.limits[field.key]} onChange={onLimit} />
                    ))}
                  </Fragment>
                ))}
              </div>
            </Section>
          </section>

          <section id="runtime-settings" className="settings-section">
            <Section title="Runtime" description="Read-only values reported by the API server process.">
              <Surface className="settings-runtime">
                <DefinitionList
                  items={[
                    { term: 'API address', detail: settings ? `${settings.runtime.host}:${settings.runtime.port}` : '\u2014', mono: true },
                    { term: 'Provider adapter', detail: settings?.provider.id ?? '\u2014', mono: true },
                    { term: 'Credential status', detail: configured ? 'Environment variable ready' : 'Credential missing in API process' },
                    { term: 'Endpoint origin', detail: settings?.provider.endpoint ?? '\u2014', mono: true },
                  ]}
                />
                <div className="settings-runtime__note">
                  {configured ? (
                    <StatusIndicator tone="success" label="Provider ready" />
                  ) : (
                    <StatusIndicator tone="warning" label="Restart required" detail="The API process needs the required credential before provider runs can start." />
                  )}
                </div>
              </Surface>
            </Section>
          </section>

          <div className="settings-savebar" role="region" aria-label="Save settings">
            <div className="settings-savebar__status">
              {!dirty && notice ? (
                <span className="settings-savebar__notice" role="status"><Check size={14} />{notice}</span>
              ) : dirty ? (
                <span className="settings-savebar__dirty">Unsaved changes</span>
              ) : (
                <span className="settings-savebar__clean">All changes apply to future runs only.</span>
              )}
            </div>
            <div className="settings-savebar__actions">
              <button type="button" className="btn" onClick={onReset} disabled={!dirty}><RotateCcw size={14} />Discard</button>
              <button type="button" className="btn btn--primary" onClick={handleSave} disabled={!dirty}><Save size={14} />Save defaults</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
