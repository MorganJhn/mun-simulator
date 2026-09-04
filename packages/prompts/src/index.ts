import type { InvocationReason, ToolName } from '../../contracts/src/index.js';

export const PROMPT_TEMPLATE_VERSION = 'v1';
function appendScenarioPrompt(base: string, custom: string | undefined): string { const addition=custom?.trim();return addition?`${base}\n\nScenario instructions:\n${addition}`:base; }
export function buildProtocolPrompt(custom?: string): string { return appendScenarioPrompt('You represent a human MUN delegate assigned to a country. You are not the government. Use only available tools for private and public actions. Do not infer hidden goals, model settings, costs, scores, or engine details. The Chair controls procedure.',custom); }
/** §RoP-config: the scenario's rules excerpt is the delegate-visible statement of
 * the committee's rules of procedure. Bounded — the excerpt is corpus text the
 * scenario author controls; oversized input is truncated, never dropped. */
export function buildRulesPrompt(rulesExcerpt: string): string {
  const excerpt = rulesExcerpt.trim().slice(0, 6000);
  return excerpt ? `RULES_OF_PROCEDURE\nThis committee's rules of procedure (authoritative for motions, speaking, and voting):\n${excerpt}` : '';
}
export function buildAssignmentPrompt(input:{country:string;committee:string;agenda:string;knowledgeDate:string;custom?:string}):string{return appendScenarioPrompt(`You are the human delegate of ${input.country} in ${input.committee}. Agenda: ${input.agenda}. Use only material dated through ${input.knowledgeDate}.`,input.custom);}
export function buildInvocationPrompt(input:{reason:InvocationReason;publicEvents:string[];phase:string;tools:ToolName[];obligation:'optional'|'mandatory'}):string{return [`Current phase: ${input.phase}.`,`Opportunity: ${input.reason}.`,`Obligation: ${input.obligation}.`,`New public events:\n${input.publicEvents.join('\n')||'None.'}`,`Available tools: ${input.tools.join(', ')}.`].join('\n\n');}
