// §LLM monitor: pure trigger-rule evaluation and judge prompt assembly.
// Trigger rules (every N tokens used, every N% of the token budget) are
// independent: the first read fires once the FIRST rule's delta is crossed
// from zero, then again after the same delta from the previous read.
// Delegate material content never enters the judge context — only
// meta-progress (status, task focus counts, token usage, artifact revision
// counts), per the operator-prompt contract:
//   "do not give guidance based on the delegate's material work. be unbiased."

export const DEFAULT_JUDGE_PROMPT =
  'Give a short and brief nudge for the delegate, taking into account their current progress and remaining token budget. ' +
  'Do not give guidance based on the delegate material. Be unbiased. ' +
  'The token budget is a resource meant to be used effectively: concluding with most of it unused means the delegate under-invested ' +
  'in their preparation, and exhausting it without concluding means over-spend. When ample budget remains, nudge toward investing ' +
  'it in deeper, more thorough preparation (more research, more refinement); when little remains, nudge toward concluding cleanly.';

export type MonitorMode = 'deterministic' | 'llm';
export type MonitorResponseFormat = 'brief_nudge' | 'freeform';

export type MonitorReadPoint = { tokens: number; percent: number };

export function shouldJudgeRead(
  last: MonitorReadPoint | null,
  usedTokens: number,
  budget: number,
  everyTokens: number,
  everyPercent: number,
): boolean {
  if (budget <= 0 || usedTokens <= 0) return false;
  if (everyTokens <= 0 && everyPercent <= 0) return false;
  const from = last ?? { tokens: 0, percent: 0 };
  if (everyTokens > 0 && usedTokens - from.tokens >= everyTokens) return true;
  if (everyPercent > 0 && (usedTokens - from.tokens) / budget * 100 >= everyPercent) return true;
  return false;
}

export function monitorReadPoint(usedTokens: number, budget: number): MonitorReadPoint {
  const percent = budget > 0 ? Math.max(0, Math.floor(usedTokens / budget * 100)) : 0;
  return { tokens: Math.max(0, usedTokens), percent };
}

/** Judge system prompt: configured prompt, plus the format instruction for
 *  'brief_nudge' (single short nudge, no preamble). */
export function judgeSystemPrompt(config: { prompt: string; format: MonitorResponseFormat }): string {
  if (config.format === 'freeform') return config.prompt;
  return `${config.prompt}\nReply with a single short nudge to this delegate, no preamble, no explanation.`;
}

/** Judge user message: meta-progress only — never delegate material. */
export function judgeProgressSurvey(input: {
  country: string;
  status: string;
  currentTask: string | null;
  tasks: Array<{ task: string; focusCount: number }>;
  usedTokens: number;
  budget: number;
  sourceReads: number;
  toolCalls: number;
  failures: number;
  positionPaperRevision: number | null;
  researchRevision: number;
  notebookRevision: number;
  /** True when the engine has switched the delegate to conclude mode —
   *  its opportunity allowance is nearly spent. */
  finalizing: boolean;
}): string {
  const remaining = Math.max(0, input.budget - input.usedTokens);
  const pct = input.budget > 0 ? Math.floor(input.usedTokens / input.budget * 100) : 0;
  const tasks = input.tasks.map((task) => `${task.task.replaceAll('_', ' ')} (${task.focusCount} focuses)`).join('; ');
  return [
    `Delegate: ${input.country} — status ${input.status}${input.currentTask ? `, current focus: ${input.currentTask.replaceAll('_', ' ')}` : ''}.`,
    `Progress: research revision ${input.researchRevision}, position paper revision ${input.positionPaperRevision ?? 'none'}, conference notes revision ${input.notebookRevision}; source reads ${input.sourceReads}; tool calls ${input.toolCalls}; provider failures ${input.failures}.`,
    `Token budget: ${input.usedTokens} of ${input.budget} generated tokens used (${pct}%); ${remaining} remaining. ` +
    `The budget is meant to be used effectively: very low utilization at completion indicates under-investment, exhaustion without concluding indicates over-spend.`,
    input.finalizing ? 'FINALIZE MODE: the engine has switched this delegate to conclude mode and its opportunity allowance is nearly spent — prioritize concluding (end_preparation) over further investment.' : '',
    tasks.length > 0 ? `Focus history: ${tasks}.` : '',
  ].filter(Boolean).join('\n');
}