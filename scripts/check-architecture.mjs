#!/usr/bin/env node
/**
 * Architecture boundary checker.
 *
 * Enforces the package dependency rules from docs/architecture.md and the
 * overnight-implementation plan (§6.3). The rules are the MINIMUM the repo
 * currently satisfies — the goal is to keep the boundaries from regressing,
 * not to describe a target the code has not reached yet.
 *
 * Phase G (§44-47): `packages/engine` no longer exists. SimulationEngine is
 * an application-runtime composition object living in
 * packages/application/src/simulation-engine.ts — the application <-> engine
 * cycle was resolved by merging the engine INTO the application package.
 *
 * Rules:
 *   packages/contracts  must not import application, persistence, apps
 *   packages/domain     must not import application, persistence, apps
 *   packages/ports      must not import application, persistence, apps
 *   packages/persistence must not import application, apps
 *   packages/providers  must not import application, persistence, apps
 *   apps/web            must not import persistence, providers, application
 *   packages/application must not reach raw SQL (persistence does storage)
 *   packages/engine     must never be reintroduced
 *   no package/app      must import from apps/* (the apps are the top of the
 *                       dependency stack)
 *
 * Every exception is listed in ALLOWED_EDGES with a reason and the planned
 * removal. Do not add edges there without a comment explaining why the
 * boundary cannot hold yet.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Phase G (§44-47): the checker may be pointed at a fixture tree (the
// architecture fixture test) — default is the real repository root.
const ROOT = process.env.MUN_CHECK_ARCH_ROOT
  ? resolve(process.env.MUN_CHECK_ARCH_ROOT)
  : join(dirname(fileURLToPath(import.meta.url)), '..');

const PACKAGES = new Set([
  'application', 'contracts', 'domain', 'export', 'persistence',
  'ports', 'prompts', 'providers', 'scenario', 'test-support', 'traces',
]);

// FORBIDDEN[owner][target] = reason. Both keys are package/app names.
// Phase G (§44-46): there is NO `packages/engine` anymore — SimulationEngine
// is an application-runtime composition object and lives inside
// packages/application (packages/application/src/simulation-engine.ts), so
// the application <-> engine cycle is gone by construction.
const FORBIDDEN = {
  'packages/contracts': {
    'packages/application': 'leaf contracts must not depend on orchestration',
    'packages/persistence': 'leaf contracts must not depend on storage',
    'apps': 'contracts must not depend on applications',
  },
  'packages/domain': {
    'packages/application': 'domain must not depend on orchestration',
    'packages/persistence': 'domain must not depend on storage',
    'packages/extensions': 'domain must not depend on the extension runtime (§18)',
    'apps': 'domain must not depend on applications',
  },
  'packages/ports': {
    'packages/application': 'ports must not depend on orchestration',
    'packages/persistence': 'ports must not depend on storage',
    'apps': 'ports must not depend on applications',
  },
  'packages/persistence': {
    'packages/application': 'persistence must not depend on orchestration',
    'apps': 'persistence must not depend on applications',
  },
  'packages/providers': {
    'packages/application': 'providers must not depend on orchestration',
    'packages/persistence': 'providers must not depend on storage',
    'apps': 'providers must not depend on applications',
  },
  'apps/web': {
    'packages/persistence': 'web must not reach into storage',
    'packages/providers': 'web must not reach into providers',
    'packages/application': 'web must not reach into application implementation',
  },
  // apps/api and apps/cli are the application's consumers: they import the
  // facade (HarnessApplication) by design — the old engine-specific guards
  // died with the engine package (Phase G).
};

// Explicit temporary exceptions. Every entry needs: why the edge exists
// today, and the planned removal.
const ALLOWED_EDGES = new Set([
  // The CLI serve command reuses the API's buildServer factory. Planned
  // removal: move buildServer into a shared bootstrap package (or apps/api
  // entry re-export) that the CLI may import.
  'apps/cli -> apps/api',
  // API routes use sha256Canonical and the RuntimeEvent domain type.
  // Planned removal: RuntimeEvent wire views move to contracts (Phase 5);
  // sha256Canonical can move to contracts or stay as a domain util.
  'apps/api -> packages/domain',
]);

function collectTsFiles(dir, out) {
  if (!existsSync(dir)) return out; // fixture trees may omit a root
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === 'dist-tokenless') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectTsFiles(full, out);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function ownerOf(file) {
  const rel = relative(ROOT, file).split(sep).join('/');
  const parts = rel.split('/');
  if (parts[0] === 'apps') return `apps/${parts[1]}`;
  if (parts[0] === 'packages') return `packages/${parts[1]}`;
  return null;
}

function targetOf(spec) {
  const parts = spec.split('/');
  if (parts[0] === 'packages' && parts[1] && PACKAGES.has(parts[1])) {
    return `packages/${parts[1]}`;
  }
  if (parts[0] === 'apps' && parts[1]) return `apps/${parts[1]}`;
  return null;
}

function resolveSpecifier(file, spec) {
  if (!spec.startsWith('.')) return spec;
  return relative(ROOT, normalize(join(dirname(file), spec))).split(sep).join('/');
}

// Keep normal relative imports inside the same classification path as package
// imports. This synthetic forbidden edge must resolve to packages/application.
const relativeSelfTest = targetOf(resolveSpecifier(
  join(ROOT, 'packages', 'domain', 'src', 'self-test.ts'),
  '../../application/src/index.js',
));
if (relativeSelfTest !== 'packages/application') {
  throw new Error(`check-architecture self-test failed: got ${relativeSelfTest ?? 'no target'} for a forbidden relative edge`);
}

function extractSpecifiers(file) {
  const source = readFileSync(file, 'utf8');
  const out = [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      out.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

let violations = 0;
const files = collectTsFiles(join(ROOT, 'apps'), []).concat(collectTsFiles(join(ROOT, 'packages'), []));
for (const file of files.sort()) {
  const owner = ownerOf(file);
  if (!owner) continue;
  for (const spec of extractSpecifiers(file)) {
    const target = targetOf(resolveSpecifier(file, spec));
    if (!target) continue;
    const forbiddenFor = FORBIDDEN[owner];
    if (!forbiddenFor) continue;
    // exact package target, or any apps/* target
    const blocked = forbiddenFor[target] ?? (target.startsWith('apps/') ? forbiddenFor['apps'] : undefined);
    if (!blocked) continue;
    const edge = `${owner} -> ${target}`;
    if (ALLOWED_EDGES.has(edge)) continue;
    console.error(`${file}: forbidden edge ${edge} (${blocked})`);
    violations += 1;
  }
}

// Phase G (§47): application must not reach raw SQL — persistence is the
// only layer that touches the database.
for (const file of collectTsFiles(join(ROOT, 'packages/application'), [])) {
  const source = readFileSync(file, 'utf8');
  if (/\.prepare\(|\.exec\(/.test(source)) {
    console.error(`${file}: forbidden raw SQL in application (persistence owns storage)`);
    violations += 1;
  }
}

// Phase G (§46): the engine package must never be reintroduced — the chosen
// resolution was merging SimulationEngine into packages/application.
if (existsSync(join(ROOT, 'packages/engine'))) {
  console.error('packages/engine must not exist (Phase G: SimulationEngine lives in packages/application/src/simulation-engine.ts)');
  violations += 1;
}

// §27.1: Public View stays removed as an HTTP surface. `securityClass:
// 'public'` (the anonymous escape hatch in server.ts enforcement) is
// permit-listed to GET /health ONLY — no future route may be added as
// public, and no existing public route may switch to a mutating method, or
// the deleted spectator/public_record mode is effectively reintroduced.
const PUBLIC_ROUTE_ALLOW = new Set(['/health']);
// Scan the whole API source tree, not just src/routes: a public route
// declared directly in server.ts (or any other API source file) must be
// caught here, not assumed absent by directory layout.
const API_SRC_DIR = join(ROOT, 'apps/api/src');
for (const file of collectTsFiles(API_SRC_DIR, [])) {
  const lines = readFileSync(file, 'utf8').split('\n');
  for (const line of lines) {
    if (!/securityClass:\s*'public'/.test(line)) continue;
    const m = /server\.(get|post|put|delete|patch)\s*\(\s*'([^']+)'/.exec(line);
    if (!m) {
      console.error(`${file}: securityClass:'public' declared without a readable method/path on the same line (§27.1)`);
      violations += 1;
      continue;
    }
    if (m[1] !== 'get' || !PUBLIC_ROUTE_ALLOW.has(m[2])) {
      console.error(`${file}: securityClass:'public' route ${m[1].toUpperCase()} ${m[2]} is not allowlisted — only GET /health may be public (§27.1: no spectator/public-record mode)`);
      violations += 1;
    }
  }
}

// ── v2 Task 11: corrective invariants ─────────────────────────────────────
// §13.1: no live reads of MUTABLE mirror columns off committee_documents
// (`d.status`, `d.edit_mode`, `d.current_revision`, ...) and no reads of
// committee_document_roles outside audit/mirror-sync files.
// §13.2: no identity derived from MAX(...)+1 / COUNT(*)+1 / `.length + 1`
// outside the explicit allowlist (bootstrap seeds, per-step in-memory
// ordinals, attempt-scoped batch ordinals — each sanctioned in code).
// §13.3: timeline_command_states inserts must carry branch identity.
// §13.4: new inserts into branch-sensitive tables must not write literal
// NULL ownership links unless marked legacy/bootstrap.
const REL = (file) => relative(ROOT, file).replaceAll('\\', '/');
const MIRROR_AUTHORITY_ALLOW = new Set([
  'packages/application/src/document-service.ts', // repo-mediated reads only
  'packages/persistence/src/repositories.ts',     // audit listAll mapper + auditRoleDelegateIds
  'packages/persistence/src/step-repository.ts',  // mirror WRITES + immutable identity reads
  'packages/persistence/src/export-registry.ts',  // audit allowlist
  'packages/persistence/src/database.ts',         // migrations
]);
const IDENTITY_PATTERN_ALLOW = new Set([
  'packages/application/src/resolution-planner.ts',   // per-step in-memory activity ordinals (deterministic by construction)
  'packages/application/src/document-service.ts',     // attempt-scoped batch ordinals (v2 §10.5)
  'packages/application/src/sessions/unmoderated-caucus.ts', // capacity COMPARISON, not an identity
  'packages/application/src/sessions/moderated-caucus.ts',   // within-step event ordinal (deterministic per step)
  'packages/persistence/src/step-repository.ts',      // MAX only as INSERT OR IGNORE bootstrap seed
  'packages/persistence/src/memory-repository.ts',    // MAX only as bootstrap seed
  'packages/persistence/src/identity-repository.ts',  // atomic UPDATE..RETURNING allocator
]);
for (const file of collectTsFiles(join(ROOT, 'packages'), [])) {
  const rel = REL(file);
  const source = readFileSync(file, 'utf8');
  // Prose in comments must not trip the pattern checks: strip block
  // comments and full-line comments before matching.
  const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  // §13.1 mirror authority: mutable columns read off the mirror alias `d`
  // in a statement that reads from committee_documents.
  if (!MIRROR_AUTHORITY_ALLOW.has(rel)) {
    const mirrorRead = /(?:SELECT|JOIN|WHERE)[\s\S]{0,400}?\bd\.(status|edit_mode|current_revision|assigned_symbol|submitted_revision|submitted_step_id|approved_step_id|reviewed_step_id)\b[\s\S]{0,200}?FROM committee_documents d\b/.test(codeOnly);
    if (mirrorRead) {
      console.error(`${rel}: forbidden live read of a mutable mirror column off committee_documents (v2 §13.1 — read the branch head)`);
      violations += 1;
    }
    if (/FROM committee_document_roles/.test(codeOnly)) {
      console.error(`${rel}: forbidden live read of committee_document_roles (v2 §13.1 — read committee_document_branch_roles; global history is auditRoleDelegateIds)`);
      violations += 1;
    }
  }
  // §13.2 identity patterns.
  if (!IDENTITY_PATTERN_ALLOW.has(rel)) {
    // The MAX+1 pattern is permitted ONLY as the §1.6 bootstrap seed
    // (INSERT OR IGNORE ... SELECT MAX(revision)+1 when no sequence row
    // exists). Everything else is prohibited.
    const maxPlus1 = /COALESCE\(MAX\([^)]*\)\s*,\s*0\)\s*\+\s*1|MAX\([a-z_]+\)\s*\+\s*1/g;
    for (const match of codeOnly.matchAll(maxPlus1)) {
      const before = codeOnly.slice(Math.max(0, match.index - 120), match.index);
      if (/INSERT\s+OR\s+IGNORE/.test(before)) continue;
      console.error(`${rel}: prohibited identity derivation MAX(...)+1 (v2 §13.2 — use an atomic namespace allocator)`);
      violations += 1;
    }
    if (/\.length\s*\+\s*1/.test(codeOnly)) {
      console.error(`${rel}: prohibited identity derivation .length + 1 (v2 §13.2)`);
      violations += 1;
    }
    if (/COUNT\(\*\)\s*\+\s*1/.test(codeOnly)) {
      console.error(`${rel}: prohibited identity derivation COUNT(*)+1 (v2 §13.2)`);
      violations += 1;
    }
  }
  // §13.3 command-state id must embed branch identity.
  const csInsert = source.indexOf('INSERT OR IGNORE INTO timeline_command_states');
  if (csInsert !== -1 && !source.slice(csInsert, csInsert + 400).includes('branchId')) {
    console.error(`${rel}: timeline_command_states insert lacks branch identity in the id (v2 §13.3 — two branches can collide)`);
    violations += 1;
  }
  // §13.4 literal NULL ownership in new branch-sensitive inserts.
  for (const table of ['participation_windows', 'step_attempts']) {
    const re = new RegExp(`INSERT(?: OR IGNORE)? INTO ${table}[^;]{0,400}?NULL`, 'g');
    for (const match of source.matchAll(re)) {
      const lineStart = source.lastIndexOf('\n', match.index) + 1;
      const line = source.slice(lineStart, source.indexOf('\n', match.index));
      if (!/legacy|bootstrap/.test(line)) {
        console.error(`${rel}: INSERT INTO ${table} writes literal NULL ownership without a legacy/bootstrap marker (v2 §13.4)`);
        violations += 1;
      }
    }
  }
}

if (violations > 0) {
  console.error(`\ncheck-architecture: ${violations} boundary violation(s).`);
  process.exit(1);
}
console.log(`check-architecture: OK (${files.length} files, no boundary violations)`);
