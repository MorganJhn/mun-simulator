import { createHash } from 'node:crypto';
import type { MockProfile, MotionInput } from '../../contracts/src/index.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult, ProviderMessage, TokenCountMethod } from './types.js';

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

/** §C3 backroom convergence: parse the BACKROOM_CONTEXT JSON line (the
 * round's group room) out of the invocation prompt. */
function backroomContextFromMessages(messages?: ProviderMessage[]): { room_id: string | null; members: Array<{ id: string; country: string }>; transcript: unknown[]; lobby: unknown[] } | null {
  if (!messages) return null;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const start = message.content.indexOf('BACKROOM_CONTEXT ');
    if (start === -1) continue;
    const body = message.content.slice(start + 'BACKROOM_CONTEXT '.length);
    // The JSON line may be followed by more prompt lines or end the message:
    // first try the rest of the line, then fall back to the balanced tail
    // (last '}') so a following nudge line can't break parsing.
    const lineEnd = body.indexOf('\n');
    const line = lineEnd === -1 ? body : body.slice(0, lineEnd);
    try {
      return JSON.parse(line.trim()) as { room_id: string | null; members: Array<{ id: string; country: string }>; transcript: unknown[]; lobby: unknown[] };
    } catch {
      const balanced = body.slice(0, body.lastIndexOf('}') + 1);
      try {
        return JSON.parse(balanced.trim()) as { room_id: string | null; members: Array<{ id: string; country: string }>; transcript: unknown[]; lobby: unknown[] };
      } catch {
        return null;
      }
    }
  }
  return null;
}

