/**
 * §18 Workstream O: bridge the app-owned HarnessExtensionRegistry to the
 * IMMUTABLE ToolCatalogView domain code consumes. Domain never imports the
 * extension runtime; the application owns the registry and hands down this
 * plain view (undefined = core-only, matching a registry-less construction).
 */
import type { ToolCatalogView } from '../../../domain/src/tools.js';
import type { HarnessExtensionRegistry } from '../../../extensions/src/index.js';

export function toolCatalogView(extensions: HarnessExtensionRegistry | undefined): ToolCatalogView | undefined {
  if (!extensions) return undefined;
  return {
    tool: (id) => {
      const entry = extensions.tool(id);
      return entry ? { name: entry.manifest.name } : undefined;
    },
    toolByName: (name) => {
      const entry = extensions.toolByName(name);
      // §73: the catalog mirrors every core tool as a core.tool.* registration
      // (extension-catalog UI metadata), but core classification is canonical
      // (domain read/write sets + the InvocationRegistry terminal sets). A
      // stale mirror sideEffect misclassified send_direct_note as 'write' and
      // crashed the live note_passing phase — the view must never override
      // core classification.
      if (!entry || entry.manifest.id.startsWith('core.tool.')) return undefined;
      return {
        sideEffect: entry.manifest.sideEffect,
        inputSchema: entry.manifest.inputSchema as Record<string, unknown>,
        ...(entry.manifest.requiredRights?.length ? { requiredRights: entry.manifest.requiredRights } : {}),
      };
    },
  };
}
