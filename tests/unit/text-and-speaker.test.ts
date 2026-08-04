import { describe, expect, it } from 'vitest';
import { codePointLength, normalizeText } from '../../packages/domain/src/text.js';
import { evaluateSpeech, selectSpeaker } from '../../packages/domain/src/procedure.js';

describe('bounded delegate content', () => {
  it('counts normalized Unicode code points instead of UTF-16 units', () => {
    expect(normalizeText('e\r\n')).toBe('e\n');
    expect(codePointLength('😀')).toBe(1);
  });
  it('cuts a speech at its word boundary', () => {
    const outcome=evaluateSpeech('one two three',1,120);
    expect(outcome.kind).toBe('cutoff');
    expect(outcome.published).toBe('one two');
  });
  it('does not select the prior speaker if another equally fair delegate requests',()=>{
    expect(selectSpeaker(['a','b'],{a:0,b:0},'a',(ids)=>ids[0]!)).toBe('b');
  });
});
