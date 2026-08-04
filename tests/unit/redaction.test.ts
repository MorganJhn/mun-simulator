import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../../packages/providers/src/index.js';

describe('provider redaction',()=>{
  it('removes known sentinel secrets from recorded payloads',()=>{
    const raw=redactSecrets({Authorization:'Bearer SENTINEL',nested:{api_key:'SENTINEL',cookie:'SENTINEL'},safe:'ok'});expect(JSON.stringify(raw)).not.toContain('SENTINEL');expect(raw).toMatchObject({Authorization:'[REDACTED]',nested:{api_key:'[REDACTED]',cookie:'[REDACTED]'},safe:'ok'});
  });
});
