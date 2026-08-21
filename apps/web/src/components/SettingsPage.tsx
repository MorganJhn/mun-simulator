import { Fragment, useEffect, useRef, useState } from 'react';
import { Check, Eye, EyeOff, Radio, RotateCcw, Save, Trash2, X, RefreshCw } from 'lucide-react';
import { DefinitionList, InlineNotice, PageHeader, SectionHeader, StatusIndicator, Tip } from './primitives.js';
import type { CustomProviderMutation, DraftSettings, Limits, ProviderConfig, ProviderModelSummary, ProviderProbeResult, ProviderSummary, RuntimeSettings, SettingView } from '../types.js';
import { Switch } from './ui/checkbox.js';
import { useProviderModels, useReasoningLevels } from '../api/provider-queries.js';
import { useModelCatalog } from '../api/catalog-queries.js';
import '../styles/settings.css';

export type SettingsPageProps = {
  settings?: RuntimeSettings | undefined;
  providers: ProviderSummary[];
  draft: DraftSettings;
  dirty: boolean;
  notice?: string | undefined;
  probeResult?: ProviderProbeResult | Record<string, unknown> | undefined;
  pending?: string | undefined;
  onProvider: (name: keyof ProviderConfig, value: string | number) => void;
  onLimit: (name: keyof Limits, value: number) => void;
  onMessaging: (patch: Partial<DraftSettings['messaging']>) => void;
  onSave: () => void;
  onReset: () => void;
  onProbe: (providerId: string, modelId: string) => void;
  onSaveCredential: (providerId: string, apiKey: string) => void;
  onDeleteCredential: (providerId: string) => void;
  onConfigureCustom: (input: CustomProviderMutation) => void;
  onRefreshModels: (providerId: string) => void;
  onSaveSettingValue: (settingId: string, value: string) => void;
  onClearSettingValue: (settingId: string) => void;
};

/** How long the inline "saved" status stays visible before fading (§13.4). */
const SAVE_NOTICE_MS = 5000;

const NAV_SECTIONS = [
  { id: 'provider-settings', label: 'Provider' },
  { id: 'models-settings', label: 'Models' },
  { id: 'web-search-settings', label: 'Web search' },
  { id: 'simulation-settings', label: 'Simulation limits' },
  { id: 'runtime-settings', label: 'Runtime' },
];

const DEFAULT_SECTION_ID = 'provider-settings';
const LAST_SECTION_ID = 'runtime-settings';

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
      { key: 'preparationGeneratedTokens', label: 'Preparation generated-token budget', unit: 'tokens', min: 1000, max: 1000000, helper: 'Provider-reported generated tokens available to each delegate during preparation.' },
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

function TextField({ label, value, wide, onChange, ariaLabel, testId, readOnly, placeholder }: { label: string; value: string; wide?: boolean; onChange?: (value: string) => void; ariaLabel?: string; testId?: string; readOnly?: boolean; placeholder?: string }) {
  return (
    <label className={`field settings-field${wide ? ' field--wide' : ''}`}>
      <span className="settings-field__label">{label}</span>
      <input value={value} aria-label={ariaLabel ?? label} data-testid={testId} readOnly={readOnly} placeholder={placeholder} onChange={readOnly ? undefined : (event) => onChange?.(event.target.value)} />
    </label>
  );
}

function SelectField({ label, value, options, onChange, ariaLabel, testId }: { label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void; ariaLabel?: string; testId?: string }) {
  return (
    <label className="field settings-field">
      <span className="settings-field__label">{label}</span>
      <select value={value} aria-label={ariaLabel ?? label} data-testid={testId} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </label>
  );
}

