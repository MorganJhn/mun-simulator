import { createHash } from 'node:crypto';
import type { InvocationReason, MockProfile } from '../../contracts/src/index.js';
import type { MotionInput } from '../../contracts/src/index.js';
import { OpportunityDeadlineExceededError, abortableSleep, abortReasonError, remainingMs, requestSignal } from '../../domain/src/cancellation.js';

export interface ProviderToolCall { id: string; name: string; arguments: Record<string, unknown>; }
export interface ProviderMessage { role: 'system'|'user'|'assistant'|'tool'; content: string; toolCalls?: Array<{id:string;name:string;arguments:Record<string,unknown>}>; toolCallId?: string; }
export function serializeMessages(messages: ProviderMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if (message.role === 'assistant' && message.toolCalls?.length) return { role: 'assistant', content: message.content || null, tool_calls: message.toolCalls.map((tool) => ({ id: tool.id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } })) };
    if (message.role === 'tool') return { role: 'tool', ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}), content: message.content };
    return { role: message.role, content: message.content };
  });
}
export interface ProviderCallInput { runSeed: string; delegateId: string; country: string; reason: InvocationReason; continuation: number; opportunityId: string; messages?: ProviderMessage[]; tools?: Array<Record<string,unknown>>; allowedToolNames?: string[]; reasoningEffort?: string; maxOutputTokens?: number; correlationId?: string; /** Externally controlled abort signal; aborts the request and its retries (§5.2). */ signal: AbortSignal; /** Absolute opportunity deadline (epoch ms); never reset per retry (§5.2). */ deadlineAt: number; /** Per-request timeout budget (ms); clamped to the remaining deadline (§5.4). */ perRequestTimeoutMs: number; }
export interface ProviderCallResult { content: string; toolCalls: ProviderToolCall[]; rawRequest: Record<string, unknown>; rawResponse: Record<string, unknown>; usage: { inputTokens: number; outputTokens: number; cachedTokens?:number }; finishReason?:string; providerRequestId?:string; exposedReasoning?:unknown; }
/** §audit BENCH-03: how a token count was produced. Heuristic counts must
 * never be presented as exact — telemetry records the method with the
 * value, and the recall threshold is calibrated against the same method
 * (byte_estimated) used for enforcement. */
export type TokenCountMethod = 'actual' | 'provider_reported' | 'tokenizer_estimated' | 'byte_estimated';

export interface ProviderAdapter { readonly id: string; complete(input: ProviderCallInput): Promise<ProviderCallResult>; countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }>; probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>>; }
export function redactSecrets(value: unknown): unknown { if(Array.isArray(value))return value.map(redactSecrets);if(value&&typeof value==='object'){const output:Record<string,unknown>={};for(const [key,entry] of Object.entries(value as Record<string,unknown>)){const secret=key.toLowerCase().includes('authorization')||key.toLowerCase().includes('api_key')||key.toLowerCase().includes('cookie');output[key]=secret?'[REDACTED]':redactSecrets(entry);}return output;}return value; }
const call = (input: ProviderCallInput, name: string, args: Record<string, unknown>): ProviderCallResult => ({ content: '', toolCalls: [{ id: `call_${createHash('sha256').update(`${input.runSeed}:${input.delegateId}:${input.reason}:${input.opportunityId}:${input.continuation}`).digest('hex').slice(0,16)}`, name, arguments:args }], rawRequest:{ adapter:'deterministic-mock', reason:input.reason }, rawResponse:{ tool:name, arguments:args }, usage:{ inputTokens:100, outputTokens:40,cachedTokens:0 }, finishReason:'tool_calls',providerRequestId:`mock_${createHash('sha256').update(`${input.delegateId}:${input.opportunityId}:${input.continuation}`).digest('hex').slice(0,16)}` });
const withCallId = (result: ProviderCallResult, id: string): ProviderCallResult => ({...result,toolCalls:result.toolCalls.map((tool)=>({...tool,id}))});

/** §remediation Part VIII: 1-based roster position from the delegate-ID
 * parsing (legacy `del_1` and run-scoped `del_<hash>_0001` both end in the
 * position). */
