import { describe, expect, it } from 'vitest';
import { buildLexicalQueries } from '../../packages/application/src/source-search/lexical-query.js';

describe('buildLexicalQueries', () => {
  it('deduplicates terms, drops stop words, and emits strict and relaxed prefix queries', () => {
    expect(buildLexicalQueries('What are the PAROS rules for plastic plastic waste?')).toEqual({
      terms: ['paros', 'rules', 'plastic', 'waste'],
      strict: '"paros"* AND "rules"* AND "plastic"* AND "waste"*',
      relaxed: '"paros"* OR "rules"* OR "plastic"* OR "waste"*',
    });
  });

  it('falls back to sanitized original tokens when every token is a stop word', () => {
    expect(buildLexicalQueries('what is it')).toMatchObject({ terms: ['what', 'is', 'it'] });
  });

  it('returns empty expressions for punctuation only', () => {
    expect(buildLexicalQueries('?!')).toEqual({ terms: [], strict: '', relaxed: '' });
  });
});
