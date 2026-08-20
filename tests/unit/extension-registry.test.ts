import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { HarnessExtensionRegistry } from '../../packages/extensions/src/registry.js';
import type { ModelProviderManifest, ProcedurePrimitiveManifest, ToolExtensionManifest, ToolProviderManifest } from '../../packages/contracts/src/extensions.js';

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

const modelProviderManifest = (id: string): ModelProviderManifest => ({
  version: '1.0.0', apiVersion: 1, id, title: id, description: id,
  defaultEndpoint: 'https://example.com/v1', defaultModel: 'test-model', reasoningEfforts: ['off'],
  capabilities: { streaming: true, toolCalls: true, strictSchema: false, exposedReasoning: false }, fields: [],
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

  it('rejects duplicate ids across legacy adapter and trusted Pi registrations', () => {
    const piProvider = builtinProviders().find((provider) => provider.id === 'openai')!;
    const legacyFirst = new HarnessExtensionRegistry();
    legacyFirst.registerModelProvider(modelProviderManifest('openai'), () => ({}) as never);
    expect(() => legacyFirst.registerPiModelProvider(modelProviderManifest('openai'), piProvider))
      .toThrow('Extension id is already registered in another kind: openai');

    const piFirst = new HarnessExtensionRegistry();
    piFirst.registerPiModelProvider(modelProviderManifest('openai'), piProvider);
    expect(() => piFirst.registerModelProvider(modelProviderManifest('openai'), () => ({}) as never))
      .toThrow('Extension id is already registered in another kind: openai');
  });

  it('returns the trusted Pi provider instance and keeps catalog-only registration explicit', () => {
    const registry = new HarnessExtensionRegistry();
    const piProvider = builtinProviders().find((provider) => provider.id === 'openai')!;
    const manifest = modelProviderManifest('openai');
    registry.registerPiModelProvider(manifest, piProvider);
    registry.registerPiModelProviderCatalog(modelProviderManifest('custom-openai'));

    expect(registry.piModelProvider('openai')).toEqual({ manifest, provider: piProvider });
    expect(registry.piModelProviders()).toEqual([{ manifest, provider: piProvider }]);
    expect(registry.piModelProvider('custom-openai')).toBeUndefined();
    expect(registry.catalog().modelProviders.map((provider) => provider.id)).toEqual(['custom-openai', 'openai']);
    expect(() => registry.registerPiModelProviderCatalog(modelProviderManifest('ext.catalog-only')))
      .toThrow('Only custom-openai may be registered without a concrete Pi provider.');
  });

  it('rejects a Pi provider whose runtime id does not match its manifest id', () => {
    const registry = new HarnessExtensionRegistry();
    const piProvider = builtinProviders().find((provider) => provider.id === 'openai')!;
    expect(() => registry.registerPiModelProvider(modelProviderManifest('ext.openai'), piProvider))
      .toThrow('Pi provider id openai does not match manifest id ext.openai.');
  });
});
