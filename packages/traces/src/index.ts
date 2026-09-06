/**
 * Structured trace parsing for the MUN agent harness.
 *
 * Pure, deterministic functions that turn the stored raw observability rows
 * (provider_messages, tool_calls, invocations, context_telemetry,
 * agent_sessions) into structured per-invocation traces: request snapshot,
 * provider-exposed reasoning, assistant messages, tool exchanges, usage and
 * context readings.
 *
 * Nothing here writes; every function is derived from the row inputs.
 */

export type TracePhase = 'preparation' | 'conference' | null;

export type ParsedUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
};

export type ParsedMessage = {
  role: 'assistant' | 'tool';
  messageOrder: number;
  createdAt: string;
  /** Normalized content: assistant text, or the tool result JSON for tool rows. */
  content: string;
  /** Assistant rows: tool call ids from the payload; tool rows: the answered call id. */
  toolCallIds: string[];
  /** Provider-exposed reasoning text (deepseek reasoning_content), or null. */
  reasoning: string | null;
  finishReason: string | null;
  providerRequestId: string | null;
  model: string | null;
  usage: ParsedUsage;
  /** Adapter fingerprint: 'deterministic-mock' | 'opencode-go-v1' | endpoint | null. */
  adapter: string | null;
};

export type ParsedToolCall = {
  providerCallId: string;
  name: string;
  arguments: unknown;
  result: unknown;
  status: string;
  createdAt: string;
  /** Stream-view summary of the result (set by projectStreamTraces); the
   * full view derives it client-side from `result` instead. */
  summary?: string | undefined;
};

export type InvocationTrace = {
  invocationId: string;
  delegateId: string;
  reason: string;
  status: string;
  stage: string;
  /** Committed resolution step that produced this invocation; null while staged. */
  stepSeq: number | null;
  phase: TracePhase;
  opportunityId: string | null;
  continuation: number | null;
  promptTemplateVersion: string | null;
  allowedToolNames: string[] | null;
  /** Activity nudge the delegate's prompt carried (reason + verbatim text); null when none. */
  nudge: { reason: string; text: string } | null;
  createdAt: string;
  messages: ParsedMessage[];
  toolCalls: ParsedToolCall[];
  context: { estimatedTokens: number; level: string } | null;
  summary: {
    messageCount: number;
    toolCallCount: number;
    distinctTools: string[];
    reasoningChunks: number;
    validated: boolean;
    failed: boolean;
  };
};

export type TraceRowInputs = {
  messages: Array<{
    id: string;
    session_id: string | null;
    invocation_id: string | null;
    message_order: number;
    role: string;
    normalized_content: string | null;
    normalized_payload_json: string | null;
    raw_request_json: string | null;
    raw_response_json: string | null;
    created_at: string;
  }>;
  toolCalls: Array<{
    id: string;
    invocation_id: string | null;
    provider_call_id: string;
    name: string;
    arguments_json: string;
    result_json: string;
    status: string;
    created_at: string;
  }>;
  invocations: Array<{
    id: string;
    delegate_id: string;
    reason: string;
    status: string;
    stage: string;
    step_seq: number | null;
    payload_json: string | null;
    created_at: string;
  }>;
  context: Array<{ invocation_id: string; estimated_tokens: number; level: string }>;
  sessions: Array<{ id: string; phase: string }>;
};

const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const asArray = (value: unknown): unknown[] | null =>
  Array.isArray(value) ? value : null;

const asString = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

const parseJson = (raw: string | null): unknown => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

/** Normalize a reasoning payload to one text block: string | string[] | block list. */
const normalizeReasoning = (value: unknown): string | null => {
  const text = asString(value);
  if (text !== null) return text;
  const list = asArray(value);
  if (list === null) return null;
  const parts = list
    .map((item) => {
      const direct = asString(item);
      if (direct !== null) return direct;
      const block = asObject(item);
      if (block !== null) {
        const inner = asString(block.text) ?? asString(block.content) ?? asString(block.thought);
        if (inner !== null) return inner;
      }
      return null;
    })
    .filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join('\n\n') : null;
};

