import type {
  DelegationTypePresetManifest,
  ExtensionCatalog,
  ExtensionPresetManifest,
  ExtensionToolExecutionInput,
  ExtensionToolExecutionResult,
  ModelProviderManifest,
  ProcedurePrimitiveManifest,
  ToolExtensionManifest,
  ToolProviderManifest,
} from '../../contracts/src/extensions.js';
import { HARNESS_EXTENSION_API_VERSION } from '../../contracts/src/extensions.js';
import type { ProviderAdapter } from '../../providers/src/types.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type ToolExtensionHandler = (input: ExtensionToolExecutionInput, provider: unknown) => ExtensionToolExecutionResult;
export type ToolProviderFactory = (configuration: Record<string, unknown>) => unknown | Promise<unknown>;
export type ModelProviderFactory = (configuration: { endpoint?: string; model?: string; apiKey?: string }) => ProviderAdapter;

type ToolRegistration = { manifest: ToolExtensionManifest; handler?: ToolExtensionHandler };
type ToolProviderRegistration = { manifest: ToolProviderManifest; factory: ToolProviderFactory };
export type ModelProviderRegistration = { manifest: ModelProviderManifest; factory: ModelProviderFactory };

const ID = /^[a-z0-9][a-z0-9._-]{2,127}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i;

function validateBase(manifest: { id: string; version: string; apiVersion: number; title: string }): void {
  if (!ID.test(manifest.id)) throw new Error(`Extension id is invalid: ${manifest.id}`);
  if (!VERSION.test(manifest.version)) throw new Error(`Extension ${manifest.id} needs a semantic version.`);
  if (manifest.apiVersion !== HARNESS_EXTENSION_API_VERSION) throw new Error(`Extension ${manifest.id} targets unsupported API version ${manifest.apiVersion}.`);
  if (!manifest.title.trim()) throw new Error(`Extension ${manifest.id} needs a title.`);
}

function addUnique<T extends { id: string }>(map: Map<string, T>, manifest: T): void {
  validateBase(manifest as T & { version: string; apiVersion: number; title: string });
  if (map.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
  map.set(manifest.id, manifest);
}

export class HarnessExtensionRegistry {
  private readonly procedures = new Map<string, ProcedurePrimitiveManifest>();
  private readonly tools = new Map<string, ToolRegistration>();
  private readonly toolProviders = new Map<string, ToolProviderRegistration>();
  private readonly modelProviders = new Map<string, ModelProviderRegistration>();
  private readonly delegationTypes = new Map<string, DelegationTypePresetManifest>();
  private readonly presets = new Map<string, ExtensionPresetManifest>();

  registerProcedurePrimitive(manifest: ProcedurePrimitiveManifest): void { addUnique(this.procedures, manifest); }
  registerDelegationTypePreset(manifest: DelegationTypePresetManifest): void { addUnique(this.delegationTypes, manifest); }
  registerPreset(manifest: ExtensionPresetManifest): void { addUnique(this.presets, manifest); }

  registerTool(manifest: ToolExtensionManifest, handler?: ToolExtensionHandler): void {
    validateBase(manifest);
    if (this.tools.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    if (manifest.sideEffect !== 'terminal' && !handler && !manifest.id.startsWith('core.tool.')) throw new Error(`Tool ${manifest.id} needs a handler.`);
    this.tools.set(manifest.id, { manifest, ...(handler ? { handler } : {}) });
  }

  registerToolProvider(manifest: ToolProviderManifest, factory: ToolProviderFactory): void {
    validateBase(manifest);
    if (this.toolProviders.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    this.toolProviders.set(manifest.id, { manifest, factory });
  }

  registerModelProvider(manifest: ModelProviderManifest, factory: ModelProviderFactory): void {
    validateBase(manifest);
    if (this.modelProviders.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    this.modelProviders.set(manifest.id, { manifest, factory });
  }

  procedure(id: string): ProcedurePrimitiveManifest | undefined { return this.procedures.get(id); }
  tool(id: string): ToolRegistration | undefined { return this.tools.get(id); }
  toolByName(name: string): ToolRegistration | undefined { return [...this.tools.values()].find((entry) => entry.manifest.name === name); }
  toolProvider(id: string): ToolProviderRegistration | undefined { return this.toolProviders.get(id); }
  modelProvider(id: string): ModelProviderRegistration | undefined { return this.modelProviders.get(id); }
  delegationType(id: string): DelegationTypePresetManifest | undefined { return this.delegationTypes.get(id); }

  catalog(): ExtensionCatalog {
    const byId = <T extends { id: string }>(values: Iterable<T>) => [...values].sort((a, b) => a.id.localeCompare(b.id));
    return {
      apiVersion: HARNESS_EXTENSION_API_VERSION,
      procedurePrimitives: byId(this.procedures.values()),
      tools: byId([...this.tools.values()].map((entry) => entry.manifest)),
      toolProviders: byId([...this.toolProviders.values()].map((entry) => entry.manifest)),
      modelProviders: byId([...this.modelProviders.values()].map((entry) => entry.manifest)),
      delegationTypePresets: byId(this.delegationTypes.values()),
      presets: byId(this.presets.values()),
    };
  }
}

let activeRegistry: HarnessExtensionRegistry | undefined;
export function setActiveHarnessExtensionRegistry(registry: HarnessExtensionRegistry): void { activeRegistry = registry; }
export function activeHarnessExtensionRegistry(): HarnessExtensionRegistry | undefined { return activeRegistry; }

export interface HarnessExtensionModule {
  registerHarnessExtension(registry: HarnessExtensionRegistry): void | Promise<void>;
}

export async function loadHarnessExtensionModules(registry: HarnessExtensionRegistry, specifiers: string[]): Promise<void> {
  for (const specifier of specifiers.map((value) => value.trim()).filter(Boolean)) {
    const moduleSpecifier = specifier.startsWith('.') || specifier.startsWith('/') ? pathToFileURL(resolve(process.cwd(), specifier)).href : specifier;
    const loaded = await import(moduleSpecifier) as Partial<HarnessExtensionModule>;
    if (typeof loaded.registerHarnessExtension !== 'function') throw new Error(`Extension module ${specifier} does not export registerHarnessExtension(registry).`);
    await loaded.registerHarnessExtension(registry);
  }
}
