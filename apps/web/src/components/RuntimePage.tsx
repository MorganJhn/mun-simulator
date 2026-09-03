import { Fragment, useEffect, useRef, useState } from 'react';
import { Check, RotateCcw, Save, Trash2 } from 'lucide-react';
import { DefinitionList, InlineNotice, PageHeader, SectionHeader, StatusIndicator } from './primitives.js';
import type { DraftSettings, Limits, ProviderSummary, RuntimeSettings } from '../types.js';
import { Switch } from './ui/checkbox.js';
import { useIsMobile } from '../lib/useIsMobile.js';
import { MobileSectionPicker } from './MobileSectionPicker.js';
import { useModelCatalog } from '../api/catalog-queries.js';
import { LIMIT_GROUPS, type LimitGroup, LimitFieldRow, SettingRow } from './SettingsPage.js';

export type RuntimePageProps = {
  settings?: RuntimeSettings | undefined;
  providers: ProviderSummary[];
  draft: DraftSettings;
  dirty: boolean;
  notice?: string | undefined;
  pending?: string | undefined;
  onLimit: (name: keyof Limits, value: number) => void;
  onMessaging: (patch: Partial<DraftSettings['messaging']>) => void;
  onSave: () => void;
  onReset: () => void;
  onSaveSettingValue: (settingId: string, value: string) => void;
  onClearSettingValue: (settingId: string) => void;
  onApplyLlmDefaults?: () => void;
};

const SAVE_NOTICE_MS = 5000;

const NAV_SECTIONS = [
  { id: 'runtime-models', label: 'Models' },
  { id: 'runtime-monitor', label: 'Monitor' },
  { id: 'runtime-web-search', label: 'Web search' },
  { id: 'runtime-simulation', label: 'Simulation limits' },
  { id: 'runtime-info', label: 'Runtime' },
];

const DEFAULT_SECTION_ID = 'runtime-models';
const LAST_SECTION_ID = 'runtime-info';

