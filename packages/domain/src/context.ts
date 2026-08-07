/** §audit BENCH-03: the recall ceiling and every enforcement threshold are
 * calibrated against the SAME counting method used at runtime — the
 * byte-estimated `estimateTokens` (≈2 bytes/token) that both adapters
 * report as `method: 'byte_estimated'` in context_telemetry. Heuristic
 * counts are never presented as exact. */
export const DEFAULT_RECALL_CEILING = 300_000;
export type ContextLevel = 'normal'|'warning'|'compact'|'hard_stop';
export function estimateTokens(serializedRequest: string): number { return Math.ceil(Buffer.byteLength(serializedRequest,'utf8') / 2); }
export function contextLevel(tokens: number, effectiveLimit = DEFAULT_RECALL_CEILING): ContextLevel { if(tokens>=Math.floor(effectiveLimit*.9))return'hard_stop';if(tokens>=Math.floor(effectiveLimit*.8))return'compact';if(tokens>=Math.floor(effectiveLimit*.7))return'warning';return'normal'; }
export function effectiveRecallLimit(providerLimit?: number, reserve = 8192, margin = 8192): number { return providerLimit===undefined?DEFAULT_RECALL_CEILING:Math.min(DEFAULT_RECALL_CEILING,providerLimit-reserve-margin); }
export function compactionBrief(input:{country:string;committee:string;agenda:string;knowledgeDate:string;phase:string;cursor:number;notebook:string;ownSpeeches:string[];lastPublicEvents:string[];activeSession?:{kind:string;stage:string}|null;tools:string[]}):string { const base=[`Delegate: ${input.country}.`,`Committee: ${input.committee}.`,`Agenda: ${input.agenda}.`,`Scenario date: ${input.knowledgeDate}.`,`Phase: ${input.phase}.`,`Last seen public event: ${input.cursor}.`];if(input.activeSession)base.push(`Active session: ${input.activeSession.kind} (${input.activeSession.stage}).`);return [...base,`Conference notebook:\n${input.notebook}`,`Own public utterances:\n${input.ownSpeeches.join('\n')}`,`Last public events:\n${input.lastPublicEvents.slice(-12).join('\n')}`,`Available tools: ${input.tools.join(', ')}.`].join('\n\n'); }
