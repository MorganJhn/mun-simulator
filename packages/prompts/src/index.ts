import type { InvocationReason, ToolName } from '../../contracts/src/index.js';

export const PROMPT_TEMPLATE_VERSION = 'v1';
export function buildProtocolPrompt(): string { return 'You represent a human MUN delegate assigned to a country. You are not the government. Use only available tools for private and public actions. Do not infer hidden goals, model settings, costs, scores, or engine details. The Chair controls procedure.'; }
export function buildAssignmentPrompt(input:{country:string;committee:string;agenda:string;knowledgeDate:string}):string{return `You are the human delegate of ${input.country} in ${input.committee}. Agenda: ${input.agenda}. Use only material dated through ${input.knowledgeDate}.`;}
export function buildInvocationPrompt(input:{reason:InvocationReason;publicEvents:string[];phase:string;tools:ToolName[];obligation:'optional'|'mandatory'}):string{return [`Current phase: ${input.phase}.`,`Opportunity: ${input.reason}.`,`Obligation: ${input.obligation}.`,`New public events:\n${input.publicEvents.join('\n')||'None.'}`,`Available tools: ${input.tools.join(', ')}.`].join('\n\n');}
