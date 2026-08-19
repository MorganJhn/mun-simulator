import { Fragment, useEffect, useRef, useState } from 'react';
import { Check, Eye, EyeOff, Radio, RotateCcw, Save, Trash2, X } from 'lucide-react';
import { DefinitionList, InlineNotice, PageHeader, SectionHeader, StatusIndicator, Tip } from './primitives.js';
import type { DraftSettings, Limits, ProviderConfig, RuntimeSettings, SettingView } from '../types.js';
import type { ModelProviderManifest } from '../../../../packages/contracts/src/extensions.js';
import { Switch } from './ui/checkbox.js';
import { request } from '../lib.js';
import '../styles/settings.css';

export type SettingsPageProps = {
  settings?: RuntimeSettings | undefined;
  modelProviders: ModelProviderManifest[];
  draft: DraftSettings;
  dirty: boolean;
  notice?: string | undefined;
  probeResult?: Record<string, unknown> | undefined;
  pending?: string | undefined;
  onProvider: (name: keyof ProviderConfig, value: string | number) => void;
  onLimit: (name: keyof Limits, value: number) => void;
  onMessaging: (patch: Partial<DraftSettings['messaging']>) => void;
  onSave: () => void;
  onReset: () => void;
  onProbe: () => void;
  /** §settings (first-class): generic save/remove for any registered
   * SettingManifest; the value never enters App state. */
  onSaveSettingValue: (settingId: string, value: string) => void;
  onClearSettingValue: (settingId: string) => void;
};

/** How long the inline "saved" status stays visible before fading (§13.4). */
const SAVE_NOTICE_MS = 5000;

// REASONING_OPTIONS removed — reasoning levels are now retrieved from the
// provider endpoint (GET /api/v1/providers/:id/reasoning-efforts) so the
// harness is provider/model agnostic. The manifest's reasoningEfforts is
// the fallback while the live fetch resolves.

