/**
 * Addendum §13: scenario and path isolation.
 *
 * §13.1 strict slug validation (no / \ .. absolute drives or UNC/encoded);
 * §13.2 realpath containment of the scenario directory under the root;
 * §13.3 realpath containment of every corpus file (symlinks cannot escape);
 * §13.4 required tests.
 */
import { describe, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { loadScenario } from '../../packages/scenario/src/index.js';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

/** Copy the real smoke-paros scenario into a temp root under `name`
 * (defaults to the scenario's own id so the id/directory identity check in
 * §BENCH-02 passes; callers may pass a different name to test mismatches). */
function installScenario(root: string, name = 'smoke-paros'): void {
  cpSync(resolve(process.cwd(), 'tests/fixtures/scenarios/smoke-paros'), join(root, name), { recursive: true });
}

describe('scenario and path isolation (§13)', () => {
  it('rejects traversal and encoded scenario IDs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-iso-'));
    installScenario(root);
    for (const bad of ['../outside', '..%2Foutside', '..%5Coutside', 'a/b', 'a\\b', 'C:\\x', '\\\\server\\share', '.', '..']) {
      expect(() => loadScenario(root, bad)).toThrow(/Unsafe scenario ID/);
    }
    // createRun applies the same guard.
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, root, join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    await expect(app.createRun({ scenarioId: '../outside' })).rejects.toThrow(/Unsafe scenario ID/);
    app.pollingPublisher.stop();
    store.close();
  });

  it('rejects a symlinked scenario directory that escapes the root', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-iso-link-'));
    // The target lives OUTSIDE the scenario root (in its parent).
    const outside = join(dirname(root), `outside-${basename(root)}`);
    mkdirSync(outside);
    installScenario(outside, '.');
    symlinkSync(outside, join(root, 'evil'));
    expect(() => loadScenario(root, 'evil')).toThrow(/Unsafe scenario path/);
  });

  it('rejects a corpus file symlink that escapes the scenario directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-iso-corpus-'));
    installScenario(root);
    // Move the real corpus document outside the root; symlink its path to it.
    const target = join(root, 'outside-doc.md');
    const real = join(root, 'smoke-paros/corpus/documents/smoke-source.md');
    writeFileSync(target, readFileSync(real));
    rmSync(real);
    symlinkSync(target, real);
    expect(() => loadScenario(root, 'smoke-paros')).toThrow(/Unsafe scenario file path/);
  });

  it('rejects traversal inside a corpus local_path', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-iso-traverse-'));
    installScenario(root);
    const manifestPath = join(root, 'smoke-paros/corpus/manifest.yaml');
    const manifest = readFileSync(manifestPath, 'utf8').replace('local_path: documents/smoke-source.md', 'local_path: ../../outside.md');
    writeFileSync(manifestPath, manifest);
    expect(() => loadScenario(root, 'smoke-paros')).toThrow(/Unsafe corpus document path/);
  });

  it('loads a valid slug scenario normally, including through createRun', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-iso-ok-'));
    installScenario(root);
    const scenario = loadScenario(root, 'smoke-paros');
    expect(scenario.id).toBe('smoke-paros');
    expect(scenario.sources.length).toBeGreaterThan(0);
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, root, join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'iso' });
    expect(run.config.scenarioId).toBe('smoke-paros');
    expect(run.config.rosterSize).toBe(scenario.delegations.length);
    app.pollingPublisher.stop();
    store.close();
  });
});