function NumericField({ label, value, min, max, unit, onChange, ariaLabel, testId }: { label: string; value: number; min: number; max: number; unit: string; onChange: (value: number) => void; ariaLabel?: string; testId?: string }) {
  const displayValue = Number.isFinite(value) ? value : 0;
  return (
    <label className="field settings-field">
      <span className="settings-field__label">{label}</span>
      <span className="settings-field__control">
        <input type="number" min={min} max={max} value={displayValue} aria-label={ariaLabel ?? label} data-testid={testId} onChange={(event) => onChange(Number(event.target.value))} />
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

/** §settings (first-class): one generic row per registered SettingManifest. */
function SettingRow({ setting, pending, onSave, onClear }: { setting: SettingView; pending: string | undefined; onSave: (settingId: string, value: string) => void; onClear: (settingId: string) => void }) {
  const [input, setInput] = useState('');
  const [visible, setVisible] = useState(false);
  const saving = pending === 'setting';
  const placeholder = setting.source === 'environment'
    ? 'Configured via API process environment — value not shown'
    : setting.source === 'settings'
      ? 'Configured in settings — value not shown'
      : `Enter ${setting.title.toLowerCase()}`;
  return (
    <div className="settings-credential" aria-label={setting.title}>
      <div className="settings-credential__heading">
        <span className="settings-credential__title">{setting.title}</span>
        {setting.source !== 'none' ? (
          <span className={`settings-credential__source is-${setting.source}`}>{setting.source === 'environment' ? 'Environment' : 'Settings'}</span>
        ) : null}
      </div>
      <p className="settings-credential__description">{setting.description}</p>
      <label className="field settings-field settings-field--credential">
        <span className="settings-field__label">{setting.kind === 'secret' ? 'Secret value' : 'Value'}</span>
        <span className="settings-field__control settings-field__control--secret">
          <input
            type={setting.kind === 'secret' && !visible ? 'password' : 'text'}
            value={input}
            autoComplete="off"
            spellCheck={false}
            placeholder={placeholder}
            aria-label={`${setting.title} value`}
            onChange={(event) => setInput(event.target.value)}
          />
          {setting.kind === 'secret' ? (
            <button type="button" className="settings-credential__reveal" aria-label={visible ? 'Hide value' : 'Show value'} onClick={() => setVisible((current) => !current)}>
              {visible ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          ) : null}
        </span>
      </label>
      <div className="settings-credential__actions">
        <button type="button" className="btn" disabled={input.trim() === '' || saving} onClick={() => { onSave(setting.id, input); setInput(''); setVisible(false); }}>
          <Save size={14} />{saving ? 'Saving…' : 'Save value'}
        </button>
        {setting.source === 'settings' ? (
          <button type="button" className="btn" disabled={saving} onClick={() => onClear(setting.id)}>
            <Trash2 size={14} />Remove
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function SettingsPage({ settings, providers, draft, dirty, notice, probeResult, pending, onProvider, onLimit, onMessaging, onSave, onReset, onProbe, onSaveCredential, onDeleteCredential, onConfigureCustom, onRefreshModels, onSaveSettingValue, onClearSettingValue }: SettingsPageProps) {
  const [probeElapsed, setProbeElapsed] = useState(0);
  useEffect(() => {
    if (pending !== 'probe') {
      setProbeElapsed(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => setProbeElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [pending]);

  const settingsRows = (section: string) => (settings?.settings ?? []).filter((setting) => setting.section === section);
  const webSearchSettings = settingsRows('websearch');


  const [activeSection, setActiveSection] = useState<string>(DEFAULT_SECTION_ID);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const noticeTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const scroller = document.querySelector('.route-page') ?? window;
    const onScroll = () => {
      let current = DEFAULT_SECTION_ID;
      for (const item of NAV_SECTIONS) {
        const el = document.getElementById(item.id);
        if (el && el.getBoundingClientRect().top <= 88) current = item.id;
      }
      if (scroller instanceof HTMLElement && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) {
        current = LAST_SECTION_ID;
      }
      setActiveSection((prev) => (prev === current ? prev : current));
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => scroller.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    window.clearTimeout(noticeTimer.current);
    if (!notice || dirty) {
      setNoticeVisible(false);
      return;
    }
    setNoticeVisible(true);
    noticeTimer.current = window.setTimeout(() => setNoticeVisible(false), SAVE_NOTICE_MS);
    return () => window.clearTimeout(noticeTimer.current);
  }, [notice, dirty]);

  // ---- Provider auth: authenticated list + authenticate new ----
  // Derive authenticated vs unauthenticated from provider summaries.
  // Custom provider is handled separately (form always visible).
  const builtinProviders = providers.filter((p) => p.id !== 'custom-openai');
  const authenticated = builtinProviders.filter((p) => p.credential.configured);
  const unauthenticated = builtinProviders.filter((p) => !p.credential.configured);
  const customProvider = providers.find((p) => p.id === 'custom-openai');
  // Catalog for model counts
  const catalogQuery = useModelCatalog();
  const catalogProviders = catalogQuery.data?.providers ?? [];
  const catalogFlat = catalogProviders.flatMap((p) => p.models.map((m) => ({ value: m.id, label: `${p.providerName} — ${m.name} (${m.id})`, providerId: p.providerId })));
  const catalogByProvider = new Map(catalogProviders.map((p) => [p.providerId, p.models]));

  // For invocation defaults we keep a legacy selectedProviderId for reasoning endpoint.
  // Default to draft provider, then first authenticated, then first builtin.
  const selectedProviderId = draft.provider.id ?? settings?.provider.id ?? authenticated[0]?.id ?? builtinProviders[0]?.id ?? 'opencode-go';
  const selectedProvider = providers.find((p) => p.id === selectedProviderId) ?? providers[0];
  const isCustomSelected = selectedProviderId === 'custom-openai';

  // Reasoning for legacy global defaults
  const modelsQuery = useProviderModels(isCustomSelected ? undefined : selectedProviderId);
  const availableModels: ProviderModelSummary[] | undefined = modelsQuery.data;
  const reasoningQuery = useReasoningLevels(isCustomSelected ? undefined : selectedProviderId, draft.provider.model || availableModels?.[0]?.id);
  const reasoningLevels = reasoningQuery.data;
  const reasoningOptions = (reasoningLevels && reasoningLevels.length ? reasoningLevels : (isCustomSelected ? ['off', 'minimal', 'low', 'medium', 'high'] : ['low', 'medium', 'high'])).map((v) => ({ value: v, label: v }));
  if (draft.provider.reasoningEffort && !reasoningOptions.some((o) => o.value === draft.provider.reasoningEffort)) {
    reasoningOptions.unshift({ value: draft.provider.reasoningEffort, label: `${draft.provider.reasoningEffort} (current)` });
  }

  // Authenticate new provider local state
  const [newProviderId, setNewProviderId] = useState<string>(unauthenticated[0]?.id ?? builtinProviders[0]?.id ?? 'openai');
  const [newCredentialInput, setNewCredentialInput] = useState('');
  const [newCredentialVisible, setNewCredentialVisible] = useState(false);
  useEffect(() => {
    // keep dropdown in sync when provider list changes (e.g., after auth)
    if (unauthenticated.length && !unauthenticated.some((p) => p.id === newProviderId)) {
      const next = unauthenticated[0]?.id;
      if (next) setNewProviderId(next);
    }
  }, [unauthenticated, newProviderId]);
  useEffect(() => { setNewCredentialInput(''); setNewCredentialVisible(false); }, [newProviderId]);
  // Per-provider credential update state for authenticated cards
  const [updateInputs, setUpdateInputs] = useState<Record<string, string>>({});
  const [updateVisible, setUpdateVisible] = useState<Record<string, boolean>>({});

  // Per-provider probe ack
  const [probeAckByProvider, setProbeAckByProvider] = useState<Record<string, boolean>>({});


  // Custom provider local state (always visible, not tied to adapter selection)
  const [customBaseUrl, setCustomBaseUrl] = useState(customProvider?.baseUrl ?? 'http://localhost:11434/v1');
  const [customModelId, setCustomModelId] = useState(draft.provider.model || 'llama3.1:8b');
  const [customModelName, setCustomModelName] = useState(draft.provider.model || 'llama3.1:8b');
  const [customProtocol, setCustomProtocol] = useState<CustomProviderMutation['protocol']>('auto');
  const [customApiKey, setCustomApiKey] = useState('');
  const [customApiKeyVisible, setCustomApiKeyVisible] = useState(false);
  useEffect(() => {
    if (customProvider?.baseUrl) setCustomBaseUrl(customProvider.baseUrl);
  }, [customProvider?.baseUrl]);

  const handleSaveNewCredential = () => {
    const key = newCredentialInput.trim();
    if (!key) return;
    onSaveCredential(newProviderId, key);
    setNewCredentialInput('');
    setNewCredentialVisible(false);
  };

  const handleProbeFor = (providerId: string) => {
    const ack = probeAckByProvider[providerId];
    if (!ack) return;
    // pick model to probe: first catalog model for that provider, else draft model, else first available
    const catalogModels = catalogByProvider.get(providerId);
    const probeModelId = catalogModels?.[0]?.id ?? (selectedProviderId === providerId ? draft.provider.model : undefined) ?? availableModels?.[0]?.id ?? '';
    if (!probeModelId) return;
    onProbe(providerId, probeModelId);
  };

  const handleRefreshFor = (providerId: string) => {
    onRefreshModels(providerId);
  };

  const handleSaveCustom = () => {
    const trimmedName = customModelName.trim();
    const input: CustomProviderMutation = {
      baseUrl: customBaseUrl.trim(),
      modelId: customModelId.trim(),
      ...(trimmedName ? { modelName: trimmedName } : {}),
      protocol: customProtocol,
      ...(customApiKey.trim() ? { apiKey: customApiKey.trim() } : {}),
    };
    onConfigureCustom(input);
    onProvider('id', 'custom-openai');
    onProvider('model', input.modelId);
  };

  const isConnectionResult = probeResult !== undefined && probeResult !== null && typeof probeResult === 'object' && 'connected' in (probeResult as Record<string, unknown>);
  const providerProbe = probeResult ? (
    isConnectionResult ? (
      <div className="settings-probe" role="status" aria-label="Connection probe results" data-testid="probe-result">
        <ProbeRow ok={(probeResult as unknown as { connected: boolean }).connected === true} label={(probeResult as unknown as { connected: boolean; endpoint: string; error?: string }).connected ? `Connected to ${(probeResult as unknown as { endpoint: string }).endpoint}` : `Connection failed${(probeResult as unknown as { error?: string }).error ? `: ${(probeResult as unknown as { error?: string }).error}` : ''}`} />
        {Array.isArray((probeResult as unknown as { models: string[] }).models) && (probeResult as unknown as { models: string[] }).models.length ? <ProbeRow ok={true} label={`Models: ${(probeResult as unknown as { models: string[] }).models.slice(0,5).join(', ')}${(probeResult as unknown as { models: string[] }).models.length > 5 ? ` +${(probeResult as unknown as { models: string[] }).models.length - 5} more` : ''}`} /> : <ProbeRow ok={(probeResult as unknown as { connected: boolean }).connected === true} label="No model list advertised" />}
        <ProbeRow ok={true} label={Array.isArray((probeResult as unknown as { reasoningLevels: string[] }).reasoningLevels) && (probeResult as unknown as { reasoningLevels: string[] }).reasoningLevels.length ? `Reasoning: ${(probeResult as unknown as { reasoningLevels: string[] }).reasoningLevels.join(', ')}` : Array.isArray((probeResult as unknown as { reasoningEfforts: string[] }).reasoningEfforts) && (probeResult as unknown as { reasoningEfforts: string[] }).reasoningEfforts.length ? `Reasoning: ${(probeResult as unknown as { reasoningEfforts: string[] }).reasoningEfforts.join(', ')}` : 'No reasoning levels advertised (provider-agnostic)'} />
      </div>
    ) : (
      <div className="settings-probe" role="status" aria-label="Connection probe results" data-testid="probe-result">
        <ProbeRow ok={(probeResult as unknown as { connected?: boolean }).connected === true || (probeResult as ProviderProbeResult).connected === true} label={(probeResult as ProviderProbeResult).connected ? `Connected (${(probeResult as ProviderProbeResult).protocol})` : (probeResult as ProviderProbeResult).error ? `Probe failed: ${(probeResult as ProviderProbeResult).error?.message}` : 'Probe result'} />
        {Array.isArray((probeResult as ProviderProbeResult).models) && (probeResult as ProviderProbeResult).models.length ? <ProbeRow ok={true} label={`Models: ${(probeResult as ProviderProbeResult).models.slice(0,3).map((m) => m.id).join(', ')}${(probeResult as ProviderProbeResult).models.length > 3 ? ` +${(probeResult as ProviderProbeResult).models.length - 3} more` : ''}`} /> : null}
        {Array.isArray((probeResult as ProviderProbeResult).reasoningLevels) && (probeResult as ProviderProbeResult).reasoningLevels.length ? <ProbeRow ok={true} label={`Reasoning: ${(probeResult as ProviderProbeResult).reasoningLevels.join(', ')}`} /> : null}
      </div>
    )
  ) : null;

  // For non-custom, probe requires credential unless keyless custom
  const anyAuthenticated = authenticated.length > 0;

  return (
    <section className="settings-page" aria-labelledby="settings-title">
      <PageHeader
        eyebrow="Runtime and defaults"
        title="Settings"
        description="Defaults apply to newly created runs. Existing runs retain their saved configuration."
      />

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {NAV_SECTIONS.map((item) => (
            <button
              type="button"
              key={item.id}
              className={activeSection === item.id ? 'is-active' : undefined}
              aria-current={activeSection === item.id ? 'true' : undefined}
              onClick={() => {
                setActiveSection(item.id);
                document.getElementById(item.id)?.scrollIntoView({ block: 'start' });
              }}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="settings-form" aria-label="Settings form">
          <section id="provider-settings" className="settings-section">
            <SectionHeader title="Provider" detail="Manage authenticated providers. Authenticating a provider immediately saves its models to the catalog — they appear in Models below without a separate refresh. Refresh re-fetches; Test connection may incur provider charges." />

            {/* Authenticated list */}
            <div className="settings-subsection">
              <h3 className="settings-subsection__title">Authenticated providers</h3>
              <p className="settings-subsection__description">Providers with a saved credential. Their models are in the catalog and available for runs. Remove a credential to de-authenticate — catalog entries remain but are filtered from pickers.</p>
              {authenticated.length === 0 ? (
                <InlineNotice tone="info" title="No authenticated providers">Authenticate a provider below to populate the catalog.</InlineNotice>
              ) : (
                <div className="settings-provider-cards" data-testid="authenticated-list">
                  {authenticated.map((p) => {
                    const models = catalogByProvider.get(p.id) ?? [];
                    const updateKey = updateInputs[p.id] ?? '';
                    const visible = updateVisible[p.id] ?? false;
                    const ack = probeAckByProvider[p.id] ?? false;
                    return (
                      <div key={p.id} className="settings-credential settings-provider-card" aria-label={`Provider ${p.title}`}>
                        <div className="settings-credential__heading">
                          <span className="settings-credential__title">{p.title} <span className="settings-provider-card__id">({p.id})</span></span>
                          <span className={`settings-credential__source is-${p.credential.source}`}>{p.credential.source === 'environment' ? 'Environment' : 'Settings'}</span>
                        </div>
                        <p className="settings-credential__description" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-muted)' }}>{p.baseUrl || '—'}</span>
                          <span>{models.length} model(s) in catalog</span>
                          {p.credential.updatedAt ? <span>Updated {new Date(p.credential.updatedAt).toLocaleDateString()}</span> : null}
                        </p>
                        {models.length ? <p className="settings-credential__description" style={{ fontSize: 12 }}>{models.slice(0, 4).map((m) => m.name).join(', ')}{models.length > 4 ? ` +${models.length - 4} more` : ''}</p> : <p className="settings-credential__description" style={{ fontSize: 12, fontStyle: 'italic' }}>No catalog models yet — refresh to fetch.</p>}
                        <div className="settings-credential__actions" style={{ flexWrap: 'wrap' }}>
                          <button type="button" className="btn" data-testid={`refresh-${p.id}`} onClick={() => handleRefreshFor(p.id)} disabled={pending === 'refresh'}><RefreshCw size={14} />{pending === 'refresh' ? 'Refreshing…' : 'Refresh models'}</button>
                          {p.credential.source === 'settings' ? (
                            <button type="button" className="btn" data-testid={`credential-remove-${p.id}`} disabled={pending === 'credential'} onClick={() => onDeleteCredential(p.id)}><Trash2 size={14} />Remove credential</button>
                          ) : null}
                          <label className="settings-probe-ack" style={{ marginLeft: 8 }}>
                            <input type="checkbox" data-testid={`probe-acknowledge-${p.id}`} checked={ack} onChange={(e) => setProbeAckByProvider((prev) => ({ ...prev, [p.id]: e.target.checked }))} />
                            <span>Charge ack</span>
                          </label>
                          <button type="button" className="btn" data-testid={`probe-${p.id}`} onClick={() => handleProbeFor(p.id)} disabled={pending === 'probe' || !ack}><Radio size={14} />{pending === 'probe' ? `Testing… ${probeElapsed}s` : 'Test connection'}</button>
                        </div>
                        {/* Update credential inline */}
                        <label className="field settings-field settings-field--credential" style={{ marginTop: 8 }}>
                          <span className="settings-field__label">Update API key</span>
                          <span className="settings-field__control settings-field__control--secret">
                            <input
                              type={visible ? 'text' : 'password'}
                              value={updateKey}
                              autoComplete="off"
                              spellCheck={false}
                              placeholder={`New ${p.title} API key`}
                              aria-label={`Update credential for ${p.title}`}
                              data-testid={`credential-input-${p.id}`}
                              onChange={(e) => setUpdateInputs((prev) => ({ ...prev, [p.id]: e.target.value }))}
                            />
                            <button type="button" className="settings-credential__reveal" aria-label={visible ? 'Hide value' : 'Show value'} onClick={() => setUpdateVisible((prev) => ({ ...prev, [p.id]: !prev[p.id] }))}>
                              {visible ? <EyeOff size={15} /> : <Eye size={15} />}
                            </button>
                          </span>
                        </label>
                        <div className="settings-credential__actions">
                          <button type="button" className="btn btn--primary" data-testid={`credential-save-${p.id}`} disabled={updateKey.trim() === '' || pending === 'credential'} onClick={() => { onSaveCredential(p.id, updateKey.trim()); setUpdateInputs((prev) => ({ ...prev, [p.id]: '' })); }}><Save size={14} />{pending === 'credential' ? 'Saving…' : 'Save new key'}</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Authenticate new */}
            <div className="settings-subsection" style={{ marginTop: 24 }}>
              <h3 className="settings-subsection__title">Authenticate new provider</h3>
              {unauthenticated.length === 0 && anyAuthenticated ? (
                <InlineNotice tone="info" title="All installed providers authenticated">Every known provider already has a credential. Add a custom OpenAI-compatible provider below if you need another.</InlineNotice>
              ) : (
                <div className="settings-credential" aria-label="Authenticate provider">
                  <div className="field-grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                    <SelectField label="Provider" value={newProviderId} options={unauthenticated.length ? unauthenticated.map((p) => ({ value: p.id, label: p.title })) : builtinProviders.map((p) => ({ value: p.id, label: p.title }))} onChange={(v) => setNewProviderId(v)} ariaLabel="Provider to authenticate" testId="provider-select" />
                    <label className="field settings-field">
                      <span className="settings-field__label">API key</span>
                      <span className="settings-field__control settings-field__control--secret">
                        <input
                          type={newCredentialVisible ? 'text' : 'password'}
                          value={newCredentialInput}
                          autoComplete="off"
                          spellCheck={false}
                          placeholder={`Enter ${builtinProviders.find((p) => p.id === newProviderId)?.title ?? newProviderId} API key`}
                          aria-label="New provider credential"
                          data-testid="credential-input"
                          onChange={(e) => setNewCredentialInput(e.target.value)}
                        />
                        <button type="button" className="settings-credential__reveal" aria-label={newCredentialVisible ? 'Hide value' : 'Show value'} onClick={() => setNewCredentialVisible((c) => !c)}>
                          {newCredentialVisible ? <EyeOff size={15} /> : <Eye size={15} />}
                        </button>
                      </span>
                    </label>
                  </div>
                  <div className="settings-credential__actions" style={{ marginTop: 8 }}>
                    <button type="button" className="btn btn--primary" data-testid="credential-save" disabled={newCredentialInput.trim() === '' || pending === 'credential'} onClick={handleSaveNewCredential}><Save size={14} />{pending === 'credential' ? 'Authenticating…' : 'Authenticate'}</button>
                    <Tip label="Saves the key and logs models to the catalog. The provider will appear in Authenticated providers immediately."><span className="settings-field__helper">Auth saves models to catalog</span></Tip>
                  </div>
                  {unauthenticated.find((p) => p.id === newProviderId) ? <p className="settings-credential__description">Will authenticate {builtinProviders.find((p) => p.id === newProviderId)?.title ?? newProviderId} and cache its models.</p> : null}
                </div>
              )}
            </div>

            {/* Custom provider — always visible, independent of adapter selection */}
            <div className="settings-subsection" style={{ marginTop: 24 }}>
              <h3 className="settings-subsection__title">Custom OpenAI-compatible provider</h3>
              <p className="settings-subsection__description">Optional single custom endpoint. Saving it authenticates custom-openai and logs its model to the catalog. Leave empty if you don’t need it.</p>
              <div className="field-grid settings-provider-grid">
                <TextField label="Base URL" wide value={customBaseUrl} onChange={setCustomBaseUrl} ariaLabel="Custom base URL" testId="custom-base-url" />
                <TextField label="Model ID" value={customModelId} onChange={setCustomModelId} ariaLabel="Custom model ID" testId="custom-model-id" />
                <TextField label="Model name" value={customModelName} onChange={setCustomModelName} ariaLabel="Custom model name" testId="custom-model-name" placeholder="Optional display name" />
                <SelectField label="Protocol" value={customProtocol} options={[{ value: 'auto', label: 'auto' }, { value: 'openai-responses', label: 'openai-responses (Responses)' }, { value: 'openai-completions', label: 'openai-completions (Chat Completions)' }]} onChange={(v) => setCustomProtocol(v as CustomProviderMutation['protocol'])} ariaLabel="Custom protocol" testId="custom-protocol-select" />
                <label className="field settings-field">
                  <span className="settings-field__label">API key (optional)</span>
                  <span className="settings-field__control settings-field__control--secret">
                    <input type={customApiKeyVisible ? 'text' : 'password'} value={customApiKey} placeholder="Optional — leave empty for keyless" aria-label="Custom API key" data-testid="custom-api-key-input" autoComplete="off" spellCheck={false} onChange={(e) => setCustomApiKey(e.target.value)} />
                    <button type="button" className="settings-credential__reveal" aria-label={customApiKeyVisible ? 'Hide value' : 'Show value'} onClick={() => setCustomApiKeyVisible((c) => !c)}>
                      {customApiKeyVisible ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </span>
                </label>
                <div className="settings-credential__actions" style={{ alignSelf: 'end' }}>
                  <button type="button" className="btn btn--primary" data-testid="custom-save" onClick={handleSaveCustom}><Save size={14} />Save custom provider</button>
                </div>
              </div>
              {customProvider?.credential.configured ? <p className="settings-credential__description" style={{ marginTop: 8 }}>Custom provider is authenticated — its model is in the catalog.</p> : null}
            </div>

            {/* Invocation defaults — kept for compatibility, not tied to adapter selection */}
            <div className="settings-subsection" style={{ marginTop: 24 }}>
              <h3 className="settings-subsection__title">Invocation defaults</h3>
              <p className="settings-subsection__description">Global provider invocation settings for new runs. Per-provider model selection is in Models below.</p>
              <div className="field-grid settings-provider-grid">
                <SelectField label="Default adapter (for timeout context)" value={selectedProviderId} options={providers.map((p) => ({ value: p.id, label: `${p.title} ${p.credential.configured ? '✓' : ''}`.trim() }))} onChange={(value) => onProvider('id', value)} ariaLabel="Model provider adapter" testId="default-provider-select" />
                <SelectField label={reasoningQuery.isLoading ? 'Reasoning (loading…)' : 'Reasoning'} value={draft.provider.reasoningEffort} options={reasoningOptions} onChange={(v) => onProvider('reasoningEffort', v)} ariaLabel="Reasoning effort" testId="reasoning-select" />
                <NumericField label="Call timeout" value={draft.provider.timeoutSeconds} min={1} max={600} unit="seconds" onChange={(v) => onProvider('timeoutSeconds', v)} ariaLabel="Provider timeout seconds" testId="timeout-input" />
                <NumericField label="Opportunity timeout" value={draft.provider.opportunityTimeoutSeconds} min={1} max={3600} unit="seconds" onChange={(v) => onProvider('opportunityTimeoutSeconds', v)} ariaLabel="Opportunity timeout seconds" testId="opportunity-timeout-input" />
              </div>
              {selectedProvider?.baseUrl ? <p className="settings-credential__description">Endpoint for {selectedProvider.title}: <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>{selectedProvider.baseUrl}</span></p> : null}
            </div>

            {/* Global probe result */}
            {providerProbe ? <div style={{ marginTop: 12 }}>{providerProbe}</div> : null}
          </section>
            <section id="models-settings" className="settings-section" aria-label="Model defaults">
              <SectionHeader title="Models" detail="Default models for new runs — delegates, chair, and monitor. Each run can override these per-delegate or per-role at creation. Provider endpoint and credentials stay global; only the model varies." />
              {(() => {
                const modelDefault = settings?.settings.find((s) => s.id === 'model.default');
                const modelChair = settings?.settings.find((s) => s.id === 'model.chair');
                const modelMonitor = settings?.settings.find((s) => s.id === 'model.monitor');
                const saving = pending === 'setting';
                const isCatalogEmpty = catalogProviders.length === 0;
                const renderPicker = (setting: typeof modelDefault, fallbackLabel: string) => {
                  const sid = setting?.id ?? fallbackLabel;
                  const value = setting?.value ?? '';
                  const hasValueInCatalog = catalogFlat.some((o) => o.value === value);
                  return (
                    <div className="settings-credential" aria-label={setting?.title ?? fallbackLabel}>
                      <div className="settings-credential__heading">
                        <span className="settings-credential__title">{setting?.title ?? fallbackLabel}</span>
                        {setting?.source && setting.source !== 'none' ? <span className={`settings-credential__source is-${setting.source}`}>{setting.source === 'environment' ? 'Environment' : 'Settings'}</span> : <span className="settings-credential__source is-none">Not configured</span>}
                      </div>
                      <p className="settings-credential__description">{setting?.description ?? fallbackLabel}</p>
                      <label className="field">
                        <span>Model</span>
                        <select value={value} aria-label={setting?.title ?? fallbackLabel} data-testid={`model-setting-${sid}`} disabled={saving} onChange={(e) => { const v = e.target.value; if (v === '') onClearSettingValue(sid); else onSaveSettingValue(sid, v); }}>
                          <option value="">— Not set —</option>
                          {catalogProviders.map((p) => (
                            <optgroup key={p.providerId} label={p.providerName}>
                              {p.models.map((m) => (
                                <option key={`${p.providerId}:${m.id}`} value={m.id}>{m.name} ({m.id})</option>
                              ))}
                            </optgroup>
                          ))}
                          {value && !hasValueInCatalog ? <option value={value}>{value} (current)</option> : null}
                        </select>
                      </label>
                      {setting?.source === 'settings' ? <div className="settings-credential__actions"><button type="button" className="btn" disabled={saving} onClick={() => onClearSettingValue(sid)}><Trash2 size={14} />Clear to default</button></div> : null}
                    </div>
                  );
                };
                return (
                  <>
                    {renderPicker(modelDefault, 'model.default')}
                    {renderPicker(modelChair, 'model.chair')}
                    {renderPicker(modelMonitor, 'model.monitor')}
                    {isCatalogEmpty ? <InlineNotice tone="warning" title="No authenticated models">Authenticate a provider in the Providers tab to populate the catalog — models appear here automatically after authentication.</InlineNotice> : null}
                    {catalogQuery.isLoading ? <InlineNotice tone="info" title="Loading catalog">Fetching authenticated models…</InlineNotice> : null}
                  </>
                );
              })()}
            </section>

          <section id="web-search-settings" className="settings-section">
            <SectionHeader title="Web search" detail="Server-held keys for the web_search delegate tool. Keys are stored on the API process, never echoed back to this page or exported; the environment variable wins when both are set." />

            {webSearchSettings.map((setting) => (
              <SettingRow key={setting.id} setting={setting} pending={pending} onSave={onSaveSettingValue} onClear={onClearSettingValue} />
            ))}
          </section>

          <section id="simulation-settings" className="settings-section">
            <SectionHeader title="Simulation limits" detail="Per-run execution bounds stored with each new run." />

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
            <div className="settings-messaging">
              <div><strong>Private note intervals</strong><span>Pause procedure for private delegate coordination.</span></div>
              <Switch checked={draft.messaging.enabled} aria-label="Enable private note intervals by default" onChange={(event) => onMessaging({ enabled: event.target.checked })} />
              {draft.messaging.enabled ? <><select value={draft.messaging.mode} aria-label="Default note schedule" onChange={(event) => onMessaging({ mode: event.target.value as DraftSettings['messaging']['mode'] })}><option value="round_robin">Rotate delegates</option><option value="all_at_interval">All delegates</option></select><label><input type="number" min={1} max={100} value={draft.messaging.intervalTurns} onChange={(event) => onMessaging({ intervalTurns: Math.max(1, Math.min(100, Number(event.target.value) || 1)) })} /><span>turn interval</span></label></> : null}
            </div>
          </section>

          <section id="runtime-settings" className="settings-section">
            <SectionHeader title="Runtime" detail="Read-only values reported by the API server process." />

            <DefinitionList
              items={[
                { term: 'API address', detail: settings ? `${settings.runtime.host}:${settings.runtime.port}` : '—', mono: true },
                { term: 'Provider adapter', detail: settings?.provider.id ?? selectedProviderId, mono: true },
                { term: 'Credential status', detail: authenticated.length ? `${authenticated.length} authenticated` : (customProvider?.credential.configured ? 'Custom only' : 'No credential'), mono: false },
                { term: 'Catalog models', detail: String(catalogFlat.length), mono: true },
                ...(selectedProvider?.baseUrl ? [{ term: 'Default endpoint', detail: selectedProvider.baseUrl, mono: true }] : []),
              ]}
            />
            <div className="settings-runtime__note">
              {authenticated.length || customProvider?.credential.configured ? (
                <StatusIndicator tone="success" label="Provider ready" detail={`${catalogFlat.length} catalog model(s) from ${catalogProviders.length} provider(s)`} />
              ) : (
                <StatusIndicator tone="warning" label="Key required" detail="Authenticate a provider above to enable provider runs." />
              )}
            </div>
          </section>

          {dirty ? (
            <div className="settings-savebar" role="region" aria-label="Save settings">
              <div className="settings-savebar__status">
                <span className="settings-savebar__dirty">Unsaved changes apply to future runs only.</span>
              </div>
              <div className="settings-savebar__actions">
                <button type="button" className="btn" onClick={onReset}><RotateCcw size={14} />Discard</button>
                <button type="button" className="btn btn--primary" onClick={onSave}><Save size={14} />Save defaults</button>
              </div>
            </div>
          ) : null}

          {notice && !dirty && noticeVisible ? (
            <p className="settings-save-success" role="status"><Check size={14} />{notice}</p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