const NAV_SECTIONS = [
  { id: 'provider-settings', label: 'Provider' },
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

/** §settings (first-class): one generic row per registered SettingManifest.
 * The manifest drives everything — kind (secret/string), source badge,
 * placeholder, and save/remove. No per-setting code exists in this page;
 * adding a config is a manifest registration on the server. */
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
          <Save size={14} />{saving ? 'Saving\u2026' : 'Save value'}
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

export function SettingsPage({ settings, modelProviders, draft, dirty, notice, probeResult, pending, onProvider, onLimit, onMessaging, onSave, onReset, onProbe, onSaveSettingValue, onClearSettingValue }: SettingsPageProps) {
  const configured = settings?.provider.apiKeyConfigured;

  // §probe UX: a live probe runs several sequential model calls at the
  // selected reasoning effort and routinely takes a minute or two — show
  // elapsed seconds so the pending state never looks stuck.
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

  // §settings (first-class): rows are grouped by the manifest's section id
  // — 'provider' (model provider key) and 'websearch' (search provider
  // keys + SearXNG base URL).
  const settingsRows = (section: string) => (settings?.settings ?? []).filter((setting) => setting.section === section);
  const providerSettings = settingsRows('provider');
  const webSearchSettings = settingsRows('websearch');

  const [activeSection, setActiveSection] = useState<string>(DEFAULT_SECTION_ID);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const noticeTimer = useRef<number | undefined>(undefined);

  // Scroll-spy: keep the nav's active link on the section currently under it.
  // Element scroll events do not reach a window listener, so attach to the
  // route scroll container directly (it is stable for the settings route).
  useEffect(() => {
    const scroller = document.querySelector('.route-page') ?? window;
    const onScroll = () => {
      let current = DEFAULT_SECTION_ID;
      for (const item of NAV_SECTIONS) {
        const el = document.getElementById(item.id);
        if (el && el.getBoundingClientRect().top <= 88) current = item.id;
      }
      // The last section is short, so it never crosses the threshold;
      // pin it once the scrollport can go no further.
      if (scroller instanceof HTMLElement && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) {
        current = LAST_SECTION_ID;
      }
      setActiveSection((prev) => (prev === current ? prev : current));
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => scroller.removeEventListener('scroll', onScroll);
  }, []);

  // The inline saved-status lives no longer than 5 s (§13.4); App may clear it sooner.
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

  // Reasoning levels are provider-driven — fetched from the provider
  // endpoint (GET /api/v1/providers/:id/reasoning-efforts) so the harness
  // never assumes deepseek's low/medium/high. Manifest is the fallback
  // while the live fetch resolves.
  const currentProviderId=draft.provider.id??settings?.provider.id??'opencode-go-v1';
  const manifestEfforts=modelProviders.find((p)=>p.id===currentProviderId)?.reasoningEfforts??[];
  const fallbackEfforts=manifestEfforts.length?manifestEfforts:['low','medium','high'];
  const [remoteEfforts,setRemoteEfforts]=useState<string[]|null>(null);
  const [reasoningLoading,setReasoningLoading]=useState(false);
  useEffect(()=>{
    let cancelled=false;
    const endpoint=draft.provider.endpoint?.trim();
    const model=draft.provider.model?.trim();
    setReasoningLoading(true);
    const params=new URLSearchParams();
    if(endpoint)params.set('endpoint',endpoint);
    if(model)params.set('model',model);
    const suffix=params.toString()?`?${params.toString()}`:'';
    request<{reasoningEfforts:string[]}>(`/api/v1/providers/${encodeURIComponent(currentProviderId)}/reasoning-efforts${suffix}`).then((data)=>{
      if(cancelled)return;
      if(Array.isArray(data.reasoningEfforts))setRemoteEfforts(data.reasoningEfforts);
      else setRemoteEfforts(null);
    }).catch(()=>{ if(!cancelled)setRemoteEfforts(null); }).finally(()=>{ if(!cancelled)setReasoningLoading(false); });
    return()=>{ cancelled=true; };
  },[currentProviderId,draft.provider.endpoint,draft.provider.model]);
  const reasoningBase=remoteEfforts!==null && remoteEfforts.length ? remoteEfforts : fallbackEfforts;
  const reasoningOptions=reasoningBase.map((value)=>({value,label:value}));
  if(draft.provider.reasoningEffort&&!reasoningOptions.some((o)=>o.value===draft.provider.reasoningEffort)){
    reasoningOptions.unshift({value:draft.provider.reasoningEffort,label:`${draft.provider.reasoningEffort} (current)`});
  }

  // Models are also provider-driven — fetched from GET /models so the
  // harness never assumes deepseek-v4-flash. Falls back to free-text
  // when the provider does not expose a list.
  const [availableModels,setAvailableModels]=useState<string[]|null>(null);
  useEffect(()=>{
    let cancelled=false;
    const endpoint=draft.provider.endpoint?.trim();
    if(!endpoint){ setAvailableModels(null); return; }
    const params=new URLSearchParams(); params.set('endpoint',endpoint);
    request<{models:string[]}>(`/api/v1/providers/${encodeURIComponent(currentProviderId)}/models?${params.toString()}`).then((data)=>{
      if(cancelled)return;
      if(Array.isArray(data.models)&&data.models.length)setAvailableModels(data.models);
      else setAvailableModels(null);
    }).catch(()=>{ if(!cancelled)setAvailableModels(null); });
    return()=>{ cancelled=true; };
  },[currentProviderId,draft.provider.endpoint]);
  const modelOptions=availableModels?[...availableModels.map((m)=>({value:m,label:m})), ...(!draft.provider.model||availableModels.includes(draft.provider.model)?[]:[{value:draft.provider.model,label:`${draft.provider.model} (current)`}])]:null;

  const isConnectionResult=probeResult!==undefined&&probeResult!==null&&typeof probeResult==='object'&&'connected' in (probeResult as Record<string,unknown>);
  const providerProbe = probeResult ? (
    isConnectionResult ? (
      <div className="settings-probe" role="status" aria-label="Connection probe results">
        <ProbeRow ok={(probeResult as unknown as {connected:boolean}).connected===true} label={(probeResult as unknown as {connected:boolean;endpoint:string;error?:string}).connected ? `Connected to ${(probeResult as unknown as {endpoint:string}).endpoint}` : `Connection failed${(probeResult as unknown as {error?:string}).error ? `: ${(probeResult as unknown as {error?:string}).error}` : ''}`} />
        {Array.isArray((probeResult as unknown as {models:string[]}).models)&& (probeResult as unknown as {models:string[]}).models.length ? <ProbeRow ok={true} label={`Models: ${(probeResult as unknown as {models:string[]}).models.slice(0,5).join(', ')}${(probeResult as unknown as {models:string[]}).models.length>5 ? ` +${(probeResult as unknown as {models:string[]}).models.length-5} more` : ''}`} /> : <ProbeRow ok={(probeResult as unknown as {connected:boolean}).connected===true} label="No model list advertised" />}
        <ProbeRow ok={true} label={Array.isArray((probeResult as unknown as {reasoningEfforts:string[]}).reasoningEfforts)&& (probeResult as unknown as {reasoningEfforts:string[]}).reasoningEfforts.length ? `Reasoning: ${(probeResult as unknown as {reasoningEfforts:string[]}).reasoningEfforts.join(', ')}` : 'No reasoning levels advertised (provider-agnostic)'} />
      </div>
    ) : (
      <div className="settings-probe" role="status" aria-label="Connection probe results">
        <ProbeRow ok={probeResult.basicResponse === true} label="Basic response" />
        <ProbeRow ok={probeResult.toolCall === true} label="Tool calls" />
        <ProbeRow ok={probeResult.strictSchema === true} label="Strict schema" />
      </div>
    )
  ) : null;

  const testConnection = (
    <button type="button" className="btn" onClick={onProbe} disabled={pending === 'probe' || !configured}>
      <Radio size={14} />{pending === 'probe' ? `Testing\u2026 ${probeElapsed}s` : 'Test connection'}
    </button>
  );

  // §13.3: while the key is unavailable the button stays disabled with a tooltip.
  const providerTrailing = configured ? testConnection : (
    <Tip label="Provider key unavailable — add a key below or set OPENCODE_GO_API_KEY on the API process.">{testConnection}</Tip>
  );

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
            <SectionHeader title="Provider" detail="Connection and model defaults for provider-backed runs. Test connection checks reachability and fetches available models and reasoning levels from the provider endpoint — no LLM calls, provider-agnostic." trailing={providerTrailing} />

            {configured === false ? (
              <InlineNotice tone="warning" title="Provider key unavailable">
                Enter an API key below, or provide OPENCODE_GO_API_KEY to the API process, before starting provider runs.
              </InlineNotice>
            ) : null}

            {providerSettings.map((setting) => (
              <SettingRow key={setting.id} setting={setting} pending={pending} onSave={onSaveSettingValue} onClear={onClearSettingValue} />
            ))}

            <div className="field-grid settings-provider-grid">
              <SelectField label="Adapter" value={draft.provider.id ?? settings?.provider.id ?? 'opencode-go-v1'} options={modelProviders.map((provider) => ({ value: provider.id, label: provider.title }))} onChange={(value) => onProvider('id', value)} ariaLabel="Model provider adapter" />
              <TextField label="Endpoint" wide value={draft.provider.endpoint} onChange={(value) => onProvider('endpoint', value)} ariaLabel="Provider endpoint" />
              {modelOptions ? <SelectField label="Model" value={draft.provider.model} options={modelOptions} onChange={(value) => onProvider('model', value)} ariaLabel="Provider model" /> : <TextField label="Model" value={draft.provider.model} onChange={(value) => onProvider('model', value)} ariaLabel="Provider model" />}
              <SelectField label={reasoningLoading ? 'Reasoning (loading…)' : 'Reasoning'} value={draft.provider.reasoningEffort} options={reasoningOptions} onChange={(value) => onProvider('reasoningEffort', value)} ariaLabel="Reasoning effort" />
              <NumericField label="Call timeout" value={draft.provider.timeoutSeconds} min={1} max={600} unit="seconds" onChange={(value) => onProvider('timeoutSeconds', value)} ariaLabel="Provider timeout seconds" />
              <NumericField label="Opportunity timeout" value={draft.provider.opportunityTimeoutSeconds} min={1} max={3600} unit="seconds" onChange={(value) => onProvider('opportunityTimeoutSeconds', value)} ariaLabel="Opportunity timeout seconds" />
              <NumericField label="Concurrency" value={draft.provider.concurrency} min={1} max={50} unit="parallel calls" onChange={(value) => onProvider('concurrency', value)} ariaLabel="Provider concurrency" />
            </div>

            {providerProbe}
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
                { term: 'API address', detail: settings ? `${settings.runtime.host}:${settings.runtime.port}` : '\u2014', mono: true },
                { term: 'Provider adapter', detail: settings?.provider.id ?? '\u2014', mono: true },
                { term: 'Credential status', detail: configured ? (settings?.provider.credentialOrigin === 'environment' ? 'Environment variable ready' : 'Stored in settings') : 'Credential missing' },
                { term: 'Endpoint origin', detail: settings?.provider.endpoint ?? '\u2014', mono: true },
                ...(settings?.provider.credentialOrigin === 'settings' && settings?.provider.credentialUpdatedAt ? [{ term: 'Credential updated', detail: new Date(settings.provider.credentialUpdatedAt).toLocaleString() }] : []),
              ]}
            />
            <div className="settings-runtime__note">
              {configured ? (
                <StatusIndicator tone="success" label="Provider ready" />
              ) : (
                <StatusIndicator tone="warning" label="Key required" detail="Save an API key above to enable provider runs." />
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
