import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { COMPRESS_MIN_BYTES, compressiblePayload, wantsGzip } from '../../apps/api/src/server.js';

/** onSend gzip gate: big JSON compresses, everything else passes through. */
describe('api gzip gate', () => {
  it('accepts gzip with parameters and case variations', () => {
    expect(wantsGzip('gzip, deflate')).toBe(true);
    expect(wantsGzip('GZip;q=1.0')).toBe(true);
    expect(wantsGzip('deflate, br')).toBe(false);
    expect(wantsGzip(undefined)).toBe(false);
  });
  it('compresses only JSON at or above the floor', () => {
    expect(compressiblePayload('application/json', COMPRESS_MIN_BYTES)).toBe(true);
    expect(compressiblePayload('application/json; charset=utf-8', 1_000_000)).toBe(true);
    expect(compressiblePayload('application/json', COMPRESS_MIN_BYTES - 1)).toBe(false);
    expect(compressiblePayload('text/event-stream', 1_000_000)).toBe(false);
    expect(compressiblePayload(undefined, 1_000_000)).toBe(false);
  });
  it('round-trips a record payload through stdlib gzip', () => {
    const body = JSON.stringify({ rows: [{ id: 'a', text: 'x'.repeat(5000) }] });
    const gzipped = gunzipSync(gzipSync(body));
    expect(gzipped.toString('utf8')).toBe(body);
  });
});
