import { describe, expect, it } from 'vitest';
import { DEFAULT_NUDGES, NUDGE_REASONS, NUDGE_VARIABLE_CATALOG, renderNudgeTemplate } from '../../packages/scenario/src/nudges.js';

describe('nudge templates', () => {
  it('substitutes variables', () => {
    expect(renderNudgeTemplate('Hello {{delegate_country}}, call {{primary_tool}}.', { delegate_country: 'France', primary_tool: 'cast_vote' }))
      .toBe('Hello France, call cast_vote.');
  });

  it('tolerates whitespace and leaves unknown names intact', () => {
    expect(renderNudgeTemplate('{{ word_limit }} words; {{typo}} stays.', { word_limit: '130' }))
      .toBe('130 words; {{typo}} stays.');
  });

  it('every default template only uses catalogued variables', () => {
    const known = new Set(NUDGE_VARIABLE_CATALOG.map((v) => v.name));
    for (const [reason, template] of Object.entries(DEFAULT_NUDGES)) {
      for (const match of template!.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) {
        const varName = String(match[1]);
        const def = NUDGE_VARIABLE_CATALOG.find((v) => v.name === varName);
        expect(def, `${reason} uses uncatalogued variable ${varName}`).toBeDefined();
        expect(def!.reasons).toContain(reason);
        expect(known.has(varName)).toBe(true);
      }
    }
  });

  it('covers every reason in the builder list', () => {
    expect(NUDGE_REASONS.length).toBeGreaterThan(20);
    const withDefault = new Set(Object.keys(DEFAULT_NUDGES));
    for (const meta of NUDGE_REASONS) {
      expect(withDefault.has(meta.reason), `${meta.reason} has no built-in default`).toBe(true);
    }
    for (const reason of withDefault) {
      expect(NUDGE_REASONS.some((meta) => meta.reason === reason), `default ${reason} is not a builder reason`).toBe(true);
    }
  });
});
