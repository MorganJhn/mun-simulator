import { Value } from '@sinclair/typebox/value';
import { TOOL_NAMES, ToolSchemas, type InvocationReason, type ToolCallInput, type ToolName, type ToolResult } from '../../contracts/src/index.js';

// § Phase 6: the per-reason exposure and terminal sets derive from the
// canonical InvocationRegistry — no hand-maintained mirror tables.
import { toolsFor } from './invocation-registry.js';
import { permissiveUnionObjectSchema, type JsonSchema } from './provider-schema.js';
export { toolsFor };
const reads = new Set<ToolName>(['search_sources','read_source','read_research_bank','read_conference_notes','read_direct_notes','read_transcript','inspect_current_state']);
const writes = new Set<ToolName>(['write_research_bank','write_conference_notes','write_position_paper','set_draft_resolution_role','submit_roll_call','request_gsl','cancel_gsl_request','give_gsl_speech','approve_gsl','remove_gsl','recognize_gsl_speaker','close_roll_call']);

/** §18: the IMMUTABLE view of extension tool metadata domain code may
 * consume. Domain never imports the extension runtime — the application
 * passes this plain view (or undefined = core-only). */
export interface ToolCatalogView {
  tool(id: string): { name: string } | undefined;
  toolByName(name: string): { sideEffect: ToolClass; inputSchema: Record<string, unknown>; requiredRights?: string[] } | undefined;
}

/** §7: the ONE canonical tool classification. Core tools classify from the
 * read/write sets and the invocation registry's terminal sets; extension
 * tools classify from their manifest `sideEffect` — never a hand-maintained
 * name list in the executor. Any other core tool is treated as a terminal
 * action (they are all actions by construction). */
export type ToolClass = 'read' | 'write' | 'external' | 'terminal';
export function classifyTool(name: string, catalog?: ToolCatalogView): ToolClass {
  const extension = catalog?.toolByName(name);
  if (extension) return extension.sideEffect;
  if (reads.has(name as ToolName)) return 'read';
  if (writes.has(name as ToolName)) return 'write';
  return 'terminal';
}

export function toolError(code: Extract<ToolResult,{ok:false}>['error']['code'], message: string, retryable = true): ToolResult { return { ok:false,error:{code,message,retryable} }; }
/** The engine's format gate for a tool schema: union schemas (raise_motion)
 * are checked in their PERMISSIVE form — per-variant required fields stay
 * enforced, cross-variant extras are tolerated and ruled on semantically.
 * See permissiveUnionObjectSchema. */
export function gateSchemaFor(schema: unknown): unknown {
  if (schema !== null && typeof schema === 'object' && (Array.isArray((schema as JsonSchema).anyOf) || Array.isArray((schema as JsonSchema).oneOf))) {
    return permissiveUnionObjectSchema(schema as JsonSchema);
  }
  return schema;
}
export function validateToolBatch(calls: ToolCallInput[], reason: InvocationReason, continuation: number, previouslyExecuted: Set<string>, availableTools:ToolName[]=toolsFor(reason), catalog?: ToolCatalogView): ToolResult {
  if (!calls.length) return toolError('invalid_arguments','Please use an available conference tool.',true);
  const registrationFor = (name: string) => catalog?.toolByName(name);
  const isTerminal = (name: ToolName) => classifyTool(name, catalog) === 'terminal';
  const isRead = (name: ToolName) => classifyTool(name, catalog) === 'read';
  if (calls.some((call) => !TOOL_NAMES.includes(call.name) && !registrationFor(call.name))) return toolError('tool_unavailable','The Chair cannot receive that action at this time.',true);
  if (calls.some((call) => previouslyExecuted.has(call.id))) return toolError('duplicate_tool_call','This action has already received a ruling.',false);
  if (calls.some((call) => !availableTools.includes(call.name))) return toolError('tool_unavailable','That action is not available during this opportunity.',true);
  const invalidCall = calls.find((call) => {
    const schema = TOOL_NAMES.includes(call.name) ? ToolSchemas[call.name] : registrationFor(call.name)?.inputSchema;
    return !schema || !Value.Check(gateSchemaFor(schema) as never, call.arguments);
  });
  if (invalidCall) {
    const schema = TOOL_NAMES.includes(invalidCall.name as ToolName) ? ToolSchemas[invalidCall.name as ToolName] : registrationFor(invalidCall.name)?.inputSchema;
    let detail = 'Please provide the requested action in the required form.';
    try {
      const gated = gateSchemaFor(schema) as never;
      let first: unknown;
      for (const err of (Value.Errors(gated, invalidCall.arguments) as unknown as Iterable<unknown>)) { first = err; break; }
      if (first && typeof first === 'object' && 'path' in first && 'message' in first && 'value' in first) {
        const rawPath = typeof (first as { path: unknown }).path === 'string' ? (first as { path: string }).path : '';
        const prettyPath = rawPath.replace(/^\//, '').replaceAll('/', '.');
        const gotValue = (first as { value: unknown }).value;
        const got = JSON.stringify(gotValue);
        const typeName = typeof gotValue;
        const msg = typeof (first as { message: unknown }).message === 'string' ? (first as { message: string }).message : 'invalid value';
        const field = prettyPath ? `${invalidCall.name}.${prettyPath}` : invalidCall.name;
        detail = `${field}: ${msg} (got ${got} (${typeName}))`;
        if ((invalidCall.name as string) === 'web_search' && prettyPath.includes('max_results')) detail += ' -- expected integer 1-10';
        if ((invalidCall.name as string) === 'web_search' && prettyPath.includes('include_content')) detail += ' -- expected boolean';
      } else if (first) {
        detail = `${invalidCall.name}: invalid arguments ${JSON.stringify(invalidCall.arguments)}`;
      } else {
        detail = `${invalidCall.name}: invalid arguments ${JSON.stringify(invalidCall.arguments)}`;
      }
    } catch {
      detail = `${invalidCall.name}: invalid arguments`;
    }
    return toolError('invalid_arguments', detail, true);
  }
  if (calls.some((call) => isTerminal(call.name)) && calls.length !== 1) return toolError('invalid_arguments','A public or terminal action must stand alone.',true);
  // §parallel mutations: multiple writes in one batch are ALLOWED — the
  // tool loop applies them sequentially against the staged view, and
  // per-call guards (revision conflicts, per-delegate paper limits,
  // distinct-update limits) answer a conflicting sibling with a targeted
  // error instead of rejecting the whole batch.
  if (!reason.startsWith('preparation') && continuation >= 7 && !(calls.length === 1 && isTerminal(calls[0]!.name))) return toolError('budget_exhausted','Please conclude this opportunity with one final action.',false);
  return { ok:true,data:{readOnly:calls.every((call)=>isRead(call.name)),terminal:calls.some((call)=>isTerminal(call.name))} };
}
