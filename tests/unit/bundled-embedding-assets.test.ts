import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(process.cwd(), 'assets/embedding-models/Xenova/all-MiniLM-L6-v2');
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8')) as {
  revision: string;
  files: Array<{ path: string; bytes: number; sha256: string }>;
};

describe('bundled embedding model', () => {
  it('contains only checksum-pinned local artifacts', () => {
    expect(manifest.revision).toBe('751bff37182d3f1213fa05d7196b954e230abad9');
    for (const file of manifest.files) {
      const bytes = readFileSync(resolve(root, file.path));
      expect(bytes.byteLength, file.path).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex'), file.path).toBe(file.sha256);
    }
  });
});