function notePassingContextFromMessages(messages?: ProviderMessage[]): { peers: Array<{ id: string; country: string }> } | null {
  if (!messages) return null;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const start = message.content.indexOf('NOTE_PASSING_CONTEXT ');
    if (start === -1) continue;
    const body = message.content.slice(start + 'NOTE_PASSING_CONTEXT '.length);
    const end = body.indexOf('\n');
    try { return JSON.parse(end === -1 ? body : body.slice(0, end)) as { peers: Array<{ id: string; country: string }> }; } catch { return null; }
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

/** §remediation: substantive scripted preparation content (≥200 code points,
 * shared salient vocabulary with the paper and notes). */
const mockResearchContent = (country: string): string =>
  `# ${country} preparation\n\nResearch on preventing an arms race in outer space: the Outer Space Treaty requires transparency and verification measures for satellites and orbital activities. New weaponization risks demand confidence-building measures, cooperative monitoring of space debris, and notification protocols between member states.`;

/** §remediation: scripted conference notes (≥120 code points). */
const mockNotesContent = (): string =>
  `Speaking notes: advocate for binding transparency measures, verification of satellite capabilities, and debris mitigation to prevent an arms race in outer space.`;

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
    // §LLM-monitor: synthetic judge — when the preparation monitor calls the
    // provider as a judge (correlationId ends with '-judge', no tools), return
    // a brief deterministic nudge instead of a preparation tool call.
    if (input.correlationId?.endsWith('-judge')) {
      const nudge = `Consider strengthening ${input.country}'s ${input.reason === 'preparation_finalize' ? 'final readiness' : 'research foundation'} with an additional diverse source and a clearer link to the token budget — you have used ${Math.floor(100 + (input.continuation * 17))} tokens in this opportunity.`;
      return {
        content: nudge,
        toolCalls: [],
        rawRequest: { adapter: 'deterministic-mock', reason: input.reason, judge: true, correlationId: input.correlationId },
        rawResponse: { judgeNudge: nudge },
        usage: { inputTokens: 80, outputTokens: 40, cachedTokens: 0 },
        finishReason: 'stop',
        providerRequestId: `mock_judge_${input.delegateId}_${input.continuation}`,
      };
    }
        // Roster-position detection is id-format agnostic: legacy (`del_1`) and
    // run-scoped (`del_<hash>_0001`) delegate ids both end in the position.
    const leadDelegate=input.delegateId==='del_1'||input.delegateId.endsWith('_del_1')||input.delegateId.endsWith('_0001');
    const secondDelegate=input.delegateId==='del_2'||input.delegateId.endsWith('_del_2')||input.delegateId.endsWith('_0002');
    const thirdDelegate=input.delegateId==='del_3'||input.delegateId.endsWith('_del_3')||input.delegateId.endsWith('_0003');
    const nextPosition=input.delegateId.replace(/_0001$/,'_0002').replace(/del_1$/,'del_2');
    if(this.profile==='fault_injection'&&input.opportunityId==='fault-timeout')throw new Error('Synthetic timeout.');
    if(this.profile==='fault_injection'&&input.opportunityId==='fault-transport')throw new Error('Synthetic transport failure.');
    if (input.reason === 'preparation_research' || input.reason === 'preparation_finalize') {
      // §remediation: fault-injection prep faults fire once at continuation
      // 0 (invalid revision, free text, oversized bank) and still record
      // format_failure; the script then continues the VALID preparation
      // script so the delegate reaches readiness instead of wedging the
      // review gate. §prep-verify: the fault consumes the round-0 slot, so
      // the valid script is shifted by one continuation (research bank at
      // continuation 1) — the delegate must reach its own end_preparation;
      // a round that ends without it is no longer auto-closed.
      const faulted = this.profile === 'fault_injection' && input.continuation === 0;
      if (faulted && leadDelegate) return call(input, 'write_research_bank', { content: `# ${input.country} malformed preparation`, expected_revision: 'invalid' });
      if (faulted && secondDelegate) return freeText(input);
      if (faulted && thirdDelegate) return call(input, 'write_research_bank', { content: 'X'.repeat(16001), expected_revision: 0 });
      // §remediation: a scripted preparation that satisfies
      // validatePreparationCompletion. Thin synthetic content left every
      // mock delegate validation_flagged and blocked the whole suite at
      // the review gate. The script: substantive research bank → notes +
      // position paper in one batch → a second notes revision (two writes
      // exercise the staged-revision protocol; readiness requires ≥1 and
      // the revision allocator now issues 1 on the FIRST write, matching
      // the tool result the model sees) → request completion. All
      // artifacts share salient vocabulary so the semantic screen stays
      // quiet.
      const round = this.profile === 'fault_injection' ? input.continuation - 1 : input.continuation;
      // §prep-verify: expected revisions derive from the committed state the
      // mock was told about (memoryRevisions), exactly like a real model
      // reading the tool results — hard-coded zeros conflicted against
      // pre-seeded revisions (e.g. the timeline rollback tests write
      // notebook rows before preparation), and a delegate whose writes all
      // conflict can never reach its own end_preparation (rounds that end
      // without it are no longer auto-closed into readiness).
      const notebookBase = input.memoryRevisions?.notebook ?? 0;
      if (round === 0) return call(input, 'write_research_bank', { content: mockResearchContent(input.country), expected_revision: input.memoryRevisions?.research ?? 0 });
      if (round === 1) {
        return {
          content: '',
          toolCalls: [
            { id: `notes_${input.opportunityId}`, name: 'write_conference_notes', arguments: { content: mockNotesContent(), expected_revision: notebookBase } },
            { id: `paper_${input.opportunityId}`, name: 'write_position_paper', arguments: { title: 'Preventing an Arms Race in Outer Space', topic: 'Verification and transparency measures for peaceful outer space activities.', preambulatory_clauses: ['Recalling the Outer Space Treaty and the importance of transparency and confidence-building measures to prevent an arms race in outer space.'], operative_clauses: ['Calls upon member states to adopt binding transparency measures for satellites and orbital activities, including notification and verification protocols.','Requests the establishment of a cooperative verification mechanism to monitor space debris and satellite capabilities under international oversight.'], expected_revision: 0 } },
          ],
          rawRequest: { adapter: 'deterministic-mock', reason: input.reason }, rawResponse: { tool: 'write_conference_notes+write_position_paper' }, usage: { inputTokens: 100, outputTokens: 80, cachedTokens: 0 }, finishReason: 'tool_calls', providerRequestId: `mock_${createHash('sha256').update(`${input.delegateId}:${input.opportunityId}:1`).digest('hex').slice(0, 16)}`,
        };
      }
      if (round === 2) return call(input, 'write_conference_notes', { content: `${mockNotesContent()} Negotiation priorities: transparency, verification, and cooperative monitoring of orbital activities.`, expected_revision: notebookBase + 1 });
      return call(input, 'end_preparation', { outcome: 'complete' });
    }
    if (input.reason === 'note_passing') {
      if (this.profile === 'no_action') return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'no_action' });
      const peer=notePassingContextFromMessages(input.messages)?.peers?.[0];
      if(!peer)return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'no_action' });
      return call(input,'send_direct_note',{recipient_delegate_id:peer.id,subject:'Coordination',text:`${input.country} proposes private coordination with ${peer.country} on verification language.`});
    }
    // §C3 backroom convergence: post into the round's room parsed from the
    // BACKROOM_CONTEXT block — exercises the staged room-turn →
    // CommitEffects.roomMessages → persistence path.
    if (input.reason === 'backroom_diplomacy') {
      if (this.profile === 'no_action') return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'no_action' });
      const context=backroomContextFromMessages(input.messages);
      if(!context||!context.room_id)return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'no_action' });
      return call(input,'submit_room_turn',{ opportunity_id:input.opportunityId,room_id:context.room_id,room_actions:[],terminal_action:'post_room_message',message:{ text:`${input.country} proposes verification language in the backroom.` } });
    }
    if (input.reason === 'motion_intent') { if (this.profile === 'no_action') return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'no_action' }); if (this.profile === 'fault_injection' && leadDelegate) return call(input,'raise_motion',{ opportunity_id:input.opportunityId,motion_type:'moderated_caucus',topic:'Invalid synthetic motion',total_duration_seconds:60,speaker_time_seconds:15 }); const position=rosterPositionOf(input.delegateId);const scripted=position===null?undefined:this.options.motionByRosterPosition?.[position];if(scripted)return call(input,'raise_motion',{ opportunity_id:input.opportunityId,...motionArgumentsFor(scripted) }); return call(input,'raise_motion',{ opportunity_id:input.opportunityId,motion_type:'moderated_caucus',topic:'Transparency and verification measures in outer space',total_duration_seconds:300,speaker_time_seconds:60 }); }
    if (input.reason === 'procedural_vote') return call(input,'cast_vote',{ opportunity_id:input.opportunityId,ballot_id:'ballot_current',choice: this.profile === 'fault_injection' && leadDelegate ? 'abstain' : 'yes' });
    if (input.reason === 'floor_intent') { if (this.profile === 'no_action') return call(input,'end_turn',{ opportunity_id:input.opportunityId,outcome:'no_action' }); return call(input,'request_floor',{ opportunity_id:input.opportunityId }); }
    if (input.reason === 'recognized_speech') return call(input,'give_speech',{ opportunity_id:input.opportunityId,text:this.profile==='fault_injection'&&leadDelegate?'synthetic '.repeat(20_000):`The delegate of ${input.country} supports synthetic transparency measures for peaceful outer space use.` });
    if (input.reason === 'listen_to_utterance') { const priorNotes=(input.messages??[]).filter((message)=>message.role==='tool'&&message.content.includes('"staged":true')&&message.content.includes('"kind":"notebook"')).length;const base=input.memoryRevisions?.notebook??0;const content=`${input.country} synthetic listener note ${priorNotes+1}.`;if(this.profile==='fault_injection'&&leadDelegate&&input.continuation===1)return call(input,'write_conference_notes',{content:`${input.country} synthetic listener note 1.`,expected_revision:base+1});if(this.profile==='fault_injection'&&secondDelegate&&input.continuation===0)return call(input,'write_conference_notes',{content:'X'.repeat(8001),expected_revision:base});if(this.profile==='fault_injection'&&thirdDelegate&&input.continuation<2)return withCallId(call(input,'write_conference_notes',{content,expected_revision:base+input.continuation}),`duplicate_${input.opportunityId}`);if(input.continuation>0)return call(input,'end_turn',{opportunity_id:input.opportunityId,outcome:'observation_complete'});return call(input,'write_conference_notes',{content,expected_revision:base}); }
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
      const base=input.memoryRevisions?.notebook??0;
      if (this.profile === 'fault_injection' && leadDelegate && input.continuation === 1) return call(input,'write_conference_notes',{content:`${input.country} synthetic listener note 1.`,expected_revision:base+1});
      if (this.profile === 'fault_injection' && secondDelegate && input.continuation === 0) return call(input,'write_conference_notes',{content:'X'.repeat(8001),expected_revision:base});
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
    if (input.reason === 'roll_call') {
      if (this.profile === 'fault_injection' && leadDelegate && input.continuation === 0) return call(input, 'submit_roll_call', { attendance_type_id: 'present' });
      return call(input, 'submit_roll_call', { attendance_type_id: 'present' });
    }
    if (input.reason === 'gsl_request') {
      if (this.profile === 'no_action') return call(input, 'end_turn', { opportunity_id: input.opportunityId, outcome: 'no_action' });
      if (this.profile === 'fault_injection' && leadDelegate && input.continuation === 0) return call(input, 'end_turn', { opportunity_id: input.opportunityId, outcome: 'no_action' });
      return call(input, 'request_gsl', { opportunity_id: input.opportunityId });
    }
    if (input.reason === 'gsl_speech') {
      // give_gsl_speech takes text only (no opportunity_id — the schema is
      // additionalProperties:false and the GSL entry is resolved by delegate).
      if (this.profile === 'fault_injection' && leadDelegate) return call(input, 'give_gsl_speech', { text: 'synthetic '.repeat(20_000) });
      return call(input, 'give_gsl_speech', { text: `The delegate of ${input.country} welcomes the opportunity to address the General Speakers List and urges concrete verification language on outer space.` });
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
