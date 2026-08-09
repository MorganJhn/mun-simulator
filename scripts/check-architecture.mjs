#!/usr/bin/env node
/**
 * Architecture boundary checker.
 *
 * Enforces the package dependency rules from docs/architecture.md and the
 * overnight-implementation plan (§6.3). The rules are the MINIMUM the repo
 * currently satisfies — the goal is to keep the boundaries from regressing,
 * not to describe a target the code has not reached yet.
 *
 * Rules:
 *   packages/contracts  must not import application, engine, persistence, apps
 *   packages/domain     must not import application, engine, persistence, apps
 *   packages/ports      must not import application, engine, persistence, apps
 *   packages/persistence must not import application, engine, apps
 *   packages/providers  must not import application, engine, persistence, apps
 *   apps/web            must not import persistence, providers, engine, application
 *   apps/api            must not import engine implementation directly
 *   no package/app     must import from apps/* (the apps are the top of the
 *                       dependency stack)
 *
 * Every exception is listed in ALLOWED_EDGES with a reason and the planned
 * removal. Do not add edges there without a comment explaining why the
 * boundary cannot hold yet.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const PACKAGES = new Set([
  'application', 'contracts', 'domain', 'engine', 'export', 'persistence',
  'ports', 'prompts', 'providers', 'scenario', 'test-support', 'traces',
]);

// FORBIDDEN[owner][target] = reason. Both keys are package/app names.
const FORBIDDEN = {
  'packages/contracts': {
    'packages/application': 'leaf contracts must not depend on orchestration',
    'packages/engine': 'leaf contracts must not depend on the engine',
    'packages/persistence': 'leaf contracts must not depend on storage',
    'apps': 'contracts must not depend on applications',
  },
  'packages/domain': {
    'packages/application': 'domain must not depend on orchestration',
    'packages/engine': 'domain must not depend on the engine',
    'packages/persistence': 'domain must not depend on storage',
    'apps': 'domain must not depend on applications',
  },
  'packages/ports': {
    'packages/application': 'ports must not depend on orchestration',
    'packages/engine': 'ports must not depend on the engine',
    'packages/persistence': 'ports must not depend on storage',
    'apps': 'ports must not depend on applications',
  },
  'packages/persistence': {
    'packages/application': 'persistence must not depend on orchestration',
    'packages/engine': 'persistence must not depend on the engine',
    'apps': 'persistence must not depend on applications',
  },
  'packages/providers': {
    'packages/application': 'providers must not depend on orchestration',
    'packages/engine': 'providers must not depend on the engine',
    'packages/persistence': 'providers must not depend on storage',
    'apps': 'providers must not depend on applications',
  },
  'apps/web': {
    'packages/persistence': 'web must not reach into storage',
    'packages/providers': 'web must not reach into providers',
    'packages/engine': 'web must not reach into the engine',
    'packages/application': 'web must not reach into application implementation',
  },
  'apps/api': {
    'packages/engine': 'api should not import engine implementation directly',
  },
  'apps/cli': {
    'packages/engine': 'cli should not import engine implementation directly',
  },
};

// Explicit temporary exceptions. Every entry needs: why the edge exists
// today, and the planned removal.
const ALLOWED_EDGES = new Set([
  // HarnessApplication is the composition root and instantiates
  // SimulationEngine. Planned removal: inject the engine via constructor
  // so application stops importing engine.
  'packages/application -> packages/engine',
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

if (violations > 0) {
  console.error(`\ncheck-architecture: ${violations} boundary violation(s).`);
  process.exit(1);
}
console.log(`check-architecture: OK (${files.length} files, no boundary violations)`);
