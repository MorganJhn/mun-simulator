import { HARNESS_EXTENSION_API_VERSION } from '../../../packages/contracts/src/extensions.js';
import type { HarnessExtensionRegistry } from '../../../packages/extensions/src/registry.js';

type ArchiveProvider = { prefix: string };

export async function registerHarnessExtension(registry: HarnessExtensionRegistry): Promise<void> {
  registry.registerToolProvider({
    id: 'example.tool-provider.archive',
    title: 'Example archive provider',
    description: 'A dependency-free example external tool provider.',
    version: '1.0.0',
    apiVersion: HARNESS_EXTENSION_API_VERSION,
    fields: [{ key: 'prefix', label: 'Result prefix', kind: 'text', defaultValue: 'Archive result' }],
    credentialProfileSupported: false,
  }, (configuration): ArchiveProvider => ({ prefix: String(configuration.prefix ?? 'Archive result') }));

  registry.registerTool({
    id: 'example.tool.archive-search',
    name: 'archive_search',
    title: 'Example archive search',
    description: 'Returns a deterministic example result for a research query.',
    version: '1.0.0',
    apiVersion: HARNESS_EXTENSION_API_VERSION,
    category: 'research',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string', minLength: 1, maxLength: 500 } } },
    sideEffect: 'external',
    resultVisibility: 'delegate_private',
    invocationReasons: ['preparation_research'],
    requiredRights: [],
    defaultEnabled: false,
    providerDependencyId: 'example.tool-provider.archive',
    cost: { unit: 'queries', amount: 1, scenarioLimitConfigurable: true, defaultLimit: 12 },
  }, async (input, provider) => {
    const archive = provider as ArchiveProvider;
    const query = String(input.arguments.query);
    return { ok: true, data: { results: [{ title: `${archive.prefix}: ${query}`, excerpt: 'Replace this example factory with a real external client.' }] } };
  });
}