export function rosterPositionOf(delegateId: string): number | null {
  const match = /(?:^del_|_del_|_)(\d{1,4})$/.exec(delegateId);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

/** Parse the ROOM_CONTEXT JSON line out of the mock's own user message
 * (the executor embeds committed room state — see roomContextPromptFor). */
function roomContextFromMessages(messages?: ProviderMessage[]): Record<string, unknown> | null {
  if (!messages) return null;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const start = message.content.indexOf('ROOM_CONTEXT ');
    if (start === -1) continue;
    // The context JSON is one line; the invocation prompt follows it.
    const body = message.content.slice(start + 'ROOM_CONTEXT '.length);
    const end = body.indexOf('\n');
    const json = end === -1 ? body : body.slice(0, end);
    try {
      return JSON.parse(json) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

/** §Phase-5: parse the COTW_CITEABLE line (public event ids the mock may
 * cite) out of the invocation prompt. */
function citeableEventsFromMessages(messages?: ProviderMessage[]): Array<{ id: string; type: string }> {
  if (!messages) return [];
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const start = message.content.indexOf('COTW_CITEABLE ');
    if (start === -1) continue;
    const body = message.content.slice(start + 'COTW_CITEABLE '.length);
    const end = body.indexOf('\n');
    const json = end === -1 ? body : body.slice(0, end);
    try {
      const parsed = JSON.parse(json) as Array<{ id: string; type: string }>;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** §Phase-6: parse the PRESENTATION_CONTEXT line (frozen document facts)
 * out of the invocation prompt. */
function presentationContextFromMessages(messages?: ProviderMessage[]): Record<string, unknown> | null {
  if (!messages) return null;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const start = message.content.indexOf('PRESENTATION_CONTEXT ');
    if (start === -1) continue;
    const body = message.content.slice(start + 'PRESENTATION_CONTEXT '.length);
    const end = body.indexOf('\n');
    const json = end === -1 ? body : body.slice(0, end);
    try {
      return JSON.parse(json) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

/** Sibling delegate id for the same run (position + 1), matching both
 * legacy (`del_N`) and run-scoped (`del_<hash>_NNNN`) id formats. */
function delegateIdForPosition(delegateId: string, position: number): string {
  const match = /^(del_[0-9a-f]+_)\d{4}$/.exec(delegateId);
  if (match) return `${match[1]}${String(position).padStart(4, '0')}`;
  return `del_${position}`;
}

/** §remediation Part VIII: convert a camelCase MotionInput into the
 * raise_motion tool arguments (the mirror of motionInputFromTool). */
export function motionArgumentsFor(input: MotionInput): Record<string, unknown> {
  switch (input.motionType) {
    case 'moderated_caucus':
      return { motion_type: 'moderated_caucus', topic: input.topic, total_duration_seconds: input.totalDurationSeconds, speaker_time_seconds: input.speakerTimeSeconds };
    case 'unmoderated_caucus':
      return { motion_type: 'unmoderated_caucus', purpose: input.purpose, total_duration_seconds: input.totalDurationSeconds };
    case 'consultation_of_whole':
      return { motion_type: 'consultation_of_whole', topic: input.topic, total_duration_seconds: input.totalDurationSeconds, turn_duration_seconds: input.turnDurationSeconds };
    case 'present_draft_resolution':
      return { motion_type: 'present_draft_resolution', draft_resolution_id: input.draftResolutionId };
  }
}

/** §remediation Part VIII: optional deterministic motion scripting without
 * changing any default profile. */
export interface DeterministicMockOptions {
  /** Motions to raise by roster position (1-based). The default motion path
   * is retained for unscripted positions. Independent of provider
   * completion timing. */
  motionByRosterPosition?: Partial<Record<number, MotionInput>>;
  /** §remediation S3 (§20.2): e2e-only hold — when the run's seed matches
   * `holdSeed`, every provider call waits up to `holdMs` before answering,
   * so the live activity state (running row, spinner) is observable BEFORE
   * the step commits. Unset in production: no hold ever applies. */
  holdSeed?: string;
  holdMs?: number;
}
const freeText = (input: ProviderCallInput): ProviderCallResult => ({content:'Synthetic free text without a tool call.',toolCalls:[],rawRequest:{adapter:'deterministic-mock',reason:input.reason},rawResponse:{fault:'free_text'},usage:{inputTokens:100,outputTokens:40,cachedTokens:0},finishReason:'stop',providerRequestId:`mock_fault_${input.delegateId}`});
export class DeterministicMockAdapter implements ProviderAdapter {
  readonly id = 'deterministic-mock-v1';
  constructor(private readonly profile: MockProfile, private readonly options: DeterministicMockOptions = {}) {}
  async probe(input: { reasoningEffort?: string } = {}): Promise<Record<string, unknown>> { const reasoningEffort=input.reasoningEffort??'high';return { adapterVersion:this.id,basicResponse:true,toolCall:true,sequentialTools:true,multipleReadOnlyTools:true,strictSchema:true,reasoningEfforts:{[reasoningEffort]:true},exposedReasoning:false,usageFields:{promptTokens:true,completionTokens:true,cachedTokens:true},providerRequestIds:true,timeoutBehavior:'deterministic mock has no transport timeout',invalidRequest:true,streaming:false,contextLimit:300000 }; }
  async countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return { tokens: Math.ceil(Buffer.byteLength(input.text,'utf8') / 2), method: 'byte_estimated' }; }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    // §remediation S3 (§20.2): deterministic e2e hold — the activity record
    // and its running moment are already written when complete() runs, so
    // the wait makes the in-flight state observable before the commit.
    // Only the FIRST call of each activity holds, bounding the step's
    // added latency to one wave.
    const holdMs = this.options.holdSeed !== undefined && input.runSeed === this.options.holdSeed && input.continuation === 0 ? (this.options.holdMs ?? 0) : 0;
    if (holdMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, holdMs);
        input.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    const suffix = `${input.country} synthetic note ${input.continuation}.`;
    // Roster-position detection is id-format agnostic: legacy (`del_1`) and
    // run-scoped (`del_<hash>_0001`) delegate ids both end in the position.
    const leadDelegate=input.delegateId==='del_1'||input.delegateId.endsWith('_del_1')||input.delegateId.endsWith('_0001');
    const secondDelegate=input.delegateId==='del_2'||input.delegateId.endsWith('_del_2')||input.delegateId.endsWith('_0002');
    const thirdDelegate=input.delegateId==='del_3'||input.delegateId.endsWith('_del_3')||input.delegateId.endsWith('_0003');
    const nextPosition=input.delegateId.replace(/_0001$/,'_0002').replace(/del_1$/,'del_2');
    if(this.profile==='fault_injection'&&input.opportunityId==='fault-timeout')throw new Error('Synthetic timeout.');
    if(this.profile==='fault_injection'&&input.opportunityId==='fault-transport')throw new Error('Synthetic transport failure.');
    if (input.reason === 'preparation_research' || input.reason === 'preparation_finalize') {
      if (input.continuation > 0) return call(input, 'end_preparation', { outcome: 'complete' });
      if(this.profile==='fault_injection'&&leadDelegate)return call(input,'write_research_bank',{content:`# ${input.country} malformed preparation`,expected_revision:'invalid'});
      if(this.profile==='fault_injection'&&secondDelegate)return freeText(input);
      if(this.profile==='fault_injection'&&thirdDelegate)return call(input,'write_research_bank',{content:'X'.repeat(16001),expected_revision:0});
      return call(input, 'write_research_bank', { content: `# ${input.country} preparation\n\n${suffix}`, expected_revision: 0 });
    }
    if (input.reason === 'motion_intent') { if (this.profile === 'no_action') return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'no_action' }); if (this.profile === 'fault_injection' && leadDelegate) return call(input,'raise_motion',{ opportunity_id:input.opportunityId,motion_type:'moderated_caucus',topic:'Invalid synthetic motion',total_duration_seconds:60,speaker_time_seconds:15 }); const position=rosterPositionOf(input.delegateId);const scripted=position===null?undefined:this.options.motionByRosterPosition?.[position];if(scripted)return call(input,'raise_motion',{ opportunity_id:input.opportunityId,...motionArgumentsFor(scripted) }); return call(input,'raise_motion',{ opportunity_id:input.opportunityId,motion_type:'moderated_caucus',topic:'Transparency and verification measures in outer space',total_duration_seconds:300,speaker_time_seconds:60 }); }
    if (input.reason === 'procedural_vote') return call(input,'cast_vote',{ opportunity_id:input.opportunityId,ballot_id:'ballot_current',choice: this.profile === 'fault_injection' && leadDelegate ? 'abstain' : 'yes' });
    if (input.reason === 'floor_intent') { if (this.profile === 'no_action') return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'no_action' }); return call(input,'request_floor',{ opportunity_id:input.opportunityId }); }
    if (input.reason === 'recognized_speech') return call(input,'give_speech',{ opportunity_id:input.opportunityId,text:this.profile==='fault_injection'&&leadDelegate?'synthetic '.repeat(20_000):`The delegate of ${input.country} supports synthetic transparency measures for peaceful outer space use.` });
    if (input.reason === 'listen_to_utterance') { const priorNotes=(input.messages??[]).filter((message)=>message.role==='tool'&&message.content.includes('"staged":true')&&message.content.includes('"kind":"notebook"')).length;const content=`${input.country} synthetic listener note ${priorNotes+1}.`;if(this.profile==='fault_injection'&&leadDelegate&&input.continuation===1)return call(input,'write_conference_notes',{content:`${input.country} synthetic listener note 1.`,expected_revision:1});if(this.profile==='fault_injection'&&secondDelegate&&input.continuation===0)return call(input,'write_conference_notes',{content:'X'.repeat(8001),expected_revision:0});if(this.profile==='fault_injection'&&thirdDelegate&&input.continuation<2)return withCallId(call(input,input.continuation===0?'write_conference_notes':'write_conference_notes',{content,expected_revision:input.continuation}),`duplicate_${input.opportunityId}`);if(input.continuation>0)return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'observation_complete'});return call(input,'write_conference_notes',{content,expected_revision:priorNotes}); }
    if (input.reason === 'formal_point') { if(this.profile==='fault_injection'&&leadDelegate)return call(input,'raise_point',{opportunity_id:input.opportunityId,point_type:'information',target:nextPosition,content:'Can the delegate clarify the verification measure?'});return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'no_action'}); }
    if (input.reason === 'answer_directed_point') return call(input,'answer_point',{opportunity_id:input.opportunityId,point_event_id:input.opportunityId.replace('opp_point_answer_',''),text:'The delegation has no further response.'});
    if (input.reason === 'substream_room_turn') return this.roomTurn(input);
    // §Phase-5: consultation of the whole. Floor requests are varied (the
    // third position abstains), speeches cite prior committed speeches, and
    // the listener barrier acknowledges with end_turn.
    if (input.reason === 'cotw_floor_intent') {
      if (this.profile === 'no_action') return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'no_action'});
      if (this.profile === 'fault_injection' && (leadDelegate || secondDelegate)) return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'no_action'});
      if (thirdDelegate) return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'no_action'});
      return call(input,'request_cotw_floor',{opportunity_id:input.opportunityId});
    }
    if (input.reason === 'cotw_speech') {
      if (this.profile === 'fault_injection' && leadDelegate) return call(input,'give_cotw_speech',{opportunity_id:input.opportunityId,text:'synthetic '.repeat(20_000),references:[]});
      const citeable = citeableEventsFromMessages(input.messages);
      const speeches = citeable.filter((entry) => entry.type === 'cotw.speech_committed').slice(-3).map((entry) => ({ event_id: entry.id }));
      const text = `The delegate of ${input.country} welcomes the preceding interventions and urges concrete verification language in the working paper.`;
      return call(input,'give_cotw_speech',{opportunity_id:input.opportunityId,text,references:speeches});
    }
    if (input.reason === 'cotw_listen') {
      if (this.profile === 'fault_injection' && leadDelegate && input.continuation === 1) return call(input,'write_conference_notes',{content:`${input.country} synthetic listener note 1.`,expected_revision:1});
      if (this.profile === 'fault_injection' && secondDelegate && input.continuation === 0) return call(input,'write_conference_notes',{content:'X'.repeat(8001),expected_revision:0});
      return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'observation_complete'});
    }
    // §Phase-6: draft-resolution presentation. The lead sponsor presents
    // the frozen revision; non-sponsors ask deterministic questions (one
    // exact duplicate in the fault profile); the answering sponsor cites
    // the selected question.
    if (input.reason === 'draft_resolution_presentation') {
      const context = presentationContextFromMessages(input.messages);
      const draftResolutionId = String(context?.draftResolutionId ?? 'res_current');
      const revision = Number(context?.revision ?? 1);
      if (this.profile === 'fault_injection' && leadDelegate) return call(input,'present_draft_resolution',{opportunity_id:input.opportunityId,draft_resolution_id:draftResolutionId,revision,text:'synthetic '.repeat(20_000),highlighted_clause_ids:[]});
      const highlighted = Array.isArray(context?.clauseIds) && (context.clauseIds as string[]).length > 0 ? [(context.clauseIds as string[])[0]!] : [];
      const text = `The sponsors present draft resolution ${draftResolutionId} (revision ${revision}) on transparency and verification measures in outer space.`;
      return call(input,'present_draft_resolution',{opportunity_id:input.opportunityId,draft_resolution_id:draftResolutionId,revision,text,highlighted_clause_ids:highlighted});
    }
    if (input.reason === 'draft_resolution_question') {
      const context = presentationContextFromMessages(input.messages);
      const draftResolutionId = String(context?.draftResolutionId ?? 'res_current');
      if (this.profile === 'fault_injection' && secondDelegate) {
        // Two delegates ask the EXACT same question (dedup must collapse).
        return call(input,'ask_draft_resolution_question',{opportunity_id:input.opportunityId,draft_resolution_id:draftResolutionId,clause_id:(context?.clauseIds as string[] | undefined)?.[0],text:'How will the verification mechanism be funded?'});
      }
      if (this.profile === 'fault_injection' && thirdDelegate) return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'no_action'});
      const clauseId = (context?.clauseIds as string[] | undefined)?.[0] ?? undefined;
      return call(input,'ask_draft_resolution_question',{opportunity_id:input.opportunityId,draft_resolution_id:draftResolutionId,...(clauseId ? {clause_id:clauseId} : {}),text:'How will the verification mechanism be funded?'});
    }
    if (input.reason === 'draft_resolution_answer') {
      const context = presentationContextFromMessages(input.messages);
      const draftResolutionId = String(context?.draftResolutionId ?? 'res_current');
      const questionId = String(context?.activeQuestionId ?? 'q_current');
      if (this.profile === 'fault_injection' && leadDelegate) return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'no_action'});
      const cited = (context?.clauseIds as string[] | undefined)?.slice(0, 2) ?? [];
      return call(input,'answer_draft_resolution_question',{opportunity_id:input.opportunityId,draft_resolution_id:draftResolutionId,question_id:questionId,text:'The sponsors propose a jointly administered inspection fund with verified contributions.',cited_clause_ids:cited});
    }
    return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'observation_complete' });
  }

  /** §Phase-4: scripted room turns. The mock reads only ROOM_CONTEXT from
   * its messages (committed state), so every reply is deterministic:
   * - roomless turns: roster 1/3/5 create the three rooms (document
   *   workspace with a working paper, negotiation, bloc) with the next
   *   roster delegate as co-member; everyone else yields.
   * - member turns: the final cycle's first turn of roster 1 proposes
   *   document operations on the room's working paper; later turns post
   *   deterministic messages (first message asks a response), and a
   *   delegate at the consecutive-turn limit yields. */
  private roomTurn(input: ProviderCallInput): ProviderCallResult {
    const context = roomContextFromMessages(input.messages);
    if (!context) return call(input, 'submit_room_turn', { opportunity_id: input.opportunityId, room_id: input.delegateId, room_actions: [], terminal_action: 'yield_room_turn' });
    const position = rosterPositionOf(input.delegateId);
    if (context.roomId === '_none_' || !context.activeMember) {
      if (position === 1) return call(input, 'submit_room_turn', { opportunity_id: input.opportunityId, room_id: '_none_', room_actions: [{ action: 'create_room', kind: 'document_workspace', title: 'Working paper on orbital transparency', purpose: 'Consolidate the committee working paper.', access: 'open', persistence: 'persistent', members: [delegateIdForPosition(input.delegateId, 2)] }], terminal_action: 'administer_room' });
      if (position === 3) return call(input, 'submit_room_turn', { opportunity_id: input.opportunityId, room_id: '_none_', room_actions: [{ action: 'create_room', kind: 'negotiation', title: 'Bilateral verification dialogue', purpose: 'Negotiate the verification annex.', access: 'request_to_join', persistence: 'ephemeral', members: [delegateIdForPosition(input.delegateId, 4)] }], terminal_action: 'administer_room' });
      if (position === 5) return call(input, 'submit_room_turn', { opportunity_id: input.opportunityId, room_id: '_none_', room_actions: [{ action: 'create_room', kind: 'bloc', title: 'Space security bloc', purpose: 'Coordinate the space security position.', access: 'invite_only', persistence: 'ephemeral', members: [delegateIdForPosition(input.delegateId, 6)] }], terminal_action: 'administer_room' });
      return call(input, 'submit_room_turn', { opportunity_id: input.opportunityId, room_id: '_none_', room_actions: [], terminal_action: 'yield_room_turn' });
    }
    const otherMembers = Array.isArray(context.memberIds) ? context.memberIds.filter((id): id is string => typeof id === 'string' && id !== input.delegateId) : [];
    const docOps = context.finalCycle === true && position === 1 && context.primaryDocumentId !== null && Number(context.currentDocumentRevision ?? 0) === 0;
    if (docOps) {
      const clauseId = `cl_${context.roomId}_1`;
      return call(input, 'submit_room_turn', {
        opportunity_id: input.opportunityId,
        room_id: context.roomId,
        room_actions: [],
        document_operation_batch: {
          document_id: String(context.primaryDocumentId),
          expected_document_revision: 0,
          operations: [
            { type: 'add_clause', clause_id: clauseId, section: 'preambulatory', after_clause_id: null, text: 'Noting the need for verifiable transparency measures in orbit,' },
            { type: 'add_clause', clause_id: `${clauseId}_2`, section: 'operative', after_clause_id: null, text: 'Recommends the establishment of a joint inspection mechanism,' },
          ],
          rationale: 'The working paper requires concrete verification language.',
        },
        terminal_action: 'propose_document_operations',
      });
    }
    if (Number(context.consecutiveTurns ?? 0) >= 2) {
      return call(input, 'submit_room_turn', { opportunity_id: input.opportunityId, room_id: context.roomId, room_actions: [], terminal_action: 'yield_room_turn' });
    }
    const firstMessage = Number(context.latestRoomSeq ?? 0) === 0;
    return call(input, 'submit_room_turn', {
      opportunity_id: input.opportunityId,
      room_id: context.roomId,
      room_actions: [],
      message: {
        text: firstMessage ? `${input.country} proposes that the working paper include concrete verification measures.` : `${input.country} reiterates support for the verification annex and urges an early draft.`,
        based_on_room_seq: Number(context.latestRoomSeq ?? 0),
        ...(context.latestMessageId ? { reply_to_message_id: context.latestMessageId } : {}),
        ...(otherMembers.length > 0 ? { addressed_delegate_ids: [otherMembers[0]!] } : {}),
        response_requested: firstMessage,
      },
      terminal_action: 'post_room_message',
    });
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
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> { const body={ model:this.model, reasoning_effort:input.reasoningEffort??'high', messages:serializeMessages(input.messages??[{ role:'user',content:`You are a human MUN delegate. Use the available tool protocol for ${input.reason}.` }]), tools:input.tools, tool_choice:'auto', max_tokens:input.maxOutputTokens??8192, stream:false }; let lastError:unknown; for(let attempt=0;attempt<5;attempt+=1){
    // §5.4: recalculate the remaining deadline before every operation.
    const remaining=remainingMs(input.deadlineAt);if(remaining<=0)throw new OpportunityDeadlineExceededError();
    // One absolute-deadline signal: aborts at the deadline or when the
    // attempt signal aborts. The per-request timeout is clamped to the
    // remaining deadline and never resets it.
    const deadline=requestSignal(input.signal,remaining);
    const perRequest=AbortSignal.timeout(Math.min(input.perRequestTimeoutMs,remaining));
    const composed=AbortSignal.any([deadline.signal,perRequest]);
    try{
      const response=await fetch(`${this.endpoint}/chat/completions`,{method:'POST',headers:this.requestHeaders(input.correlationId??`${input.runSeed}-${input.delegateId}-${input.opportunityId}`),redirect:'error',body:JSON.stringify(body),signal:composed});if(!response.ok){if(response.status===429||response.status>=500){lastError=new Error(`Provider request failed: ${response.status}`);if(attempt<4){const retryAfter=Number(response.headers.get('retry-after'));const backoff=Number.isFinite(retryAfter)&&retryAfter>0?Math.min(retryAfter,60)*1000:Math.min(Math.pow(2,attempt)*1000,8000);await abortableSleep(Math.min(backoff,remainingMs(input.deadlineAt)),input.signal);}continue;}throw Object.assign(new Error(`Provider request rejected: ${response.status}`),{code:'provider_request_rejected'});}const raw=await response.json() as Record<string,unknown>;const choice=(raw.choices as Array<Record<string,unknown>>|undefined)?.[0]??{};const message=(choice.message??{}) as Record<string,unknown>;const calls=Array.isArray(message.tool_calls)?message.tool_calls:[];const toolCalls=calls.map((item)=>{const call=item as Record<string,unknown>;const fn=(call.function??{}) as Record<string,unknown>;let args:Record<string,unknown>={};try{args=JSON.parse(String(fn.arguments??'{}')) as Record<string,unknown>;}catch{args={};}return{id:String(call.id),name:String(fn.name),arguments:args};});const usage=(raw.usage??{}) as Record<string,unknown>;const details=(usage.prompt_tokens_details??{}) as Record<string,unknown>;const reasoning=message.reasoning??message.reasoning_content??raw.reasoning;const finishReason=typeof choice.finish_reason==='string'?choice.finish_reason:undefined;const providerRequestId=response.headers.get('x-request-id')??response.headers.get('request-id')??undefined;const rawResponse={...(redactSecrets(raw) as Record<string,unknown>),_harness:{...(finishReason===undefined?{}:{finish_reason:finishReason}),...(providerRequestId===undefined?{}:{provider_request_id:providerRequestId}),...(reasoning===undefined?{}:{exposed_reasoning:reasoning})}};return{content:String(message.content??''),toolCalls,rawRequest:{endpoint:this.endpoint,authorization:'[REDACTED]',body},rawResponse,usage:{inputTokens:Number(usage.prompt_tokens??0),outputTokens:Number(usage.completion_tokens??0),cachedTokens:Number(details.cached_tokens??0)},...(finishReason===undefined?{}:{finishReason}),...(providerRequestId===undefined?{}:{providerRequestId}),...(reasoning===undefined?{}:{exposedReasoning:reasoning})};}
    catch(error){
      // The deadline timer fired: the absolute opportunity expired — no retry.
      if(deadline.signal.aborted)throw deadline.signal.reason instanceof Error?deadline.signal.reason:abortReasonError(deadline.signal.reason);
      // The attempt was aborted (stop_now or a sibling failure).
      if(input.signal.aborted)throw abortReasonError(input.signal.reason);
      // §corrective S7: a request/capability rejection (HTTP 4xx) is never
      // retried — the provider refused the request itself.
      if((error as {code?:unknown}).code==='provider_request_rejected')throw error;
      lastError=error;if(attempt===2)break;if(attempt<2)await abortableSleep(Math.min((attempt+1)*1000,remainingMs(input.deadlineAt)),input.signal);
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
