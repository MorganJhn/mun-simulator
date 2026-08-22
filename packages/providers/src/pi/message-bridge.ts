import type { AssistantMessage, AssistantMessageEvent, Context, Message, Tool, Usage } from '@earendil-works/pi-ai';
import type { ProviderCallResult, ProviderMessage, ProviderStreamEvent } from '../types.js';
import { redactSecrets } from '../redaction.js';

const PERSISTED_TIMESTAMP = 0;

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPiTool(tool: Record<string, unknown>): Tool {
  if (tool.type !== 'function' || !isRecord(tool.function)) {
    throw new TypeError('Pi tools must use the OpenAI function-tool shape.');
  }
  const definition = tool.function;
  if (typeof definition.name !== 'string' || !isRecord(definition.parameters)) {
    throw new TypeError('Pi function tools require a name and object parameter schema.');
  }
  return {
    name: definition.name,
    description: typeof definition.description === 'string' ? definition.description : '',
    parameters: definition.parameters,
    ...(definition.strict === true ? { constrainedSampling: { type: 'json_schema' as const, strict: 'require' as const } } : {}),
  };
}

export function toPiContext(messages: ProviderMessage[], tools?: Array<Record<string, unknown>>): Context {
  const systemMessages: string[] = [];
  const converted: Message[] = [];
  const toolNames = new Map<string, string>();

  for (const message of messages) {
    if (message.role === 'system') {
      systemMessages.push(message.content);
      continue;
    }
    if (message.role === 'user') {
      converted.push({ role: 'user', content: message.content, timestamp: PERSISTED_TIMESTAMP });
      continue;
    }
    if (message.role === 'assistant') {
      const toolCalls = message.toolCalls ?? [];
      for (const call of toolCalls) toolNames.set(call.id, call.name);
      converted.push({
        role: 'assistant',
        content: [
          ...(message.content ? [{ type: 'text' as const, text: message.content }] : []),
          ...toolCalls.map((call) => ({ type: 'toolCall' as const, id: call.id, name: call.name, arguments: call.arguments })),
        ],
        api: 'openai-completions',
        provider: 'harness',
        model: 'persisted-history',
        usage: emptyUsage(),
        stopReason: toolCalls.length ? 'toolUse' : 'stop',
        timestamp: PERSISTED_TIMESTAMP,
      });
      continue;
    }

    const toolCallId = message.toolCallId ?? '';
    converted.push({
      role: 'toolResult',
      toolCallId,
      toolName: toolNames.get(toolCallId) ?? '',
      content: [{ type: 'text', text: message.content }],
      isError: false,
      timestamp: PERSISTED_TIMESTAMP,
    });
  }

  return {
    messages: converted,
    ...(systemMessages.length ? { systemPrompt: systemMessages.join('\n\n') } : {}),
    ...(tools !== undefined ? { tools: tools.map(toPiTool) } : {}),
  };
}

export class PiAssistantMessageError extends Error {
  readonly api: string;
  readonly provider: string;
  readonly model: string;
  readonly stopReason: 'error' | 'aborted';
  readonly responseId: string | undefined;
  readonly rawStopReason: string | undefined;
  readonly diagnostics: Array<{ type: string; code?: string | number }>;

  constructor(message: AssistantMessage & { stopReason: 'error' | 'aborted' }) {
    super(message.errorMessage ?? `Pi assistant stopped with reason ${message.stopReason}.`);
    this.name = 'PiAssistantMessageError';
    this.api = message.api;
    this.provider = message.provider;
    this.model = message.model;
    this.stopReason = message.stopReason;
    this.responseId = message.responseId;
    this.rawStopReason = message.rawStopReason;
    this.diagnostics = (message.diagnostics ?? []).map((diagnostic) => ({
      type: diagnostic.type,
      ...(typeof diagnostic.error?.code === 'string' || typeof diagnostic.error?.code === 'number'
        ? { code: diagnostic.error.code }
        : {}),
    }));
  }
}

export function toProviderCallResult(
  message: AssistantMessage,
  rawRequest: Record<string, unknown> = {},
  rawResponse: Record<string, unknown> = {},
): ProviderCallResult {
  if (message.stopReason === 'error' || message.stopReason === 'aborted') {
    throw new PiAssistantMessageError(message as AssistantMessage & { stopReason: 'error' | 'aborted' });
  }
  if (message.errorMessage !== undefined) throw new Error(message.errorMessage);
  // ponytail: gateway can return 200 with empty body — no text, no toolCalls, no thinking is transient, not a terminal answer; retry via transport
  const hasText = message.content.some((b) => b.type === 'text' && String((b as { text?: string }).text ?? '').trim().length > 0);
  const hasThinking = message.content.some((b) => b.type === 'thinking' && String((b as { thinking?: string }).thinking ?? '').trim().length > 0);
  const hasToolCall = message.content.some((b) => b.type === 'toolCall');
  if (!hasText && !hasThinking && !hasToolCall) {
    throw Object.assign(new Error('Provider returned an empty response.'), { code: 'provider_transport' });
  }

  const content = message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  const reasoning = message.content
    .filter((block) => block.type === 'thinking')
    .map((block) => block.thinking)
    .join('');
  const toolCalls = message.content
    .filter((block) => block.type === 'toolCall')
    .map((block) => ({ id: block.id, name: block.name, arguments: block.arguments }));

  return {
    content,
    toolCalls,
    rawRequest: redactSecrets(rawRequest) as Record<string, unknown>,
    rawResponse: redactSecrets(rawResponse) as Record<string, unknown>,
    usage: {
      inputTokens: message.usage.input,
      outputTokens: message.usage.output,
      cachedTokens: message.usage.cacheRead,
    },
    finishReason: message.stopReason === 'toolUse' ? 'tool_calls' : message.stopReason,
    ...(message.responseId !== undefined ? { providerRequestId: message.responseId } : {}),
    ...(reasoning ? { exposedReasoning: reasoning } : {}),
  };
}

export function toProviderStreamEvent(event: AssistantMessageEvent): ProviderStreamEvent | undefined {
  if (event.type === 'text_delta') return { channel: 'output', content: event.delta };
  if (event.type === 'thinking_delta') return { channel: 'reasoning', content: event.delta };
  if (event.type !== 'toolcall_start') return undefined;
  const toolCall = event.partial.content[event.contentIndex];
  return toolCall?.type === 'toolCall' ? { channel: 'tool', content: toolCall.name } : undefined;
}
