import { Value } from '@sinclair/typebox/value';
import { TOOL_NAMES, ToolSchemas, type InvocationReason, type ToolCallInput, type ToolName, type ToolResult } from '../../contracts/src/index.js';

// § Phase 6: the per-reason exposure and terminal sets derive from the
// canonical InvocationRegistry — no hand-maintained mirror tables.
import { INVOCATIONS, toolsFor } from './invocation-registry.js';
import { activeHarnessExtensionRegistry } from '../../extensions/src/registry.js';
export { toolsFor };
const reads = new Set<ToolName>(['search_sources','read_source','read_research_bank','read_conference_notes','read_direct_notes','read_transcript','inspect_current_state']);
const mutations = new Set<ToolName>(['write_research_bank','write_conference_notes','write_position_paper','set_draft_resolution_role']);
const terminal = new Set<ToolName>(Object.values(INVOCATIONS).flatMap((spec) => [...spec.terminalTools]));

export function toolError(code: Extract<ToolResult,{ok:false}>['error']['code'], message: string, retryable = true): ToolResult { return { ok:false,error:{code,message,retryable} }; }
export function validateToolBatch(calls: ToolCallInput[], reason: InvocationReason, continuation: number, previouslyExecuted: Set<string>, availableTools:ToolName[]=toolsFor(reason)): ToolResult {
  if (!calls.length) return toolError('invalid_arguments','Please use an available conference tool.',true);
  const extensions = activeHarnessExtensionRegistry();
  const registrationFor = (name: string) => extensions?.toolByName(name);
  const isTerminal = (name: ToolName) => terminal.has(name) || registrationFor(name)?.manifest.sideEffect === 'terminal';
  const isMutation = (name: ToolName) => mutations.has(name) || registrationFor(name)?.manifest.sideEffect === 'write' || registrationFor(name)?.manifest.sideEffect === 'external';
  const isRead = (name: ToolName) => reads.has(name) || registrationFor(name)?.manifest.sideEffect === 'read';
  if (calls.some((call) => !TOOL_NAMES.includes(call.name) && !registrationFor(call.name))) return toolError('tool_unavailable','The Chair cannot receive that action at this time.',true);
  if (calls.some((call) => previouslyExecuted.has(call.id))) return toolError('duplicate_tool_call','This action has already received a ruling.',false);
  if (calls.some((call) => !availableTools.includes(call.name))) return toolError('tool_unavailable','That action is not available during this opportunity.',true);
  if (calls.some((call) => { const schema=TOOL_NAMES.includes(call.name)?ToolSchemas[call.name]:registrationFor(call.name)?.manifest.inputSchema;return !schema||!Value.Check(schema as never, call.arguments); })) return toolError('invalid_arguments','Please provide the requested action in the required form.',true);
  if (calls.some((call) => isTerminal(call.name)) && calls.length !== 1) return toolError('invalid_arguments','A public or terminal action must stand alone.',true);
  if (calls.filter((call) => isMutation(call.name)).length > 1) return toolError('duplicate_mutation','Only one mutation is allowed at one time.',true);
  if (!reason.startsWith('preparation') && continuation >= 7 && !(calls.length === 1 && isTerminal(calls[0]!.name))) return toolError('budget_exhausted','Please conclude this opportunity with one final action.',false);
  return { ok:true,data:{readOnly:calls.every((call)=>isRead(call.name)),terminal:calls.some((call)=>isTerminal(call.name))} };
}
