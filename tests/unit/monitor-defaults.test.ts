import { describe, expect, it } from 'vitest';
import { DEFAULT_JUDGE_PROMPT } from '../../packages/application/src/execution/monitor-rules.js';
import { DEFAULT_LLM_MONITOR_EVERY_PERCENT, DEFAULT_LLM_MONITOR_EVERY_TOKENS, DEFAULT_LLM_MONITOR_SETTINGS, resolveMonitorConfig } from '../../packages/application/src/execution/monitor-defaults.js';

describe('resolveMonitorConfig (LLM defaults)', () => {
  it('deterministic with no keys stays off', () => {
    expect(resolveMonitorConfig({})).toEqual({ mode: 'deterministic', everyTokens: 0, everyPercent: 0, format: 'brief_nudge', prompt: DEFAULT_JUDGE_PROMPT });
  });
  it('llm with no trigger keys resolves to preset (every 20% of budget)', () => {
    const c = resolveMonitorConfig({ mode: 'llm' });
    expect(c.mode).toBe('llm');
    expect(c.everyTokens).toBe(DEFAULT_LLM_MONITOR_EVERY_TOKENS);
    expect(c.everyPercent).toBe(DEFAULT_LLM_MONITOR_EVERY_PERCENT);
    expect(c.format).toBe('brief_nudge');
    expect(c.prompt).toBe(DEFAULT_JUDGE_PROMPT);
  });
  it('explicit 0 keeps the rule off even in llm mode', () => {
    expect(resolveMonitorConfig({ mode: 'llm', everyTokens: '0', everyPercent: '0' })).toMatchObject({ everyTokens: 0, everyPercent: 0 });
  });
  it('explicit values override defaults', () => {
    expect(resolveMonitorConfig({ mode: 'llm', everyTokens: '1000', everyPercent: '10', format: 'freeform', prompt: 'custom' })).toEqual({ mode: 'llm', everyTokens: 1000, everyPercent: 10, format: 'freeform', prompt: 'custom' });
  });
  it('whitespace and empty string treated as unset → llm preset', () => {
    expect(resolveMonitorConfig({ mode: 'llm', everyTokens: '  ', everyPercent: '' }).everyPercent).toBe(20);
  });
  it('DEFAULT_LLM_MONITOR_SETTINGS matches resolveMonitorConfig(llm) serialized', () => {
    expect(DEFAULT_LLM_MONITOR_SETTINGS['monitor.mode']).toBe('llm');
    expect(DEFAULT_LLM_MONITOR_SETTINGS['monitor.trigger.every-tokens']).toBe(String(DEFAULT_LLM_MONITOR_EVERY_TOKENS));
    expect(DEFAULT_LLM_MONITOR_SETTINGS['monitor.trigger.every-percent']).toBe(String(DEFAULT_LLM_MONITOR_EVERY_PERCENT));
    expect(DEFAULT_LLM_MONITOR_SETTINGS['monitor.llm.prompt']).toBe(DEFAULT_JUDGE_PROMPT);
  });
});
