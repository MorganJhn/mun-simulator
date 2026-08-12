import type { ProviderAdapter, ProviderCallInput, ProviderCallResult, ProviderStreamEvent, TokenCountMethod } from './types.js';
import { serializeMessages } from './message-serialization.js';
import { redactSecrets } from './redaction.js';
import { ProviderHttpError, providerFailureCodeForStatus } from './http-error.js';
import { OpportunityDeadlineExceededError, abortableSleep, abortReasonError, remainingMs, requestSignal } from '../../domain/src/cancellation.js';

type StreamTool = { id: string; name: string; arguments: string };

export class OpenAIStreamAccumulator {
  private content = '';
  private reasoning = '';
  private finishReason: string | undefined;
  private usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  private readonly tools = new Map<number, StreamTool>();

  constructor(private readonly emit: (event: ProviderStreamEvent) => void) {}

  push(raw: Record<string, unknown>): void {
    const choice = (raw.choices as Array<Record<string, unknown>> | undefined)?.[0];
    const delta = (choice?.delta ?? {}) as Record<string, unknown>;
    const output = typeof delta.content === 'string' ? delta.content : '';
    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : '';
    if (reasoning) { this.reasoning += reasoning; this.emit({ channel: 'reasoning', content: reasoning }); }
    if (output) { this.content += output; this.emit({ channel: 'output', content: output }); }
    const toolDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls as Array<Record<string, unknown>> : [];
    for (const item of toolDeltas) {
      const index = Number(item.index ?? 0);
      const fn = (item.function ?? {}) as Record<string, unknown>;
      const previous = this.tools.get(index) ?? { id: '', name: '', arguments: '' };
      const next = { id: previous.id + String(item.id ?? ''), name: previous.name + String(fn.name ?? ''), arguments: previous.arguments + String(fn.arguments ?? '') };
      this.tools.set(index, next);
      if (!previous.name && next.name) this.emit({ channel: 'tool', content: next.name });
    }
    if (typeof choice?.finish_reason === 'string') this.finishReason = choice.finish_reason;
    const usage = (raw.usage ?? {}) as Record<string, unknown>;
    const details = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
    if (Object.keys(usage).length) this.usage = { inputTokens: Number(usage.prompt_tokens ?? 0), outputTokens: Number(usage.completion_tokens ?? 0), cachedTokens: Number(details.cached_tokens ?? 0) };
  }

  result(): Pick<ProviderCallResult, 'content' | 'toolCalls' | 'usage' | 'finishReason' | 'exposedReasoning'> {
    const toolCalls = [...this.tools.entries()].sort(([a], [b]) => a - b).map(([, tool]) => {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tool.arguments || '{}') as Record<string, unknown>; } catch { args = {}; }
      return { id: tool.id, name: tool.name, arguments: args };
    });
    return { content: this.content, toolCalls, usage: this.usage, ...(this.finishReason ? { finishReason: this.finishReason } : {}), ...(this.reasoning ? { exposedReasoning: this.reasoning } : {}) };
  }
}

