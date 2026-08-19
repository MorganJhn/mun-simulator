#!/usr/bin/env node
/**
 * Phase G (§47) architecture fixture test.
 *
 * Runs the real checker (scripts/check-architecture.mjs) against synthetic
 * fixture trees via MUN_CHECK_ARCH_ROOT:
 *   1. a CLEAN tree must pass (exit 0),
 *   2. each PROHIBITED edge inserted into the fixture tree must fail with a
 *      message naming the edge,
 *   3. a raw-SQL call inside packages/application must fail,
 *   4. a reintroduced packages/engine directory must fail.
 *
 * Usage: node scripts/check-architecture.test.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECKER = join(dirname(fileURLToPath(import.meta.url)), 'check-architecture.mjs');

function runChecker(root) {
  try {
    execFileSync(process.execPath, [CHECKER], { env: { ...process.env, MUN_CHECK_ARCH_ROOT: root }, encoding: 'utf8' });
    return { ok: true, out: '' };
  } catch (err) {
    return { ok: false, out: String(err.stdout ?? '') + String(err.stderr ?? '') };
  }
}

function fixtureTree(files) {
  const root = mkdtempSync(join(tmpdir(), 'mun-arch-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

let failures = 0;
function check(cond, label, detail) {
  if (cond) {
    console.log(`  ok: ${label}`);
  } else {
    console.error(`  FAIL: ${label}${detail ? `\n    ${detail}` : ''}`);
    failures += 1;
  }
}

// 1. Clean tree: leaf packages + application, no cross-boundary imports.
const clean = fixtureTree({
  'packages/domain/src/a.ts': "export const a = 1;\n",
  'packages/ports/src/b.ts': "import type { A } from '../../domain/src/a.js'; export type { A };\n",
  'packages/persistence/src/c.ts': "import { a } from '../../domain/src/a.js'; export const c = a;\n",
  'packages/application/src/simulation-engine.ts': "import { c } from '../../persistence/src/c.js'; export const engine = c;\n",
  'packages/application/src/index.ts': "import { engine } from './simulation-engine.js'; export const run = engine;\n",
  'apps/api/src/main.ts': "import { run } from '../../../packages/application/src/index.js'; console.log(run);\n",
});
const cleanRun = runChecker(clean);
check(cleanRun.ok, 'clean fixture tree passes', cleanRun.out);
rmSync(clean, { recursive: true, force: true });

// 2. Prohibited edges.
for (const [label, rel, content] of [
  ['domain -> application', 'packages/domain/src/bad.ts', "import { run } from '../../application/src/index.js'; export const bad = run;\n"],
  ['domain -> persistence', 'packages/domain/src/bad2.ts', "import { c } from '../../persistence/src/c.js'; export const bad = c;\n"],
  ['ports -> application', 'packages/ports/src/bad.ts', "import { run } from '../../application/src/index.js'; export const bad = run;\n"],
  ['ports -> persistence', 'packages/ports/src/bad2.ts', "import { c } from '../../persistence/src/c.js'; export const bad = c;\n"],
  ['persistence -> application', 'packages/persistence/src/bad.ts', "import { run } from '../../application/src/index.js'; export const bad = run;\n"],
  ['providers -> application', 'packages/providers/src/bad.ts', "import { run } from '../../application/src/index.js'; export const bad = run;\n"],
  ['web -> persistence', 'apps/web/src/bad.ts', "import { c } from '../../../packages/persistence/src/c.js'; export const bad = c;\n"],
]) {
  const root = fixtureTree({
    'packages/domain/src/a.ts': "export const a = 1;\n",
    'packages/persistence/src/c.ts': "import { a } from '../../domain/src/a.js'; export const c = a;\n",
    'packages/application/src/index.ts': "export const run = 1;\n",
    [rel]: content,
  });
  const result = runChecker(root);
  check(!result.ok, `${label} is rejected`, result.out);
  check(result.out.includes(`${label.split(' -> ')[0]} -> ${label.split(' -> ')[1]}`) || result.out.includes('forbidden edge'), `${label} names the edge`, result.out);
  rmSync(root, { recursive: true, force: true });
}

// 3. Raw SQL inside application is rejected.
const sqlRoot = fixtureTree({
  'packages/application/src/index.ts': "export const run = 1;\n",
  'packages/application/src/bad.ts': "import type { Database } from 'better-sqlite3'; export function q(db: Database) { return db.prepare('SELECT 1').get(); }\n",
});
const sqlRun = runChecker(sqlRoot);
check(!sqlRun.ok, 'application raw SQL is rejected', sqlRun.out);
check(sqlRun.out.includes('raw SQL in application'), 'raw SQL message names the file', sqlRun.out);
rmSync(sqlRoot, { recursive: true, force: true });

// 4. Reintroduced packages/engine is rejected.
const engineRoot = fixtureTree({
  'packages/application/src/index.ts': "export const run = 1;\n",
  'packages/engine/src/index.ts': "export const legacy = 1;\n",
});
const engineRun = runChecker(engineRoot);
check(!engineRun.ok, 'packages/engine reintroduction is rejected', engineRun.out);
check(engineRun.out.includes('packages/engine must not exist'), 'engine message is explicit', engineRun.out);
rmSync(engineRoot, { recursive: true, force: true });

// 5. §27.1: securityClass:'public' is permit-listed to GET /health only.
const publicRejected = fixtureTree({
  'apps/api/src/routes/x.ts': "export function register(server: any) {\n  server.get('/api/v1/whoami',{config:{securityClass:'public'}},async()=>({}));\n}\n",
});
const publicRealRun = runChecker(publicRejected);
check(!publicRealRun.ok, 'a non-health public route is rejected', publicRealRun.out);
check(publicRealRun.out.includes('/api/v1/whoami'), 'public-route rejection names the path', publicRealRun.out);
rmSync(publicRejected, { recursive: true, force: true });

const publicHealth = fixtureTree({
  'apps/api/src/routes/admin.ts': "export function register(server: any) {\n  server.get('/health',{config:{securityClass:'public'}},async()=>({ok:true}));\n}\n",
});
const publicHealthRun = runChecker(publicHealth);
check(publicHealthRun.ok, 'public GET /health stays allowlisted', publicHealthRun.out);
rmSync(publicHealth, { recursive: true, force: true });

const publicMutating = fixtureTree({
  'apps/api/src/routes/admin.ts': "export function register(server: any) {\n  server.post('/health',{config:{securityClass:'public'}},async()=>({ok:true}));\n}\n",
});
const publicMutatingRun = runChecker(publicMutating);
check(!publicMutatingRun.ok, 'a mutating public route is rejected', publicMutatingRun.out);
rmSync(publicMutating, { recursive: true, force: true });

// §27.1: a public route declared OUTSIDE src/routes (e.g. directly in
// server.ts) must also be rejected — the guard scans the whole API src tree.
const publicOutsideRoutes = fixtureTree({
  'apps/api/src/server.ts': "export function register(server: any) {\n  server.get('/api/v1/whoami',{config:{securityClass:'public'}},async()=>({}));\n}\n",
  'apps/api/src/routes/admin.ts': "export function register(server: any) {\n  server.get('/health',{config:{securityClass:'public'}},async()=>({ok:true}));\n}\n",
});
const publicOutsideRoutesRun = runChecker(publicOutsideRoutes);
check(!publicOutsideRoutesRun.ok, 'a public route outside src/routes is rejected', publicOutsideRoutesRun.out);
check(publicOutsideRoutesRun.out.includes('/api/v1/whoami'), 'outside-routes rejection names the path', publicOutsideRoutesRun.out);
rmSync(publicOutsideRoutes, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\narchitecture fixture: ${failures} failure(s).`);
  process.exit(1);
}
console.log('architecture fixture: OK (clean passes, all prohibited edges rejected)');
