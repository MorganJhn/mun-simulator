import { describe, expect, it } from 'vitest';
import { buildRulesPrompt } from '../../packages/prompts/src/index.js';

describe('buildRulesPrompt (RoP → harness flow)', () => {
  it('wraps the scenario rules excerpt in an authoritative RULES_OF_PROCEDURE block', () => {
    const prompt = buildRulesPrompt('Moderated caucus motions require a topic and total duration.');
    expect(prompt).toContain('RULES_OF_PROCEDURE');
    expect(prompt).toContain('Moderated caucus motions require a topic');
  });
  it('emits nothing for an empty excerpt (no empty system message)', () => {
    expect(buildRulesPrompt('   ')).toBe('');
  });
  it('truncates oversized excerpts instead of dropping them', () => {
    const long = 'rule '.repeat(4000);
    const prompt = buildRulesPrompt(long);
    expect(prompt.length).toBeLessThanOrEqual(6200);
    expect(prompt.startsWith('RULES_OF_PROCEDURE')).toBe(true);
  });
});