/** Extract reasoning from the raw response body (real adapter + _harness envelope). */
const extractReasoning = (rawResponse: unknown): string | null => {
  const body = asObject(rawResponse);
  if (body === null) return null;
  const harness = asObject(body._harness);
  const harnessReasoning = harness === null ? null : asString(harness.exposed_reasoning);
  if (harnessReasoning !== null) return harnessReasoning;
  // pi-ai adapters (openai-completions / opencode-go) return the assistant
  // envelope {assistant:{reasoning_content}} — no choices array. Without
  // this read, every streamed-reasoning call parses as reasoning: null and
  // the main-stream reasoning rows silently disappear.
  const assistant = asObject(body.assistant);
  const assistantReasoning = assistant === null ? null : asString(assistant.reasoning_content) ?? asString(assistant.reasoning);
  if (assistantReasoning !== null) return assistantReasoning;
  const choices = asArray(body.choices);
  if (choices !== null) {
    for (const choice of choices) {
      const message = asObject(asObject(choice)?.message);
      if (message === null) continue;
      const found = asString(message.reasoning_content) ?? asString(message.reasoning) ?? normalizeReasoning(message.reasoning);
      if (found !== null) return found;
    }
  }
  return normalizeReasoning(body.reasoning);
};

const extractUsage = (rawResponse: unknown): ParsedUsage => {
  const body = asObject(rawResponse);
  const usage = asObject(body?.usage);
  if (usage === null) {
    const harness = asObject(body?._harness);
    const harnessUsage = asObject(harness?.usage);
    if (harnessUsage === null) return { inputTokens: null, outputTokens: null, cachedTokens: null };
    const details = asObject(harnessUsage.prompt_tokens_details);
    const cached = asNumber(harnessUsage.cached_tokens) ?? (details === null ? null : asNumber(details.cached_tokens));
    return {
      inputTokens: asNumber(harnessUsage.prompt_tokens),
      outputTokens: asNumber(harnessUsage.completion_tokens),
      cachedTokens: cached,
    };
  }
  const details = asObject(usage.prompt_tokens_details);
  const cached = asNumber(usage.cached_tokens) ?? (details === null ? null : asNumber(details.cached_tokens));
  return {
    inputTokens: asNumber(usage.prompt_tokens),
    outputTokens: asNumber(usage.completion_tokens),
    cachedTokens: cached,
  };
};

const asNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const extractToolCalls = (normalizedPayload: unknown, rawResponse: unknown): Array<{ id: string; name: string; arguments: unknown }> => {
  const fromNormalized = asObject(normalizedPayload);
  const normalizedCalls = asArray(fromNormalized?.toolCalls);
  if (normalizedCalls !== null) {
    const mapped = normalizedCalls.map((call): { id: string; name: string; arguments: unknown } | null => {
      const item = asObject(call);
      const id = asString(item?.id);
      if (item === null || id === null) return null;
      return { id, name: asString(item.name) ?? 'unknown', arguments: item.arguments };
    }).filter((call): call is { id: string; name: string; arguments: unknown } => call !== null);
    if (mapped.length > 0) return mapped;
  }
  const body = asObject(rawResponse);
  const choices = asArray(body?.choices);
  const message = choices === null ? null : asObject(asObject(choices[0])?.message);
  const calls = asArray(message?.tool_calls);
  if (calls === null) return [];
  const mapped = calls.map((call): { id: string; name: string; arguments: unknown } | null => {
    const item = asObject(call);
    const id = asString(item?.id);
    const fn = asObject(item?.function);
    if (item === null || id === null || fn === null) return null;
    const parsed = parseJson(asString(fn.arguments) ?? null);
    return { id, name: asString(fn.name) ?? 'unknown', arguments: parsed ?? null };
  }).filter((call): call is { id: string; name: string; arguments: unknown } => call !== null);
  return mapped;
};

const extractFinishReason = (rawResponse: unknown): string | null => {
  const body = asObject(rawResponse);
  if (body === null) return null;
  const harness = asObject(body._harness);
  const harnessReason = asString(harness?.finish_reason);
  if (harnessReason !== null) return harnessReason;
  // pi-ai envelope: stopReason sits on the assistant block.
  const assistant = asObject(body.assistant);
  const assistantReason = asString(assistant?.stopReason) ?? asString(assistant?.rawStopReason);
  if (assistantReason !== null) return assistantReason;
  const choices = asArray(body.choices);
  const first = asObject(choices?.[0]);
  return asString(first?.finish_reason);
};

