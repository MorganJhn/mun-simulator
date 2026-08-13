import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import { HarnessExtensionRegistry } from '../../packages/extensions/src/registry.js';
import type { ProcedurePrimitiveManifest, SettingManifest, ToolExtensionManifest, ToolProviderManifest } from '../../packages/contracts/src/extensions.js';

const toolManifest = (id: string, name: string): ToolExtensionManifest => ({
  version: '1.0.0', apiVersion: 1, id, name, title: name, description: name, category: 'research',
  sideEffect: 'read', invocationReasons: ['preparation_research'], inputSchema: Type.Object({}),
  resultVisibility: 'delegate_private', defaultEnabled: true, cost: { unit: 'calls', amount: 1, scenarioLimitConfigurable: true }, requiredRights: [],
});

const primitiveManifest = (id: string, runtimeHandler: string): ProcedurePrimitiveManifest => ({
  version: '1.0.0', apiVersion: 1, id, title: id, description: id, category: 'motion', runtimeHandler, fields: [], defaults: {},
});

const providerManifest = (id: string): ToolProviderManifest => ({
  version: '1.0.0', apiVersion: 1, id, title: id, description: id, fields: [], credentialProfileSupported: false,
});
const settingManifest = (id: string): SettingManifest => ({
  version: '1.0.0', apiVersion: 1, id, title: id, description: id, kind: 'string', section: '', secret: false,
});

describe('§19/§20: extension namespace integrity', () => {
  it('rejects a procedure primitive whose runtimeHandler the runtime does not implement (§19.3)', () => {
    const registry = new HarnessExtensionRegistry();
    expect(() => registry.registerProcedurePrimitive(primitiveManifest('ext.crisis-caucus', 'org.example.crisis-caucus')))
      .toThrow(/does not implement/);
    // Core handlers still register.
    registry.registerProcedurePrimitive(primitiveManifest('core.motion.moderated-caucus', 'moderated_caucus'));
  });

  it('rejects duplicate manifest.name across tools (§20.1)', () => {
    const registry = new HarnessExtensionRegistry();
    registry.registerTool(toolManifest('ext.alpha', 'alpha_tool'), () => ({ ok: true, data: {} }));
    expect(() => registry.registerTool(toolManifest('ext.beta', 'alpha_tool'), () => ({ ok: true, data: {} })))
      .toThrow('Tool name is already registered: alpha_tool');
  });

  it('rejects one id registered in two kinds (§20.2)', () => {
    const registry = new HarnessExtensionRegistry();
    registry.registerTool(toolManifest('ext.shared', 'shared_tool'), () => ({ ok: true, data: {} }));
    expect(() => registry.registerToolProvider(providerManifest('ext.shared'), () => ({})))
      .toThrow('Extension id is already registered in another kind: ext.shared');
  });

  it('does not reserve an id when setting validation fails (§audit 38)', () => {
    const registry = new HarnessExtensionRegistry();
    expect(() => registry.registerSetting(settingManifest('ext.reusable'))).toThrow('needs a section');
    registry.registerTool(toolManifest('ext.reusable', 'reusable_tool'), () => ({ ok: true, data: {} }));
  });
});