export function RuntimePage({ settings, providers, draft, dirty, notice, pending, onLimit, onMessaging, onSave, onReset, onSaveSettingValue, onClearSettingValue, onApplyLlmDefaults }: RuntimePageProps) {
  const [noticeVisible, setNoticeVisible] = useState(false);
  const noticeTimer = useRef<number | undefined>(undefined);
  const [activeSection, setActiveSection] = useState<string>(DEFAULT_SECTION_ID);
  // Task 7: mobile-only section picker — desktop nav buttons untouched.
  const isMobile = useIsMobile();

  const settingsRows = (section: string) => (settings?.settings ?? []).filter((setting) => setting.section === section);
  const webSearchSettings = settingsRows('websearch');
  const monitorSettings = settingsRows('monitor');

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

  const catalogQuery = useModelCatalog();
  const catalogProviders = catalogQuery.data?.providers ?? [];
  const catalogFlat = catalogProviders.flatMap((p) => p.models.map((m) => ({ value: m.id, label: `${p.providerName} — ${m.name} (${m.id})`, providerId: p.providerId })));
  const builtinProviders = providers.filter((p) => p.id !== 'custom-openai');
  const authenticated = builtinProviders.filter((p) => p.credential.configured);
  const customProvider = providers.find((p) => p.id === 'custom-openai');
  const selectedProviderId = settings?.provider.id ?? draft.provider.id ?? authenticated[0]?.id ?? builtinProviders[0]?.id ?? 'opencode-go';

  return (
    <section className="settings-page" aria-labelledby="runtime-title">
      <PageHeader
        eyebrow="Operator runtime"
        title="Runtime"
        description="Live process configuration and defaults for new runs. Existing runs keep their saved snapshot."
      />
      {isMobile ? (
        <MobileSectionPicker
          sections={NAV_SECTIONS}
          value={activeSection}
          onChange={(id) => {
            setActiveSection(id);
            document.getElementById(id)?.scrollIntoView({ block: 'start' });
          }}
          label="Runtime section"
        />
      ) : null}
      <div className="settings-layout settings-layout--runtime">
        <nav className="settings-nav" aria-label="Runtime sections">
          {NAV_SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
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

        <div className="settings-form settings-form--runtime" aria-label="Runtime form">
          <section id="runtime-models" className="settings-section" aria-label="Model defaults">
            <SectionHeader title="Models" detail="Default models for new runs — delegates, chair, and monitor. Per-run overrides available at creation. Provider endpoint and credentials stay global; only the model varies." />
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
              const runtimeModel = (settings?.provider as unknown as Record<string, unknown> | undefined)?.['model'] as string | undefined;
              const runtimeModelLabel = runtimeModel
                ? (catalogFlat.find((o) => o.value === runtimeModel)?.label ?? runtimeModel)
                : '—';
              return (
                <>
                  <div className="settings-models-grid">
                    {renderPicker(modelDefault, 'model.default')}
                    {renderPicker(modelChair, 'model.chair')}
                    {renderPicker(modelMonitor, 'model.monitor')}
                  </div>
                  <div className="settings-credential settings-credential--runtime-model" aria-label="Runtime model" style={{ marginTop: 12 }}>
                    <div className="settings-credential__heading">
                      <span className="settings-credential__title">Runtime model</span>
                      <span className="settings-credential__source is-runtime">Runtime</span>
                    </div>
                    <p className="settings-credential__description">The model the API will actually use for the next provider run (resolved from provider defaults; delegates/chair/monitor fall back to this when unset).</p>
                    <div className="settings-runtime-model__value" data-testid="runtime-model-value" style={{ fontFamily: 'var(--mono, monospace)', fontSize: 13, padding: '8px 10px', background: 'var(--surface-2, #f5f5f5)', borderRadius: 6 }}>
                      {runtimeModel ?? '— Not set —'} {runtimeModel && runtimeModelLabel !== runtimeModel ? <span style={{ opacity: 0.7 }}>— {runtimeModelLabel}</span> : null}
                    </div>
                  </div>
                  {isCatalogEmpty ? <InlineNotice tone="warning" title="No authenticated models">Authenticate a provider in Settings → Providers to populate the catalog — models appear here automatically after authentication.</InlineNotice> : null}
                  {catalogQuery.isLoading ? <InlineNotice tone="info" title="Loading catalog">Fetching authenticated models…</InlineNotice> : null}
                </>
              );
            })()}
          </section>
          <section id="runtime-monitor" className="settings-section" aria-label="Monitor">
            <SectionHeader title="Monitor" detail="Global runtime config for the preparation monitor. LLM judge nudges delegates when a trigger fires; deterministic uses the built-in task alternator. Triggers are independent — every N tokens or every N% of budget, whichever fires first, reads the judge. Prompt/Format control the judge's system prompt and response shape." />
            {monitorSettings.length === 0 ? (
              <InlineNotice tone="info" title="Loading monitor settings">Fetching monitor configuration…</InlineNotice>
            ) : (
              <div className="settings-section__grid">
                {monitorSettings.map((setting) => (
                  <SettingRow key={setting.id} setting={setting} pending={pending} onSave={onSaveSettingValue} onClear={onClearSettingValue} />
                ))}
              </div>
            )}
            <div className="settings-section__actions" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 12 }}>
              <button type="button" className="btn btn--primary btn--sm" disabled={pending === 'setting'} onClick={() => onApplyLlmDefaults?.()} data-testid="apply-llm-defaults">
                Apply LLM judge defaults
              </button>
              <span className="settings-row__desc" style={{ margin: 0 }}>Sets mode to <code>llm</code>, trigger <code>every 20% of budget</code>, format <code>brief_nudge</code>, and the default prompt. In <code>llm</code> mode deterministic <code>Focus:</code> is suppressed — only the initial instruction is deterministic, later guidance is <code>Monitor:</code> or nothing. Model uses <code>model.monitor</code> above.</span>
            </div>
            <InlineNotice tone="info" title="Defaults without saves">Switching mode to <code>llm</code> without setting triggers still fires every 20% of the token budget — unset triggers resolve to the LLM default. Explicit <code>0</code> on both keeps the judge off. Only the initial preparation instruction is deterministic in both modes; subsequent <code>llm</code> guidance is <code>Monitor:</code> only.</InlineNotice>
          </section>

          <section id="runtime-web-search" className="settings-section">
            <SectionHeader title="Web search" detail="Server-held keys for the web_search delegate tool. Keys are stored on the API process, never echoed back to this page or exported; the environment variable wins when both are set." />
            {webSearchSettings.length === 0 ? (
              <InlineNotice tone="info" title="No web search keys">No web search providers configured — add keys for Exa, Tavily, Brave, Serper, or Firecrawl, or set a SearXNG base URL.</InlineNotice>
            ) : (
              <div className="settings-section__grid">
                {webSearchSettings.map((setting) => (
                  <SettingRow key={setting.id} setting={setting} pending={pending} onSave={onSaveSettingValue} onClear={onClearSettingValue} />
                ))}
              </div>
            )}
          </section>

          <section id="runtime-simulation" className="settings-section">
            <SectionHeader title="Simulation limits" detail="Per-run execution bounds stored with each new run." />
            <div className="field-grid settings-limits-grid">
              {LIMIT_GROUPS.map((group: LimitGroup) => (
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

          <section id="runtime-info" className="settings-section">
            <SectionHeader title="Runtime" detail="Read-only values reported by the API server process." />
            <DefinitionList
              items={[
                { term: 'API address', detail: settings ? `${settings.runtime.host}:${settings.runtime.port}` : '—', mono: true },
                { term: 'Provider adapter', detail: settings?.provider.id ?? selectedProviderId, mono: true },
                { term: 'Credential status', detail: authenticated.length ? `${authenticated.length} authenticated` : (customProvider?.credential.configured ? 'Custom only' : 'No credential'), mono: false },
                { term: 'Catalog models', detail: String(catalogFlat.length), mono: true },
                ...(providers.find((p) => p.id === selectedProviderId)?.baseUrl ? [{ term: 'Default endpoint', detail: providers.find((p) => p.id === selectedProviderId)!.baseUrl!, mono: true as const }] : []),
              ]}
            />
            <div className="settings-runtime__note">
              {authenticated.length || customProvider?.credential.configured ? (
                <StatusIndicator tone="success" label="Provider ready" detail={`${catalogFlat.length} catalog model(s) from ${catalogProviders.length} provider(s)`} />
              ) : (
                <StatusIndicator tone="warning" label="Key required" detail="Authenticate a provider in Settings to enable provider runs." />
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