const extractProviderRequestId = (rawResponse: unknown): string | null => {
  const body = asObject(rawResponse);
  if (body === null) return null;
  const harness = asObject(body._harness);
  return asString(harness?.provider_request_id) ?? asString(body.id);
};

const extractModel = (rawResponse: unknown, rawRequest: unknown): string | null => {
  const body = asObject(rawResponse);
  // pi-ai envelope: the model sits on the assistant block (body.model is
  // absent there).
  const assistant = asObject(body?.assistant);
  const assistantModel = asString(assistant?.responseModel) ?? asString(assistant?.model);
  if (assistantModel !== null) return assistantModel;
  const model = asString(body?.model);
  if (model !== null) return model;
  const request = asObject(rawRequest);
  const requestBody = asObject(request?.body);
  return asString(requestBody?.model) ?? asString(request?.model);
};

const extractAdapter = (rawRequest: unknown): string | null => {
  const request = asObject(rawRequest);
  if (request === null) return null;
  const adapter = asString(request.adapter);
  if (adapter !== null) return adapter;
  const endpoint = asString(request.endpoint);
  if (endpoint !== null) return endpoint.includes('opencode') ? 'opencode-go-v1' : endpoint;
  return null;
};

const parseInvocationPayload = (payloadJson: string | null): { opportunityId: string | null; continuation: number | null; promptTemplateVersion: string | null; allowedToolNames: string[] | null; nudge: { reason: string; text: string } | null } => {
  const payload = asObject(parseJson(payloadJson));
  if (payload === null) return { opportunityId: null, continuation: null, promptTemplateVersion: null, allowedToolNames: null, nudge: null };
  // The invocation prompt embeds the activity nudge as an ACTIVITY_NUDGE
  // marker in the user turn (prompt-context.ts buildNudge). Surface it so
  // the operator stream can show the exact instructions the delegate saw.
  let nudge: { reason: string; text: string } | null = null;
  for (const item of asArray(payload.messages) ?? []) {
    const message = asObject(item);
    const content = asString(message?.content);
    if (message === null || content === null || !content.includes('ACTIVITY_NUDGE')) continue;
    const start = content.indexOf('{');
    if (start === -1) continue;
    // Brace-depth scan: the user turn continues past the JSON blob, so
    // lastIndexOf('}') would grab the wrong closing brace.
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let index = start; index < content.length; index += 1) {
      const char = content[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }
    if (end === -1) continue;
    const parsed = asObject(parseJson(content.slice(start, end + 1)));
    const reason = asString(parsed?.reason);
    const text = asString(parsed?.text);
    if (reason !== null && text !== null) {
      nudge = { reason, text };
      break;
    }
  }
  return {
    opportunityId: asString(payload.opportunityId),
    continuation: asNumber(payload.continuation),
    promptTemplateVersion: asString(payload.promptTemplateVersion),
    allowedToolNames: asArray(payload.allowedToolNames)?.map((name) => asString(name)).filter((name): name is string => name !== null) ?? null,
    nudge,
  };
};

/** Parse one provider message row into its structured shape. */
export function parseMessage(row: TraceRowInputs['messages'][number]): ParsedMessage {
  const payload = asObject(parseJson(row.normalized_payload_json));
  const request = parseJson(row.raw_request_json);
  const response = parseJson(row.raw_response_json);
  const toolCalls = extractToolCalls(payload, response);
  const toolCallIds =
    row.role === 'tool'
      ? [asString(payload?.toolCallId) ?? row.id.replace(/^pmsg_tool_/, '')]
      : toolCalls.map((call) => call.id);
  return {
    role: row.role === 'tool' ? 'tool' : 'assistant',
    messageOrder: row.message_order,
    createdAt: row.created_at,
    content: asString(payload?.content) ?? row.normalized_content ?? '',
    toolCallIds,
    reasoning: extractReasoning(response),
    finishReason: extractFinishReason(response),
    providerRequestId: extractProviderRequestId(response),
    model: extractModel(response, request),
    usage: extractUsage(response),
    adapter: extractAdapter(request),
  };
}