export class OpenCodeGoAdapter implements ProviderAdapter {
  readonly id = 'opencode-go-v1';
  constructor(private readonly apiKey: string | undefined, private readonly endpoint = 'https://opencode.ai/zen/go/v1', private readonly model = 'deepseek-v4-flash') {}
  // §audit SEC-01: the credential is attached ONLY when the profile policy
  // supplied one; redirects are rejected outright so a privileged header
  // can never be forwarded to a different origin.
  private requestHeaders(correlationId?: string): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;
    if (correlationId) headers['X-Request-ID'] = correlationId;
    return headers;
  }
  private async streamingComplete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const body = { model: this.model, reasoning_effort: input.reasoningEffort ?? 'high', messages: serializeMessages(input.messages ?? [{ role: 'user', content: `You are a human MUN delegate. Use the available tool protocol for ${input.reason}.` }]), tools: input.tools, tool_choice: 'auto', max_tokens: input.maxOutputTokens ?? 8192, stream: true, stream_options: { include_usage: true } };
    const attempts = Math.max(1, Math.min(5, input.maxAttempts ?? 3));
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const remaining = remainingMs(input.deadlineAt);
      if (remaining <= 0) throw new OpportunityDeadlineExceededError();
      const deadline = requestSignal(input.signal, remaining);
      const requestTimeout = AbortSignal.timeout(Math.min(input.perRequestTimeoutMs, remaining));
      const composed = AbortSignal.any([deadline.signal, requestTimeout]);
      try {
        const response = await fetch(`${this.endpoint}/chat/completions`, { method: 'POST', headers: this.requestHeaders(input.correlationId), redirect: 'error', body: JSON.stringify(body), signal: composed });
        if (!response.ok) {
          const snippet = await response.text().then((text) => text.slice(0, 200)).catch(() => '');
          const retryAfter = response.headers.get('retry-after');
          const retryAfterSeconds = Number.isFinite(Number(retryAfter)) && Number(retryAfter) > 0 ? Number(retryAfter) : undefined;
          // §17: one typed error carries status + snippet + retry-after; the
          // retry decision reads the structured code/status, never message text.
          const error = new ProviderHttpError(providerFailureCodeForStatus(response.status), `Provider request failed: ${response.status}${snippet ? ` (${snippet})` : ''}`, { status: response.status, ...(snippet ? { responseSnippet: snippet } : {}), ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) });
          // §transient-400: the gateway has been observed to reject an
          // otherwise valid request with a plain 400 under load — retry
          // 400s with a longer backoff and an extra budget (a structural
          // 400 repeats identically and is then surfaced unchanged, now
          // carrying the gateway's own reason in the message).
          const retryable400 = response.status === 400;
          const configurationRejected = error.code === 'provider_configuration';
          const deterministicRejected = error.code === 'provider_request_rejected' && !retryable400;
          if (deterministicRejected || configurationRejected) throw error;
          lastError = error;
          const budget = retryable400 ? attempts + 2 : attempts;
          if (attempt + 1 < budget) {
            const backoff = retryAfterSeconds !== undefined ? Math.min(retryAfterSeconds, 60) * 1000 : (retryable400 ? (attempt + 1) * 4000 : (attempt + 1) * 1000);
            await abortableSleep(Math.min(backoff, remainingMs(input.deadlineAt)), input.signal);
            continue;
          }
          throw error;
        }
        if (!response.body || !String(response.headers.get('content-type')).includes('text/event-stream')) {
          const { onEvent: _onEvent, ...fallbackInput } = input;
          return this.complete(fallbackInput);
        }
        const accumulator = new OpenAIStreamAccumulator(input.onEvent!);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        while (true) {
          const idle = AbortSignal.timeout(Math.max(1_000, input.streamingIdleTimeoutMs ?? 60_000));
          const read = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => idle.addEventListener('abort', () => reject(Object.assign(new Error('Provider stream became idle.'), { code: 'provider_timeout' })), { once: true })),
          ]);
          if (read.done) break;
          pending += decoder.decode(read.value, { stream: true });
          const lines = pending.split(/\r?\n/);
          pending = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            accumulator.push(JSON.parse(data) as Record<string, unknown>);
          }
        }
        const result = accumulator.result();
        const providerRequestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');
        return { ...result, rawRequest: { endpoint: this.endpoint, authorization: '[REDACTED]', body }, rawResponse: { streamed: true }, ...(providerRequestId ? { providerRequestId } : {}) };
      } catch (error) {
        if (deadline.signal.aborted) throw deadline.signal.reason instanceof Error ? deadline.signal.reason : abortReasonError(deadline.signal.reason);
        if (input.signal.aborted) throw abortReasonError(input.signal.reason);
        lastError = error;
        // §17: the transient-400 classification reads the typed error's
        // structured status — never a regex over the message.
        const httpError = error instanceof ProviderHttpError ? error : undefined;
        const transient400 = httpError?.status === 400;
        const rejected = httpError !== undefined && httpError.status !== 400 && httpError.status !== undefined && httpError.status < 500;
        const effectiveBudget = transient400 ? attempts + 2 : attempts;
        if (rejected || attempt + 1 >= effectiveBudget) throw error;
        await abortableSleep(Math.min((attempt + 1) * 4000, remainingMs(input.deadlineAt)), input.signal);
      } finally { deadline.dispose(); }
    }
    throw lastError instanceof Error ? lastError : Object.assign(new Error('Provider request failed.'), { code: 'provider_transport' });
  }

  async complete(input: ProviderCallInput): Promise<ProviderCallResult> { if (input.onEvent) return this.streamingComplete(input); const body={ model:this.model, reasoning_effort:input.reasoningEffort??'high', messages:serializeMessages(input.messages??[{ role:'user',content:`You are a human MUN delegate. Use the available tool protocol for ${input.reason}.` }]), tools:input.tools, tool_choice:'auto', max_tokens:input.maxOutputTokens??8192, stream:false }; let lastError:unknown; const maxAttempts=Math.max(1,Math.min(5,input.maxAttempts??3)); for(let attempt=0;attempt<maxAttempts;attempt+=1){
    // §5.4: recalculate the remaining deadline before every operation.
    const remaining=remainingMs(input.deadlineAt);if(remaining<=0)throw new OpportunityDeadlineExceededError();
    // One absolute-deadline signal: aborts at the deadline or when the
    // attempt signal aborts. The per-request timeout is clamped to the
    // remaining deadline and never resets it.
    const deadline=requestSignal(input.signal,remaining);
    const perRequest=AbortSignal.timeout(Math.min(input.perRequestTimeoutMs,remaining));
    const composed=AbortSignal.any([deadline.signal,perRequest]);
    try{
      const response=await fetch(`${this.endpoint}/chat/completions`,{method:'POST',headers:this.requestHeaders(input.correlationId??`${input.runSeed}-${input.delegateId}-${input.opportunityId}`),redirect:'error',body:JSON.stringify(body),signal:composed});if(!response.ok){const snippet=await response.text().then((text)=>text.slice(0,200)).catch(()=>'');const retryAfter=response.headers.get('retry-after');const retryAfterSeconds=Number.isFinite(Number(retryAfter))&&Number(retryAfter)>0?Number(retryAfter):undefined;// §17: one typed error; retry decisions read structured code/status.
      const error=new ProviderHttpError(providerFailureCodeForStatus(response.status),`Provider request failed: ${response.status}${snippet?` (${snippet})`:''}`,{status:response.status,...(snippet?{responseSnippet:snippet}:{}),...(retryAfterSeconds!==undefined?{retryAfterSeconds}:{})});
      const retryable400=response.status===400;const configurationRejected=error.code==='provider_configuration';const deterministicRejected=error.code==='provider_request_rejected'&&!retryable400;if(deterministicRejected||configurationRejected)throw error;lastError=error;const budget=retryable400?maxAttempts+2:maxAttempts;if(attempt+1<budget){const backoff=retryAfterSeconds!==undefined?Math.min(retryAfterSeconds,60)*1000:response.status===400?(attempt+1)*4000:Math.min(Math.pow(2,attempt)*1000,8000);await abortableSleep(Math.min(backoff,remainingMs(input.deadlineAt)),input.signal);continue;}throw error;}const raw=await response.json() as Record<string,unknown>;const choice=(raw.choices as Array<Record<string,unknown>>|undefined)?.[0]??{};const message=(choice.message??{}) as Record<string,unknown>;const calls=Array.isArray(message.tool_calls)?message.tool_calls:[];const toolCalls=calls.map((item)=>{const call=item as Record<string,unknown>;const fn=(call.function??{}) as Record<string,unknown>;let args:Record<string,unknown>={};try{args=JSON.parse(String(fn.arguments??'{}')) as Record<string,unknown>;}catch{args={};}return{id:String(call.id),name:String(fn.name),arguments:args};});const usage=(raw.usage??{}) as Record<string,unknown>;const details=(usage.prompt_tokens_details??{}) as Record<string,unknown>;const reasoning=message.reasoning??message.reasoning_content??raw.reasoning;const finishReason=typeof choice.finish_reason==='string'?choice.finish_reason:undefined;const providerRequestId=response.headers.get('x-request-id')??response.headers.get('request-id')??undefined;const rawResponse={...(redactSecrets(raw) as Record<string,unknown>),_harness:{...(finishReason===undefined?{}:{finish_reason:finishReason}),...(providerRequestId===undefined?{}:{provider_request_id:providerRequestId}),...(reasoning===undefined?{}:{exposed_reasoning:reasoning})}};return{content:String(message.content??''),toolCalls,rawRequest:{endpoint:this.endpoint,authorization:'[REDACTED]',body},rawResponse,usage:{inputTokens:Number(usage.prompt_tokens??0),outputTokens:Number(usage.completion_tokens??0),cachedTokens:Number(details.cached_tokens??0)},...(finishReason===undefined?{}:{finishReason}),...(providerRequestId===undefined?{}:{providerRequestId}),...(reasoning===undefined?{}:{exposedReasoning:reasoning})};}
    catch(error){
      // The deadline timer fired: the absolute opportunity expired — no retry.
      if(deadline.signal.aborted)throw deadline.signal.reason instanceof Error?deadline.signal.reason:abortReasonError(deadline.signal.reason);
      // The attempt was aborted (stop_now or a sibling failure).
      if(input.signal.aborted)throw abortReasonError(input.signal.reason);
      // §17: a deterministic 4xx rejection (structured status, non-400) or
      // configuration rejection is never retried — the provider refused the request itself.
      if(error instanceof ProviderHttpError){const status=error.status;const rejected=status!==undefined&&status<500&&status!==429&&status!==408&&status!==400;const configurationRejected=error.code==='provider_configuration';if(rejected||configurationRejected)throw error;}
      lastError=error;if(attempt+1>=maxAttempts)break;await abortableSleep(Math.min((attempt+1)*1000,remainingMs(input.deadlineAt)),input.signal);
    }finally{deadline.dispose();}
  }const finalError=lastError instanceof Error?lastError:new Error('Provider request failed.');
    // §corrective S7: deterministic failure taxonomy — per-request timeout
    // → provider_timeout (504 analog), transport/network → provider_transport
    // (502 analog), HTTP 4xx → provider_request_rejected (422). A DOMException
    // (TimeoutError) is not extensible, so wrap instead of mutating.
    if(finalError.name==='TimeoutError')throw Object.assign(new Error(finalError.message),{name:'TimeoutError',code:'provider_timeout',cause:finalError});
    if(finalError instanceof TypeError||(finalError as {cause?:unknown}).cause instanceof TypeError)Object.assign(finalError,{code:'provider_transport'});
    throw finalError; }
  async countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return { tokens: Math.ceil(Buffer.byteLength(input.text,'utf8') / 2), method: 'byte_estimated' }; }
  async probe(input: { reasoningEffort?: string } = {}): Promise<Record<string,unknown>> { if (!this.apiKey) throw new Error('OPENCODE_GO_API_KEY is required for the provider probe.'); const reasoningEffort=input.reasoningEffort??'high';const probeSignal=new AbortController().signal;const probeDeadline=Date.now()+120_000;const base={runSeed:'probe',delegateId:'probe',country:'Probe',reason:'motion_intent' as const,continuation:0,opportunityId:'probe',reasoningEffort,signal:probeSignal,deadlineAt:probeDeadline,perRequestTimeoutMs:120_000};const tool={type:'function',function:{name:'probe_read',strict:true,parameters:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}}};const twoTools=[tool,{type:'function',function:{name:'probe_read_second',strict:true,parameters:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}}}];const errors:Record<string,string>={};const attempt=async<T>(name:string,work:()=>Promise<T>):Promise<T|undefined>=>{try{return await work();}catch(error){errors[name]=error instanceof Error?error.message:String(error);return undefined;}};const basic=await attempt('basicResponse',()=>this.complete({...base,messages:[{role:'user',content:'Return a short acknowledgement.'}]}));const toolCall=await attempt('toolCall',()=>this.complete({...base,tools:[tool],allowedToolNames:['probe_read'],messages:[{role:'user',content:'Call probe_read with value probe.'}]}));const sequential=toolCall?.toolCalls[0]?await attempt('sequentialTools',()=>{const firstCall=toolCall.toolCalls[0]!;return this.complete({...base,continuation:1,tools:[tool],allowedToolNames:['probe_read'],messages:[{role:'assistant',content:toolCall.content,toolCalls:toolCall.toolCalls.map((call)=>({id:call.id,name:call.name,arguments:call.arguments}))},{role:'tool',toolCallId:firstCall.id,content:JSON.stringify({ok:true,data:{value:'probe'}})},{role:'user',content:'Call probe_read again with value second.'}]});}):undefined;const multiple=await attempt('multipleReadOnlyTools',()=>this.complete({...base,tools:twoTools,allowedToolNames:['probe_read','probe_read_second'],messages:[{role:'user',content:'Call both read tools once.'}]}));const invalidBody={model:this.model,messages:[],tools:[{type:'function',function:{name:'invalid',strict:true,parameters:{type:'object',properties:{},additionalProperties:false}}}],stream:false};const invalid=await fetch(`${this.endpoint}/chat/completions`,{method:'POST',headers:this.requestHeaders(),redirect:'error',body:JSON.stringify(invalidBody)}).then(async(response)=>({status:response.status,body:await response.text()})).catch((error)=>({status:0,body:error instanceof Error?error.message:String(error)}));const streaming=await fetch(`${this.endpoint}/chat/completions`,{method:'POST',headers:this.requestHeaders(),redirect:'error',body:JSON.stringify({model:this.model,messages:[{role:'user',content:'Return one token.'}],stream:true})}).then((response)=>({supported:response.ok,contentType:response.headers.get('content-type'),status:response.status})).catch((error)=>({supported:false,error:error instanceof Error?error.message:String(error)}));return{adapterVersion:this.id,endpoint:this.endpoint,model:this.model,basicResponse:basic!==undefined,toolCall:(toolCall?.toolCalls.length??0)>0,sequentialTools:sequential!==undefined,multipleReadOnlyTools:(multiple?.toolCalls.length??0)>=2,strictSchema:toolCall!==undefined,reasoningEfforts:{[reasoningEffort]:basic!==undefined},exposedReasoning:[basic,toolCall,sequential,multiple].some((result)=>result?.exposedReasoning!==undefined),usageFields:{promptTokens:basic?.usage.inputTokens!==undefined,completionTokens:basic?.usage.outputTokens!==undefined,cachedTokens:basic?.usage.cachedTokens!==undefined},providerRequestIds:[basic,toolCall,sequential,multiple].some((result)=>Boolean(result?.providerRequestId)),timeoutBehavior:'120-second abort with two deterministic retries',invalidRequest:{rejected:invalid.status>=400,status:invalid.status,raw:invalid.body},streaming,contextLimit:'provider_reported_or_configured',errors}; }
}
