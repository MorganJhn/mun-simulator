import { useMemo, useState } from 'react';
import { Bot, Brain, CheckCircle2, ChevronDown, ChevronRight, FileText, Info, Loader2, MessageSquare, User, Wrench, XCircle } from 'lucide-react';
import type { Delegate, InvocationTrace } from '../types.js';
import { compactId, title } from '../lib.js';
import { EmptyState } from './primitives.js';

export type TraceDetailsPanelProps = {
  traces: InvocationTrace[];
  delegates: Delegate[];
  scopeStep: number;
  scopeActor?: string | undefined;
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

export function TraceDetailsPanel({ traces, delegates, scopeStep, scopeActor, latestStep, open, onOpenChange }: TraceDetailsPanelProps) {
  const [scope, setScope] = useState<'step' | 'run'>('step');

  const scoped = useMemo(() => {
    const ordered = [...traces].sort(
      (a, b) => (a.stepSeq ?? 0) - (b.stepSeq ?? 0) || a.createdAt.localeCompare(b.createdAt),
    );
    if (scope === 'run') return ordered;
    return ordered.filter(
      (trace) => trace.stepSeq === scopeStep && (scopeActor === undefined || trace.delegateId === scopeActor),
    );
  }, [scope, scopeStep, scopeActor, traces]);

  const scopeLabel =
    scope === 'run' ? 'Entire run' : scopeActor !== undefined ? `${countryFor(scopeActor, delegates)} · Step ${scopeStep} of ${latestStep}` : `Step ${scopeStep} of ${latestStep}`;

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
            {scopeLabel} · {scoped.length} {scoped.length === 1 ? 'invocation' : 'invocations'}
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
            <EmptyState
              icon={<Wrench size={18} />}
              title={scopeActor !== undefined ? 'No invocations for this delegate.' : 'No provider invocations.'}
              text={
                scopeActor !== undefined
                  ? 'This activity produced no committed provider calls for its delegate.'
                  : 'This step produced no committed provider calls.'
              }
            />
          ) : (
            scoped.map((trace) => <TraceCard key={trace.invocationId} trace={trace} delegates={delegates} />)
          )}
        </div>
      ) : null}
    </section>
  );
}

type CardTab = 'details' | 'messages' | 'tools';