/** Parse one invocation and everything recorded under it. */
export function parseInvocationTrace(
  invocation: TraceRowInputs['invocations'][number],
  messages: TraceRowInputs['messages'],
  toolCalls: TraceRowInputs['toolCalls'],
  context: TraceRowInputs['context'],
  sessions: TraceRowInputs['sessions'],
): InvocationTrace {
  // §audit PERF-10: index once per call — filtering the full collections
  // per invocation is quadratic in stored rows.
  return parseInvocationTraceIndexed(
    invocation,
    messages
      .filter((message) => message.invocation_id === invocation.id)
      .sort((a, b) => a.message_order - b.message_order || a.created_at.localeCompare(b.created_at)),
    toolCalls
      .filter((tool) => tool.invocation_id === invocation.id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)),
    context.find((reading) => reading.invocation_id === invocation.id),
    new Map(sessions.map((session): [string, string] => [session.id, session.phase])),
  );
}

/** §audit PERF-10: the indexed core — callers pre-slice rows and pre-build
 * the phase map once, making full-run parsing linear in stored rows. */
export function parseInvocationTraceIndexed(
  invocation: TraceRowInputs['invocations'][number],
  invocationMessages: Array<TraceRowInputs['messages'][number]>,
  invocationTools: Array<TraceRowInputs['toolCalls'][number]>,
  contextRow: TraceRowInputs['context'][number] | undefined,
  sessionPhase: Map<string, string>,
): InvocationTrace {
  const parsedMessages = invocationMessages.map(parseMessage);
  const parsedTools = invocationTools.map((tool) => ({
    providerCallId: tool.provider_call_id,
    name: tool.name,
    arguments: parseJson(tool.arguments_json) ?? tool.arguments_json,
    result: parseJson(tool.result_json) ?? tool.result_json,
    status: tool.status,
    createdAt: tool.created_at,
  }));
  const phaseRow = invocationMessages
    .map((message) => (message.session_id === null ? null : sessionPhase.get(message.session_id)))
    .find((phase): phase is 'preparation' | 'conference' => phase === 'preparation' || phase === 'conference');
  const payload = parseInvocationPayload(invocation.payload_json);
  const distinctTools = [...new Set(parsedTools.map((tool) => tool.name))];
  const reasoningChunks = parsedMessages.filter((message) => message.reasoning !== null).length;
  return {
    invocationId: invocation.id,
    delegateId: invocation.delegate_id,
    reason: invocation.reason,
    status: invocation.status,
    stage: invocation.stage,
    stepSeq: invocation.step_seq,
    phase: phaseRow ?? null,
    opportunityId: payload.opportunityId,
    continuation: payload.continuation,
    promptTemplateVersion: payload.promptTemplateVersion,
    allowedToolNames: payload.allowedToolNames,
    nudge: payload.nudge,
    createdAt: invocation.created_at,
    messages: parsedMessages,
    toolCalls: parsedTools,
    context: contextRow === undefined ? null : { estimatedTokens: contextRow.estimated_tokens, level: contextRow.level },
    summary: {
      messageCount: parsedMessages.length,
      toolCallCount: parsedTools.length,
      distinctTools,
      reasoningChunks,
      validated: invocation.status === 'validated',
      failed: invocation.status === 'failed' || invocation.status === 'format_failure',
    },
  };
}

/** Parse a full run's stored rows into ordered per-invocation traces.
 * §audit PERF-10: rows are indexed by invocation once; parsing is linear. */
