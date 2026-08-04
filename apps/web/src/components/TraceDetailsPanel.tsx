import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Wrench } from 'lucide-react';
import type { Delegate, InvocationTrace } from '../types.js';
import { compactId, title } from '../lib.js';
import { EmptyState } from './primitives.js';
import type { DefRow } from './primitives.js';

export type TraceDetailsPanelProps = {
  traces: InvocationTrace[];
  delegates: Delegate[];
  scopeStep: number;
  latestStep: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** Reason keys arrive as snake_case internal ids; surface a readable short form. */
function humanReason(reason: string): string {
  return reason.split('_').map(title).join(' ');
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function countryFor(delegateId: string, delegates: Delegate[]): string {
  return delegates.find((delegate) => delegate.id === delegateId)?.country ?? compactId(delegateId);
}

/**
 * Expanded trace panel under the stage (omniscient view): the full invocation
 * traces of the selected step, or of the entire run, with messages, reasoning,
 * token usage, and tool calls. The activity cards carry only count hints; this
 * panel is the detail view.
 */
export function TraceDetailsPanel({ traces, delegates, scopeStep, latestStep, open, onOpenChange }: TraceDetailsPanelProps) {
  const [scope, setScope] = useState<'step' | 'run'>('step');

  const scoped = useMemo(() => {
    const ordered = [...traces].sort(
      (a, b) => (a.stepSeq ?? 0) - (b.stepSeq ?? 0) || a.createdAt.localeCompare(b.createdAt),
    );
    return scope === 'step' ? ordered.filter((trace) => trace.stepSeq === scopeStep) : ordered;
  }, [scope, scopeStep, traces]);

  return (
    <section className="trace-panel" aria-label="Trace details">
      <div className="trace-panel__head">
        <button
          type="button"
          className="trace-panel__toggle"
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>Trace details</span>
          <span className="trace-panel__scope">
            {scope === 'step' ? `Step ${scopeStep} of ${latestStep}` : 'Entire run'} · {scoped.length}{' '}
            {scoped.length === 1 ? 'invocation' : 'invocations'}
          </span>
        </button>
        <div className="trace-panel__controls" role="group" aria-label="Trace scope">
          <button
            type="button"
            className={scope === 'step' ? 'is-active' : undefined}
            aria-pressed={scope === 'step'}
            onClick={() => setScope('step')}
          >
            Step
          </button>
          <button
            type="button"
            className={scope === 'run' ? 'is-active' : undefined}
            aria-pressed={scope === 'run'}
            onClick={() => setScope('run')}
          >
            All
          </button>
        </div>
      </div>
      {open ? (
        <div className="trace-panel__body">
          {scoped.length === 0 ? (
            <EmptyState icon={<Wrench size={18} />} title="No provider invocations." text="This step produced no committed provider calls." />
          ) : (
            scoped.map((trace) => <TraceCard key={trace.invocationId} trace={trace} delegates={delegates} />)
          )}
        </div>
      ) : null}
    </section>
  );
}

function TraceCard({ trace, delegates }: { trace: InvocationTrace; delegates: Delegate[] }) {
  const firstAssistant = trace.messages.find((message) => message.role === 'assistant');
  const usage = trace.messages.map((message) => message.usage).find((item) => item.inputTokens !== null || item.outputTokens !== null) ?? null;
  const dotClass = trace.status === 'validated' ? 'c-completed' : trace.status === 'running' ? 'c-running' : 'c-failed';

  const rows: DefRow[] = [
    { dt: 'Delegate', dd: countryFor(trace.delegateId, delegates) },
    { dt: 'Reason', dd: humanReason(trace.reason) },
    { dt: 'Stage', dd: title(trace.stage) },
    ...(trace.stepSeq !== null ? [{ dt: 'Step', dd: `Step ${trace.stepSeq}`, mono: true }] : []),
    { dt: 'Status', dd: title(trace.status) },
    ...(trace.phase !== null ? [{ dt: 'Phase', dd: title(trace.phase) }] : []),
    ...(trace.continuation !== null ? [{ dt: 'Continuation', dd: `#${trace.continuation}`, mono: true }] : []),
    ...(firstAssistant?.model !== null && firstAssistant?.model !== undefined ? [{ dt: 'Model', dd: firstAssistant.model, mono: true }] : []),
    ...(firstAssistant?.finishReason !== null && firstAssistant?.finishReason !== undefined ? [{ dt: 'Finish reason', dd: firstAssistant.finishReason }] : []),
    ...(usage !== null ? [{ dt: 'Tokens', dd: `${usage.inputTokens ?? '?'} in · ${usage.outputTokens ?? '?'} out${usage.cachedTokens !== null && usage.cachedTokens !== undefined ? ` · ${usage.cachedTokens} cached` : ''}`, mono: true }] : []),
    ...(trace.context !== null && trace.context !== undefined ? [{ dt: 'Context estimate', dd: `${trace.context.estimatedTokens.toLocaleString()} tokens · ${trace.context.level}`, mono: true }] : []),
    ...(firstAssistant?.providerRequestId !== null && firstAssistant?.providerRequestId !== undefined
      ? [{ dt: 'Provider request', dd: compactId(firstAssistant.providerRequestId), mono: true, title: firstAssistant.providerRequestId }]
      : []),
    ...(firstAssistant?.adapter !== null && firstAssistant?.adapter !== undefined ? [{ dt: 'Adapter', dd: firstAssistant.adapter, mono: true }] : []),
    ...(trace.promptTemplateVersion !== null && trace.promptTemplateVersion !== undefined ? [{ dt: 'Prompt template', dd: trace.promptTemplateVersion, mono: true }] : []),
    { dt: 'Invocation', dd: compactId(trace.invocationId), mono: true, title: trace.invocationId },
  ];

  return (
    <article className="trace-card">
      <div className="trace-card__head">
        <span className={`call-row__dot ${dotClass}`} aria-hidden="true" />
        <b>{countryFor(trace.delegateId, delegates)}</b>
        <span className="trace-card__reason">{humanReason(trace.reason)}</span>
        <span className="trace-card__meta">
          {trace.messages.length} messages · {trace.toolCalls.length} tools{trace.stepSeq !== null ? ` · Step ${trace.stepSeq}` : ''}
        </span>
      </div>
      <div className="trace-card__body">
        <dl className="trace-kv">
          {rows.map((row) => (
            <div className="trace-kv__item" key={row.dt} title={row.title}>
              <dt>{row.dt}</dt>
              <dd className={row.mono === true ? 'mono' : undefined}>{row.dd}</dd>
            </div>
          ))}
        </dl>
        {trace.messages.length > 0 ? (
          <div className="trace-card__section">Messages</div>
        ) : null}
        {trace.messages.map((message) => (
          <div className="trace-msg" key={`${message.role}-${message.messageOrder}`}>
            <div className="trace-msg__head">
              <b>{title(message.role)}</b>
              <span className="trace-msg__order">#{message.messageOrder}</span>
              {message.model !== null ? <span className="mono">{message.model}</span> : null}
              {message.finishReason !== null ? <span>{message.finishReason}</span> : null}
            </div>
            {message.reasoning !== null ? (
              <div className="trace-msg__reasoning">
                <b>Reasoning</b>
                <pre>{message.reasoning}</pre>
              </div>
            ) : null}
            {message.content !== '' ? (
              <div className="trace-msg__content">
                <pre>{message.content}</pre>
              </div>
            ) : null}
          </div>
        ))}
        {trace.toolCalls.length > 0 ? (
          <div className="trace-card__section">Tool calls</div>
        ) : null}
        {trace.toolCalls.map((call) => (
          <div className="trace-tool" key={call.providerCallId}>
            <div className="trace-tool__head">
              <Wrench size={13} />
              <b>{call.name}</b>
              <span>{title(call.status)}</span>
            </div>
            {call.arguments !== undefined && call.arguments !== null ? (
              <pre className="trace-tool__json">{json(call.arguments)}</pre>
            ) : null}
            {call.result !== undefined && call.result !== null ? (
              <pre className="trace-tool__json">{json(call.result)}</pre>
            ) : null}
          </div>
        ))}
      </div>
    </article>
  );
}
