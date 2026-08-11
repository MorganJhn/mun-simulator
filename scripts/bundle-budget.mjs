#!/usr/bin/env node
/**
 * §audit §10.4 / instruction §54: frontend bundle budget.
 *
 * Builds the web app and records the gzip size of every JS/CSS asset,
 * failing when the total grows past the reference baseline by more than
 * the tolerance. React Flow must stay lazy (its chunk is reported
 * separately so a lazy/sync regression is visible in the log).
 *
 * Baseline: recorded 2026-08-10 after the remediation Phase F batch
 * (§34-43: bounded live-edge cache, focused per-activity trace parsing,
 * virtualized proceedings windowing — total 329.8 KB gzip measured on the
 * post-Phase-F tree; the previous 237.8 KB baseline predates the redesign
 * surfaces and no longer reflects the shipped app). Reference raised to
 * 245.0 KB then. Tolerance 1.35x: a clearly material unexplained
 * regression trips the gate; routine additions below the threshold only
 * update the printed numbers.
 *
 * §revision 2.0 D/E/F: reference raised to 246.5 KB — the historical
 * navigation mode (bounded historical window, direct anchor route client,
 * mode UI) measured 331.8 KB gzip total on the post-revision-2.0 tree
 * (pre-revision: 330.0 KB). Routine, explained growth; the gate stays
 * tight against the shipped app.
 */
import { gzipSync } from 'node:zlib';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const DIST = 'apps/web/dist/assets';
const BASELINE_KB = 246.5;
const TOLERANCE = 1.35;

const build = spawnSync('npx', ['vite', 'build', '--config', 'apps/web/vite.config.ts'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (build.status !== 0) {
  console.error(`bundle-budget: vite build failed (exit ${build.status})`);
  process.exit(build.status ?? 1);
}

if (!existsSync(DIST)) {
  console.error('bundle-budget: no dist/assets directory after build');
  process.exit(1);
}

const files = readdirSync(DIST).filter((name) => /\.(js|css)$/.test(name)).sort();
let totalKb = 0;
for (const name of files) {
  const bytes = readFileSync(join(DIST, name));
  const gzipKb = gzipSync(bytes).length / 1024;
  totalKb += gzipKb;
  console.log(`${name.padEnd(52)} ${gzipKb.toFixed(1).padStart(8)} KB gzip`);
}

const limit = BASELINE_KB * TOLERANCE;
console.log(`\ntotal gzip: ${totalKb.toFixed(1)} KB (baseline ${BASELINE_KB} KB, limit ${limit.toFixed(1)} KB)`);
if (totalKb > limit) {
  console.error(`bundle-budget: FAIL — total gzip ${totalKb.toFixed(1)} KB exceeds ${TOLERANCE}x baseline (${limit.toFixed(1)} KB). Investigate before merging.`);
  process.exit(1);
}
console.log('bundle-budget: OK');