function TraceCard({ trace, delegates }: { trace: InvocationTrace; delegates: Delegate[] }) {
  // Default to the tab with substantive content: reasoning/plain messages win,
  // else tool calls, else the fact sheet. A trace whose assistant messages are
  // tool-call-only must not land on an empty-looking Messages tab.
  const hasSubstantiveMessages = trace.messages.some(
    (message) => message.role !== 'tool' && (message.reasoning !== null || message.content !== ''),
  );
  const [tab, setTab] = useState<CardTab>(hasSubstantiveMessages ? 'messages' : trace.toolCalls.length > 0 ? 'tools' : 'details');
  const firstAssistant = trace.messages.find((message) => message.role === 'assistant');
  const usage = trace.messages.map((message) => message.usage).find((item) => item.inputTokens !== null || item.outputTokens !== null) ?? null;
  const dotClass = trace.status === 'validated' ? 'c-completed' : trace.status === 'running' ? 'c-running' : 'c-failed';

  const facts: Array<{ label: string; value: string; mono?: boolean; title?: string }> = [
    { label: 'Delegate', value: countryFor(trace.delegateId, delegates) },
    { label: 'Reason', value: humanReason(trace.reason) },
    ...(trace.stepSeq !== null ? [{ label: 'Step', value: `Step ${trace.stepSeq}`, mono: true }] : []),
    { label: 'Status', value: title(trace.status) },
    ...(trace.phase !== null ? [{ label: 'Phase', value: title(trace.phase) }] : []),
    ...(trace.continuation !== null ? [{ label: 'Continuation', value: `#${trace.continuation}`, mono: true }] : []),
    ...(firstAssistant?.model !== null && firstAssistant?.model !== undefined ? [{ label: 'Model', value: firstAssistant.model, mono: true }] : []),
    ...(firstAssistant?.finishReason !== null && firstAssistant?.finishReason !== undefined ? [{ label: 'Finish reason', value: firstAssistant.finishReason }] : []),
    ...(usage !== null ? [{ label: 'Tokens', value: `${usage.inputTokens ?? '?'} in · ${usage.outputTokens ?? '?'} out${usage.cachedTokens !== null && usage.cachedTokens !== undefined ? ` · ${usage.cachedTokens} cached` : ''}`, mono: true }] : []),
    ...(trace.context !== null && trace.context !== undefined ? [{ label: 'Context', value: `${trace.context.estimatedTokens.toLocaleString()} tokens · ${trace.context.level}`, mono: true }] : []),
    ...(firstAssistant?.providerRequestId !== null && firstAssistant?.providerRequestId !== undefined
      ? [{ label: 'Provider request', value: compactId(firstAssistant.providerRequestId), mono: true, title: firstAssistant.providerRequestId }]
      : []),
    ...(firstAssistant?.adapter !== null && firstAssistant?.adapter !== undefined ? [{ label: 'Adapter', value: firstAssistant.adapter, mono: true }] : []),
    ...(trace.promptTemplateVersion !== null && trace.promptTemplateVersion !== undefined ? [{ label: 'Prompt template', value: trace.promptTemplateVersion, mono: true }] : []),
    { label: 'Invocation', value: compactId(trace.invocationId), mono: true, title: trace.invocationId },
  ];

  const messageLabel = trace.messages.length === 1 ? 'message' : 'messages';
  const toolLabel = trace.toolCalls.length === 1 ? 'tool' : 'tools';
  const toolStatusClass = (status: string) =>
    status === 'failed' || status === 'format_failure' ? 'failed' : status === 'running' ? 'running' : 'ok';
  const toolStatusIcon = (status: string) =>
    status === 'failed' || status === 'format_failure' ? (
      <XCircle size={12} />
    ) : status === 'running' ? (
      <Loader2 size={12} />
    ) : (
      <CheckCircle2 size={12} />
    );
  const roleIcon = (role: string) => (role === 'assistant' ? <Bot size={11} /> : role === 'tool' ? <Wrench size={11} /> : <User size={11} />);

  return (
    <article className="trace-card">
      <div className="trace-card__head">
        <span className={`call-row__dot ${dotClass}`} aria-hidden="true" />
        <b>{countryFor(trace.delegateId, delegates)}</b>
        <span className="trace-card__reason" title={humanReason(trace.reason)}>
          {humanReason(trace.reason)}
        </span>
        <span className="trace-card__meta">
          {trace.messages.length > 0 ? (
            <span className="trace-card__meta-item" title={`${trace.messages.length} ${messageLabel}`}>
              <MessageSquare size={11} />
              {trace.messages.length}
            </span>
          ) : null}
          {trace.toolCalls.length > 0 ? (
            <span className="trace-card__meta-item" title={`${trace.toolCalls.length} ${toolLabel}`}>
              <Wrench size={11} />
              {trace.toolCalls.length}
            </span>
          ) : null}
          {trace.stepSeq !== null ? <span className="trace-card__meta-step mono">Step {trace.stepSeq}</span> : null}
        </span>
      </div>
      <div className="trace-card__tabs" role="tablist" aria-label="Trace sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'details'}
          className={tab === 'details' ? 'is-active' : undefined}
          onClick={() => setTab('details')}
        >
          <Info size={12} />
          Details
        </button>
        {trace.messages.length > 0 ? (
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'messages'}
            className={tab === 'messages' ? 'is-active' : undefined}
            onClick={() => setTab('messages')}
          >
            <MessageSquare size={12} />
            Messages
            <b className="trace-card__tab-count">{trace.messages.length}</b>
          </button>
        ) : null}
        {trace.toolCalls.length > 0 ? (
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tools'}
            className={tab === 'tools' ? 'is-active' : undefined}
            onClick={() => setTab('tools')}
          >
            <Wrench size={12} />
            Tools
            <b className="trace-card__tab-count">{trace.toolCalls.length}</b>
          </button>
        ) : null}
      </div>
      <div className="trace-card__body">
        {tab === 'details' ? (
          <dl className="trace-facts">
            {facts.map((fact) => (
              <div className="trace-fact" key={fact.label} title={fact.title}>
                <span>{fact.label}</span>
                <b className={fact.mono === true ? 'mono' : undefined}>{fact.value}</b>
              </div>
            ))}
          </dl>
        ) : null}
        {tab === 'messages'
          ? trace.messages.map((message) => (
              <div className="trace-msg" key={`${message.role}-${message.messageOrder}`}>
                <div className="trace-msg__head">
                  <span className={`trace-msg__role trace-msg__role--${message.role}`}>
                    {roleIcon(message.role)}
                    {title(message.role)}
                  </span>
                  <span className="trace-msg__order">#{message.messageOrder}</span>
                  {message.model !== null && message.model !== firstAssistant?.model ? <span className="mono">{message.model}</span> : null}
                  {message.finishReason !== null ? <span className="trace-msg__finish">{message.finishReason}</span> : null}
                </div>
                {message.reasoning !== null ? (
                  <div className="trace-msg__reasoning">
                    <span className="trace-msg__label">
                      <Brain size={11} />
                      Reasoning
                    </span>
                    <pre>{message.reasoning}</pre>
                  </div>
                ) : null}
                {message.content !== '' ? (
                  <div className="trace-msg__content">
                    <span className="trace-msg__label">
                      <FileText size={11} />
                      Content
                    </span>
                    <pre>{message.content}</pre>
                  </div>
                ) : null}
                {message.reasoning === null && message.content === '' ? (
                  <div className="trace-msg__none">Tool call only — see the Tools tab</div>
                ) : null}
              </div>
            ))
          : null}
        {tab === 'tools'
          ? trace.toolCalls.map((call) => (
              <div className="trace-tool" key={call.providerCallId}>
                <div className="trace-tool__head">
                  <Wrench size={13} />
                  <b>{call.name}</b>
                  <span className={`trace-tool__status trace-tool__status--${toolStatusClass(call.status)}`}>
                    {toolStatusIcon(call.status)}
                    {title(call.status)}
                  </span>
                </div>
                {call.arguments !== undefined && call.arguments !== null ? (
                  <div className="trace-tool__block">
                    <span className="trace-msg__label">Arguments</span>
                    <pre className="trace-tool__json">{json(call.arguments)}</pre>
                  </div>
                ) : null}
                {call.result !== undefined && call.result !== null ? (
                  <div className="trace-tool__block">
                    <span className="trace-msg__label">Result</span>
                    <pre className="trace-tool__json">{json(call.result)}</pre>
                  </div>
                ) : null}
              </div>
            ))
          : null}
      </div>
    </article>
  );
}
