import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../../packages/providers/src/index.js';

describe('provider redaction',()=>{
  it('removes known sentinel secrets from recorded payloads',()=>{
    const raw=redactSecrets({Authorization:'Bearer SENTINEL',nested:{api_key:'SENTINEL',cookie:'SENTINEL'},safe:'ok'});expect(JSON.stringify(raw)).not.toContain('SENTINEL');expect(raw).toMatchObject({Authorization:'[REDACTED]',nested:{api_key:'[REDACTED]',cookie:'[REDACTED]'},safe:'ok'});
  });
  it('redacts normalized spellings (camelCase, dash, token variants) but keeps token-usage telemetry',()=>{
    const raw=redactSecrets({
      apiKey:'S1',access_token:'S2',refresh_token:'S3','proxy-authorization':'S4','set-cookie':'S5',Token:'S6',
      usage:{inputTokens:123,outputTokens:45,cachedTokens:0},
      tokenizer:'byte_estimated',
      model:'deepseek-v4-flash',
    }) as { usage: { inputTokens: number; outputTokens: number; cachedTokens: number }; tokenizer: string };
    expect(JSON.stringify(raw)).not.toMatch(/S[1-6]/);
    expect(raw).toMatchObject({apiKey:'[REDACTED]',access_token:'[REDACTED]',refresh_token:'[REDACTED]','proxy-authorization':'[REDACTED]','set-cookie':'[REDACTED]',Token:'[REDACTED]'});
    expect(raw.usage).toEqual({inputTokens:123,outputTokens:45,cachedTokens:0});
    expect(raw.tokenizer).toBe('byte_estimated');
  });
});
