import { Check, CheckCircle2, Database, Gauge, Radio, X } from 'lucide-react';
import { DefRows, Kicker, StatusDot } from './primitives.js';
import type { DraftSettings, Limits, ProviderConfig, RuntimeSettings } from '../types.js';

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

export function SettingsPage({ settings, draft, notice, probeResult, pending, onProvider, onLimit, onSave, onReset, onProbe }: SettingsPageProps) {
  const configured = settings?.provider.apiKeyConfigured;
  return (
    <section className="settings-page" aria-labelledby="settings-title">
      <div className="runs-head">
        <div className="runs-head__title">
          <Kicker>Runtime and defaults</Kicker>
          <h1 id="settings-title">Settings</h1>
          <p>New runs use these values. Provider credentials remain in the API server process.</p>
        </div>
        <div className="runs-head__actions">
          <span className="status-cluster" aria-label="Provider connection status">
            <StatusDot status={configured ? 'completed' : 'failed'} />
            <span><strong>{configured ? 'Provider ready' : 'Provider key missing'}</strong> <small className="mono">{settings ? `${settings.runtime.host}:${settings.runtime.port}` : 'Checking API server'}</small></span>
          </span>
        </div>
      </div>
      <form className="settings-layout" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
        <nav className="settings-menu" aria-label="Settings sections">
          <a href="#provider-settings"><Radio size={15} />Provider</a>
          <a href="#simulation-settings"><Gauge size={15} />Simulation limits</a>
          <a href="#runtime-settings"><Database size={15} />Runtime</a>
        </nav>
        <div className="settings-content">
          <section id="provider-settings" className="settings-section">
            <div className="settings-section__head">
              <div><Kicker>OpenCode Go</Kicker><h2>Provider defaults</h2></div>
              <button type="button" className="btn" onClick={onProbe} disabled={pending === 'probe' || !configured}><Radio size={14} />{pending === 'probe' ? 'Testing…' : 'Test connection'}</button>
            </div>
            <div className="field-grid">
              <label className="field field--wide">Endpoint<input aria-label="Provider endpoint" value={draft.provider.endpoint} onChange={(event) => onProvider('endpoint', event.target.value)} /></label>
              <label className="field">Model<input aria-label="Provider model" value={draft.provider.model} onChange={(event) => onProvider('model', event.target.value)} /></label>
              <label className="field">Reasoning<select aria-label="Reasoning effort" value={draft.provider.reasoningEffort} onChange={(event) => onProvider('reasoningEffort', event.target.value)}><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></select></label>
              <label className="field">Call timeout<input aria-label="Provider timeout seconds" type="number" min={1} max={600} value={draft.provider.timeoutSeconds} onChange={(event) => onProvider('timeoutSeconds', Number(event.target.value))} /><small>seconds</small></label>
              <label className="field">Opportunity timeout<input aria-label="Opportunity timeout seconds" type="number" min={1} max={3600} value={draft.provider.opportunityTimeoutSeconds} onChange={(event) => onProvider('opportunityTimeoutSeconds', Number(event.target.value))} /><small>seconds</small></label>
              <label className="field">Concurrency<input aria-label="Provider concurrency" type="number" min={1} max={50} value={draft.provider.concurrency} onChange={(event) => onProvider('concurrency', Number(event.target.value))} /><small>parallel calls</small></label>
            </div>
            {probeResult ? (
              <div className="validation-summary">
                <div className={`validation-summary__row ${probeResult.basicResponse === true ? 'is-ok' : 'is-bad'}`}>{probeResult.basicResponse === true ? <Check size={14} /> : <X size={14} />}<span>Basic response</span></div>
                <div className={`validation-summary__row ${probeResult.toolCall === true ? 'is-ok' : 'is-bad'}`}>{probeResult.toolCall === true ? <Check size={14} /> : <X size={14} />}<span>Tool calls</span></div>
                <div className={`validation-summary__row ${probeResult.strictSchema === true ? 'is-ok' : 'is-bad'}`}>{probeResult.strictSchema === true ? <Check size={14} /> : <X size={14} />}<span>Strict schema</span></div>
              </div>
            ) : null}
          </section>
          <section id="simulation-settings" className="settings-section">
            <div className="settings-section__head">
              <div><Kicker>Bounded execution</Kicker><h2>Simulation limits</h2></div>
              <small>These values are stored in each new run.</small>
            </div>
            <div className="field-grid">
              <label className="field">Preparation continuations<input type="number" min={0} max={64} value={draft.limits.preparationContinuations} onChange={(event) => onLimit('preparationContinuations', Number(event.target.value))} /></label>
              <label className="field">Source reads<input type="number" min={0} max={64} value={draft.limits.sourceReads} onChange={(event) => onLimit('sourceReads', Number(event.target.value))} /></label>
              <label className="field">Research bank<input type="number" min={1} max={64000} value={draft.limits.bankCodePoints} onChange={(event) => onLimit('bankCodePoints', Number(event.target.value))} /><small>code points</small></label>
              <label className="field">Conference notebook<input type="number" min={1} max={32000} value={draft.limits.notebookCodePoints} onChange={(event) => onLimit('notebookCodePoints', Number(event.target.value))} /><small>code points</small></label>
              <label className="field">Conference continuations<input type="number" min={1} max={32} value={draft.limits.conferenceContinuations} onChange={(event) => onLimit('conferenceContinuations', Number(event.target.value))} /></label>
              <label className="field">Speech rate<input type="number" min={1} max={400} value={draft.limits.speechRate} onChange={(event) => onLimit('speechRate', Number(event.target.value))} /><small>words per minute</small></label>
            </div>
          </section>
          <section id="runtime-settings" className="settings-section">
            <div className="settings-section__head">
              <div><Kicker>Server process</Kicker><h2>Runtime</h2></div>
              <small>Read-only values from the API.</small>
            </div>
            <DefRows rows={[
              { dt: 'API address', dd: settings ? `${settings.runtime.host}:${settings.runtime.port}` : '—', mono: true },
              { dt: 'Provider adapter', dd: settings?.provider.id ?? '—', mono: true },
              { dt: 'Credential', dd: configured ? 'Environment variable ready' : 'Set OPENCODE_GO_API_KEY and restart the API' },
              { dt: 'Endpoint origin', dd: settings?.provider.endpoint ?? '—', mono: true },
            ]} />
          </section>
          <div className="settings-savebar">
            <div>{notice ? <p role="status"><CheckCircle2 size={15} />{notice}</p> : <span>Changes apply only to new runs.</span>}</div>
            <button type="button" className="btn" onClick={onReset}>Restore server defaults</button>
            <button type="submit" className="btn btn--primary"><CheckCircle2 size={15} />Save defaults</button>
          </div>
        </div>
      </form>
    </section>
  );
}
