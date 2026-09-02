#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDir, '..');
const manifestPath = resolve(root, 'assets/embedding-models/Xenova/all-MiniLM-L6-v2/manifest.json');
const raw = readFileSync(manifestPath, 'utf8');
const manifest = JSON.parse(raw);

const model = 'Xenova/all-MiniLM-L6-v2';
const base = `https://huggingface.co/${model}/resolve/${manifest.revision}`;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertArtifact(file, bytes) {
  if (bytes.byteLength !== file.bytes) throw new Error(`Size mismatch for ${file.path}`);
  if (digest(bytes) !== file.sha256) throw new Error(`SHA-256 mismatch for ${file.path}`);
}

function isValidExisting(dest, file) {
  if (!existsSync(dest)) return false;
  try {
    const bytes = readFileSync(dest);
    assertArtifact(file, bytes);
    return true;
  } catch {
    return false;
  }
}

for (const file of manifest.files) {
  const dest = resolve(root, 'assets/embedding-models/Xenova/all-MiniLM-L6-v2', file.path);
  const tmp = `${dest}.tmp.${process.pid}`;

  if (isValidExisting(dest, file)) {
    console.log(`skip ${file.path} (already valid)`);
    // clean stray tmp if present
    if (existsSync(tmp)) {
      try { unlinkSync(tmp); } catch {}
    }
    continue;
  }

  const url = `${base}/${file.path}`;
  console.log(`fetch ${file.path} from ${url}`);

  mkdirSync(dirname(dest), { recursive: true });
  mkdirSync(dirname(tmp), { recursive: true });

  let bytes;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Fetch failed ${res.status} ${res.statusText} for ${url}`);
    const ab = await res.arrayBuffer();
    bytes = Buffer.from(ab);
  } catch (err) {
    if (existsSync(tmp)) try { unlinkSync(tmp); } catch {}
    console.error(`download failed for ${file.path}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  try {
    assertArtifact(file, bytes);
  } catch (err) {
    if (existsSync(tmp)) try { unlinkSync(tmp); } catch {}
    // ensure no partial dest corruption — temp not yet written, so just fail
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // write to temp sibling then verify then rename atomically
  try {
    writeFileSync(tmp, bytes);
    // re-read and verify from temp to catch disk issues
    const written = readFileSync(tmp);
    assertArtifact(file, written);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    console.error(`verification failed for ${file.path}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  try {
    renameSync(tmp, dest);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    console.error(`rename failed for ${file.path}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  console.log(`verified ${file.path} (${bytes.byteLength} bytes)`);
}

console.log('All artifacts verified.');
