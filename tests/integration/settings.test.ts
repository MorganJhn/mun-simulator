import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { HarnessExtensionRegistry } from '../../packages/extensions/src/registry.js';
import type { SettingManifest } from '../../packages/contracts/src/extensions.js';

const setting = (id: string, kind: SettingManifest['kind'], secret: boolean, envKey?: string): SettingManifest => ({
  version: '1.0.0', apiVersion: 1, id, title: id, description: id, kind, section: 'test', secret, ...(envKey ? { envKey } : {}),
});

describe('§22.4: generic settings framework', () => {
  it('catalog exposure, set, read, env override, clear, and secret redaction over ONE backend', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-settings-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const registry = new HarnessExtensionRegistry();
    registry.registerSetting(setting('test.settings.greeting', 'string', false));
    registry.registerSetting(setting('test.settings.token', 'secret', true, 'MUN_TEST_TOKEN'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { extensions: registry });

    // Catalog exposure: both registered manifests surface.
    let views = app.runtimeSettings().settings;
    expect(views.map((view) => view.id)).toEqual(['test.settings.greeting', 'test.settings.token']);
    expect(views.every((view) => view.configured === false)).toBe(true);

    // Set + read (non-secret value is visible; secret value is never).
    app.setSettingValue('test.settings.greeting', 'hello');
    app.setSettingValue('test.settings.token', 's3cret');
    views = app.runtimeSettings().settings;
    expect(views.find((view) => view.id === 'test.settings.greeting')).toMatchObject({ source: 'settings', configured: true, value: 'hello' });
    const secretView = views.find((view) => view.id === 'test.settings.token')!;
    expect(secretView.source).toBe('settings');
    expect(secretView.configured).toBe(true);
    expect('value' in secretView).toBe(false);

    // Env override (non-empty env wins; the secret still never leaks).
    process.env.MUN_TEST_TOKEN = 'env-token';
    views = app.runtimeSettings().settings;
    expect(views.find((view) => view.id === 'test.settings.token')).toMatchObject({ source: 'environment', configured: true });
    expect('value' in views.find((view) => view.id === 'test.settings.token')!).toBe(false);
    // An EMPTY env var must not shadow a stored value (§22.2).
    process.env.MUN_TEST_TOKEN = '   ';
    views = app.runtimeSettings().settings;
    expect(views.find((view) => view.id === 'test.settings.token')!.source).toBe('settings');
    delete process.env.MUN_TEST_TOKEN;

    // Clear.
    app.clearSettingValue('test.settings.greeting');
    views = app.runtimeSettings().settings;
    expect(views.find((view) => view.id === 'test.settings.greeting')!.configured).toBe(false);

    store.close();
  });
});
