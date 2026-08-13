import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { HarnessExtensionRegistry } from '../../packages/extensions/src/registry.js';
import { Type } from '@sinclair/typebox';
import { classifyTool } from '../../packages/domain/src/tools.js';
import { toolCatalogView } from '../../packages/application/src/execution/tool-catalog-view.js';
import type { ToolExtensionManifest } from '../../packages/contracts/src/extensions.js';

const AUDIT_MANIFEST: ToolExtensionManifest = {
  version: '1.0.0',
  apiVersion: 1 as const,
  id: 'test.ext.audit',
  name: 'audit_log',
  title: 'audit_log',
  description: 'writes an audit entry',
  category: 'research',
  sideEffect: 'external',
  invocationReasons: ['preparation_research'],
  inputSchema: Type.Object({ entry: Type.String() }),
  resultVisibility: 'delegate_private',
  defaultEnabled: true,
  cost: { unit: 'calls', amount: 1, scenarioLimitConfigurable: true },
  requiredRights: [],
};

describe('§18: extension registries are per-application, never process-wide', () => {
  it('two applications see disjoint catalogs and classifications', () => {
    const rootA = mkdtempSync(join(tmpdir(), 'mun-ext-iso-a-'));
    const rootB = mkdtempSync(join(tmpdir(), 'mun-ext-iso-b-'));
    const storeA = new HarnessDatabase(join(rootA, 'db.sqlite'));
    const storeB = new HarnessDatabase(join(rootB, 'db.sqlite'));

    const registryA = new HarnessExtensionRegistry();
    registryA.registerTool(AUDIT_MANIFEST, () => ({ ok: true, data: {} }));

    const appA = new HarnessApplication(storeA, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(rootA, 'exports'), undefined, { extensions: registryA });
    const appB = new HarnessApplication(storeB, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(rootB, 'exports'));

    // Catalog responses stay isolated.
    expect(appA.extensionCatalog().tools.map((tool) => tool.name)).toContain('audit_log');
    expect(appB.extensionCatalog().tools.map((tool) => tool.name)).not.toContain('audit_log');

    // Classification follows the OWNING app's registry.
    expect(classifyTool('audit_log', toolCatalogView(registryA))).toBe('external');
    expect(classifyTool('audit_log', toolCatalogView(appB.extensions))).toBe('terminal');

    storeA.close();
    storeB.close();
  });
});
