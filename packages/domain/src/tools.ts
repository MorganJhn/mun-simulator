import { Value } from '@sinclair/typebox/value';
import type { InvocationReason, ToolCallInput, ToolName, ToolResult } from '../../contracts/src/index.js';
import { TOOL_NAMES, ToolSchemas } from '../../contracts/src/index.js';

const reads = new Set<ToolName>(['search_sources','read_source','read_research_bank','read_conference_notes','read_transcript','inspect_current_state']);
const mutations = new Set<ToolName>(['write_research_bank','write_conference_notes']);
const terminal = new Set<ToolName>(['end_preparation','raise_motion','request_floor','give_speech','raise_point','answer_point','cast_vote','end_turn','submit_room_turn','request_cotw_floor','give_cotw_speech','present_draft_resolution','ask_draft_resolution_question','answer_draft_resolution_question']);
const exposure: Record<InvocationReason, ToolName[]> = {
  preparation_research:['search_sources','read_source','read_research_bank','write_research_bank','end_preparation'],
  preparation_finalize:['read_research_bank','write_research_bank','end_preparation'],
  motion_intent:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','raise_motion','end_turn'],
  procedural_vote:['read_conference_notes','inspect_current_state','cast_vote'],
  floor_intent:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','request_floor','end_turn'],
  recognized_speech:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','give_speech'],
  listen_to_utterance:['read_research_bank','read_conference_notes','write_conference_notes','read_transcript','inspect_current_state','end_turn'],
  formal_point:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','raise_point','end_turn'],
  answer_directed_point:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','answer_point'],
  // §Phase-4: room-turn exposure — bounded reads plus the single
  // submit_room_turn terminal. Direct responses and conflict rounds keep
  // the same submission contract.
  substream_room_turn:['read_research_bank','read_conference_notes','write_conference_notes','submit_room_turn'],
  substream_direct_response:['read_research_bank','read_conference_notes','submit_room_turn'],
  substream_document_conflict:['read_conference_notes','submit_room_turn'],
  // §Phase-5: consultation of the whole — floor intent, speech, and listener
  // barrier (end_turn acknowledges listening; speech has no end_turn).
  cotw_floor_intent:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','request_cotw_floor','end_turn'],
  cotw_speech:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','give_cotw_speech'],
  cotw_listen:['read_research_bank','read_conference_notes','write_conference_notes','read_transcript','inspect_current_state','end_turn'],
  // §Phase-6: draft-resolution presentation — the lead sponsor presents,
  // non-sponsors ask questions (end_turn acknowledges), sponsors answer.
  draft_resolution_presentation:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','present_draft_resolution'],
  draft_resolution_question:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','ask_draft_resolution_question','end_turn'],
  draft_resolution_answer:['read_research_bank','read_conference_notes','read_transcript','inspect_current_state','answer_draft_resolution_question'],
};
export function toolsFor(reason: InvocationReason, pointsEnabled = false): ToolName[] { if((reason==='formal_point'||reason==='answer_directed_point')&&!pointsEnabled)return[];return exposure[reason]; }
export function toolError(code: Extract<ToolResult,{ok:false}>['error']['code'], message: string, retryable = true): ToolResult { return { ok:false,error:{code,message,retryable} }; }
export function validateToolBatch(calls: ToolCallInput[], reason: InvocationReason, continuation: number, previouslyExecuted: Set<string>, availableTools:ToolName[]=toolsFor(reason)): ToolResult {
  if (!calls.length) return toolError('invalid_arguments','Please use an available conference tool.',true);
  if (calls.some((call) => !TOOL_NAMES.includes(call.name))) return toolError('tool_unavailable','The Chair cannot receive that action at this time.',true);
  if (calls.some((call) => previouslyExecuted.has(call.id))) return toolError('duplicate_tool_call','This action has already received a ruling.',false);
  if (calls.some((call) => !availableTools.includes(call.name))) return toolError('tool_unavailable','That action is not available during this opportunity.',true);
  if (calls.some((call) => !Value.Check(ToolSchemas[call.name], call.arguments))) return toolError('invalid_arguments','Please provide the requested action in the required form.',true);
  if (calls.some((call) => terminal.has(call.name)) && calls.length !== 1) return toolError('invalid_arguments','A public or terminal action must stand alone.',true);
  if (calls.filter((call) => mutations.has(call.name)).length > 1) return toolError('duplicate_mutation','Only one notebook or research-bank update is allowed at one time.',true);
  if (!reason.startsWith('preparation') && continuation >= 7 && !(calls.length === 1 && terminal.has(calls[0]!.name))) return toolError('budget_exhausted','Please conclude this opportunity with one final action.',false);
  return { ok:true,data:{readOnly:calls.every((call)=>reads.has(call.name)),terminal:calls.some((call)=>terminal.has(call.name))} };
}