export function parseRunTraces(inputs: TraceRowInputs): InvocationTrace[] {
  const invocations = [...inputs.invocations].sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
  );
  const messagesByInvocation = new Map<string, Array<TraceRowInputs['messages'][number]>>();
  for (const message of inputs.messages) {
    if (message.invocation_id === null) continue;
    const list = messagesByInvocation.get(message.invocation_id) ?? [];
    list.push(message);
    messagesByInvocation.set(message.invocation_id, list);
  }
  const toolsByInvocation = new Map<string, Array<TraceRowInputs['toolCalls'][number]>>();
  for (const tool of inputs.toolCalls) {
    if (tool.invocation_id === null) continue;
    const list = toolsByInvocation.get(tool.invocation_id) ?? [];
    list.push(tool);
    toolsByInvocation.set(tool.invocation_id, list);
  }
  const contextByInvocation = new Map<string, TraceRowInputs['context'][number]>();
  for (const reading of inputs.context) {
    if (reading.invocation_id !== null) contextByInvocation.set(reading.invocation_id, reading);
  }
  const phaseBySession = new Map(inputs.sessions.map((session): [string, string] => [session.id, session.phase]));
  const traces: InvocationTrace[] = [];
  for (const invocation of invocations) {
    const invocationMessages = (messagesByInvocation.get(invocation.id) ?? [])
      .sort((a, b) => a.message_order - b.message_order || a.created_at.localeCompare(b.created_at));
    const invocationTools = (toolsByInvocation.get(invocation.id) ?? [])
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    traces.push(parseInvocationTraceIndexed(
      invocation,
      invocationMessages,
      invocationTools,
      contextByInvocation.get(invocation.id),
      phaseBySession,
    ));
  }
  return traces;
}

/** One-line summary of a tool result, derived from the recorded payload only.
// ponytail: rule set mirrors the web toolSummaryFor
// (apps/web/src/committeeWorkspace.model.ts) — the stream view ships the
// summary string so both agree; change both together. */
export function summarizeToolValue(result: unknown, toolName: string): string | undefined {
  if (result === null || result === undefined || typeof result !== 'object') return undefined;
  const record = result as { ok?: unknown; data?: unknown; error?: { message?: unknown } };
  if (record.ok === false) {
    const message = typeof record.error?.message === 'string' ? record.error.message : undefined;
    if (!message) return 'Operation failed';
    return message.length > 140 ? `${message.slice(0, 140)}…` : message;
  }
  const data = record.data as Record<string, unknown> | undefined;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.notes)) return `Retrieved ${data.notes.length} ${data.notes.length === 1 ? 'note' : 'notes'}`;
    if (Array.isArray(data.events)) return `Read ${data.events.length} transcript ${data.events.length === 1 ? 'event' : 'events'}`;
    if (Array.isArray(data.results)) return `Found ${data.results.length} ${data.results.length === 1 ? 'source' : 'sources'}`;
    if (typeof data.revision === 'number') {
      if (typeof data.codePoints === 'number') return `Staged revision ${data.revision} · ${data.codePoints} code points`;
      return `Revision ${data.revision}`;
    }
    if (typeof data.title === 'string') return `Read "${data.title}"`;
    if (data.phase !== undefined) return 'Inspected committee state';
    if (data.staged === true) return 'Staged for the committee record';
  }
  return TERMINAL_TOOL_SUMMARIES[toolName];
}

const TERMINAL_TOOL_SUMMARIES: Record<string, string> = {
  give_speech: 'Speech submitted for the record',
  cast_vote: 'Vote submitted',
  request_floor: 'Floor request submitted',
  raise_motion: 'Motion submitted',
  raise_point: 'Point raised',
  answer_point: 'Point answered',
  end_turn: 'Turn ended',
  end_preparation: 'Preparation ended',
};

/** JSON-string entry point with the web toolSummaryFor semantics: unparsable
 * or empty input yields undefined (never a throw). */
export function summarizeToolResult(resultJson: string, toolName: string): string | undefined {
  if (resultJson === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson) as unknown;
  } catch {
    return undefined;
  }
  return summarizeToolValue(parsed, toolName);
}

/** Stream view of run-wide traces: everything the main proceedings stream
 * renders (reasoning text, tool atoms + summaries, nudges) and nothing it
 * doesn't (message content, tool arguments/results, allowed tools, context).
 * Returns InvocationTrace[] so stream consumers keep their types; detail
 * surfaces (Diagnostics, preparation desk) keep fetching the full view. */
export function projectStreamTraces(traces: InvocationTrace[]): InvocationTrace[] {
  return traces.map((trace) => ({
    ...trace,
    allowedToolNames: null,
    context: null,
    messages: trace.messages.map((message) => ({ ...message, content: '', toolCallIds: [] })),
    toolCalls: trace.toolCalls.map((call) => ({
      ...call,
      arguments: {},
      result: null,
      summary: summarizeToolValue(call.result, call.name),
    })),
  }));
}
