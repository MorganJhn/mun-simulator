// §LLM monitor: canonical default configuration for the LLM judge.
// Deterministic remains the global default (no cost, no surprise spend).
// When an operator switches to `llm`, the trigger / prompt / format
// defaults below make the judge immediately useful without extra saves —
// the provider invocation resolves unset values to these, and the UI
// offers a one-click "Apply LLM defaults" preset that persists them.

import { DEFAULT_JUDGE_PROMPT } from './monitor-rules.js';

export const DEFAULT_LLM_MONITOR_EVERY_TOKENS = 0 as const;

export const DEFAULT_LLM_MONITOR_EVERY_PERCENT = 20 as const;

export const DEFAULT_LLM_MONITOR_FORMAT = 'brief_nudge' as const;
/** Persistable preset — what the Runtime "Apply defaults" button writes. */
export const DEFAULT_LLM_MONITOR_SETTINGS = {
  'monitor.mode': 'llm',
  'monitor.trigger.every-tokens': String(DEFAULT_LLM_MONITOR_EVERY_TOKENS),
  'monitor.trigger.every-percent': String(DEFAULT_LLM_MONITOR_EVERY_PERCENT),
  'monitor.llm.format': DEFAULT_LLM_MONITOR_FORMAT,
  'monitor.llm.prompt': DEFAULT_JUDGE_PROMPT,
} as const satisfies Record<string, string>;

/** Effective LLM config seen by the engine (triggers never both off). */
export const DEFAULT_LLM_MONITOR_EFFECTIVE = {
  mode: 'llm' as const,
  everyTokens: DEFAULT_LLM_MONITOR_EVERY_TOKENS,
  everyPercent: DEFAULT_LLM_MONITOR_EVERY_PERCENT,
  format: DEFAULT_LLM_MONITOR_FORMAT,
  prompt: DEFAULT_JUDGE_PROMPT,
} as const;

export type ResolvedMonitorConfig = {
  mode: 'deterministic' | 'llm';
  everyTokens: number;
  everyPercent: number;
  format: 'brief_nudge' | 'freeform';
  prompt: string;
};

export function resolveMonitorConfig(input: {
  mode?: string | undefined;
  everyTokens?: string | undefined;
  everyPercent?: string | undefined;
  format?: string | undefined;
  prompt?: string | undefined;
}): ResolvedMonitorConfig {
  const mode = input.mode === 'llm' ? 'llm' : 'deterministic';
  const rawTokens = input.everyTokens?.trim();
  const rawPercent = input.everyPercent?.trim();
  // When llm mode and the trigger key is unset, fall back to the preset
  // so the judge fires every 20% of budget. Deterministic keeps 0.
  // An explicit "0" stays off — only missing keys default.
  const everyTokens =
    rawTokens === undefined || rawTokens === ''
      ? mode === 'llm'
        ? DEFAULT_LLM_MONITOR_EVERY_TOKENS
        : 0
      : Number(rawTokens) || 0;
  const everyPercent =
    rawPercent === undefined || rawPercent === ''
      ? mode === 'llm'
        ? DEFAULT_LLM_MONITOR_EVERY_PERCENT
        : 0
      : Number(rawPercent) || 0;
  const format = input.format === 'freeform' ? 'freeform' : 'brief_nudge';
  const prompt = input.prompt?.trim() ? input.prompt.trim() : DEFAULT_JUDGE_PROMPT;
  return { mode, everyTokens, everyPercent, format, prompt };
}
