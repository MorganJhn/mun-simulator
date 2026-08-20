import {
  CORE_PROCEDURE_RUNTIME_HANDLERS,
  HARNESS_EXTENSION_API_VERSION,
  type DelegationTypePresetManifest,
  type ExtensionCatalog,
  type ExtensionPresetManifest,
  type ExtensionToolExecutionInput,
  type ExtensionToolExecutionResult,
  type ModelProviderManifest,
  type ProcedurePrimitiveManifest,
  type SettingManifest,
  type ToolExtensionManifest,
  type ToolProviderManifest,
} from '../../contracts/src/extensions.js';
import type { Provider } from '@earendil-works/pi-ai';
import type { ProviderAdapter } from '../../providers/src/types.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type ToolExtensionHandler = (input: ExtensionToolExecutionInput, provider: unknown) => ExtensionToolExecutionResult;
/** Context handed to tool-provider factories at invocation time. The
 * resolveSetting callback supplies server-held operator settings (Settings
 * page, generic settings_store or a specialized backend) by setting id;
 * environment variables remain the first source inside the provider. */
export type ToolProviderFactoryContext = {
  resolveSetting?: (settingId: string) => string | undefined;
};
export type ToolProviderFactory = (configuration: Record<string, unknown>, context?: ToolProviderFactoryContext) => unknown | Promise<unknown>;
export type ModelProviderFactory = (configuration: { endpoint?: string; model?: string; apiKey?: string }) => ProviderAdapter;

type ToolRegistration = { manifest: ToolExtensionManifest; handler?: ToolExtensionHandler };
type ToolProviderRegistration = { manifest: ToolProviderManifest; factory: ToolProviderFactory };
export type ModelProviderRegistration = { manifest: ModelProviderManifest; factory: ModelProviderFactory };
export type PiModelProviderRegistration = { manifest: ModelProviderManifest; provider: Provider };

const ID = /^[a-z0-9][a-z0-9._-]{2,127}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i;

function validateBase(manifest: { id: string; version: string; apiVersion: number; title: string }): void {
  if (!ID.test(manifest.id)) throw new Error(`Extension id is invalid: ${manifest.id}`);
  if (!VERSION.test(manifest.version)) throw new Error(`Extension ${manifest.id} needs a semantic version.`);
  if (manifest.apiVersion !== HARNESS_EXTENSION_API_VERSION) throw new Error(`Extension ${manifest.id} targets unsupported API version ${manifest.apiVersion}.`);
  if (!manifest.title.trim()) throw new Error(`Extension ${manifest.id} needs a title.`);
}

function byId<T extends { id: string }>(values: Iterable<T>): T[] { return [...values].sort((a, b) => a.id.localeCompare(b.id)); }

function addUnique<T extends { id: string }>(map: Map<string, T>, manifest: T, globalIds: Set<string>): void {
  validateBase(manifest as T & { version: string; apiVersion: number; title: string });
  if (map.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
  if (globalIds.has(manifest.id)) throw new Error(`Extension id is already registered in another kind: ${manifest.id}`);
  globalIds.add(manifest.id);
  map.set(manifest.id, manifest);
}

export class HarnessExtensionRegistry {
  /** §20.2: extension manifest IDs are unique GLOBALLY, across kinds —
   * a single id cannot be a tool, a provider, and a setting at once. */
  private readonly globalIds = new Set<string>();
  private readonly procedures = new Map<string, ProcedurePrimitiveManifest>();
  private readonly tools = new Map<string, ToolRegistration>();
  private readonly toolProviders = new Map<string, ToolProviderRegistration>();
  private readonly modelProviders = new Map<string, ModelProviderRegistration>();
  private readonly piModelProviderRegistrations = new Map<string, PiModelProviderRegistration>();
  private readonly piModelProviderCatalogManifests = new Map<string, ModelProviderManifest>();
  private readonly delegationTypes = new Map<string, DelegationTypePresetManifest>();
  private readonly presets = new Map<string, ExtensionPresetManifest>();
  private readonly settingManifests = new Map<string, SettingManifest>();

  registerProcedurePrimitive(manifest: ProcedurePrimitiveManifest): void {
    if (!CORE_PROCEDURE_RUNTIME_HANDLERS.includes(manifest.runtimeHandler as never)) {
      throw new Error(`Procedure primitive ${manifest.id} targets runtimeHandler '${manifest.runtimeHandler}', which the runtime does not implement. §19: extensions cannot yet provide new procedure flows.`);
    }
    addUnique(this.procedures, manifest, this.globalIds);
  }
  registerDelegationTypePreset(manifest: DelegationTypePresetManifest): void { addUnique(this.delegationTypes, manifest, this.globalIds); }
  registerPreset(manifest: ExtensionPresetManifest): void { addUnique(this.presets, manifest, this.globalIds); }

  registerTool(manifest: ToolExtensionManifest, handler?: ToolExtensionHandler): void {
    validateBase(manifest);
    if (this.tools.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    if (this.globalIds.has(manifest.id)) throw new Error(`Extension id is already registered in another kind: ${manifest.id}`);
    // §20.1: provider protocols invoke tools by manifest.name — names must
    // be unique across the tool catalog.
    if ([...this.tools.values()].some((entry) => entry.manifest.name === manifest.name)) throw new Error(`Tool name is already registered: ${manifest.name}`);
    if (manifest.sideEffect !== 'terminal' && !handler && !manifest.id.startsWith('core.tool.')) throw new Error(`Tool ${manifest.id} needs a handler.`);
    this.globalIds.add(manifest.id);
    this.tools.set(manifest.id, { manifest, ...(handler ? { handler } : {}) });
  }

  registerToolProvider(manifest: ToolProviderManifest, factory: ToolProviderFactory): void {
    validateBase(manifest);
    if (this.toolProviders.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    if (this.globalIds.has(manifest.id)) throw new Error(`Extension id is already registered in another kind: ${manifest.id}`);
    this.globalIds.add(manifest.id);
    this.toolProviders.set(manifest.id, { manifest, factory });
  }

  registerModelProvider(manifest: ModelProviderManifest, factory: ModelProviderFactory): void {
    validateBase(manifest);
    if (this.modelProviders.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    if (this.globalIds.has(manifest.id)) throw new Error(`Extension id is already registered in another kind: ${manifest.id}`);
    this.globalIds.add(manifest.id);
    this.modelProviders.set(manifest.id, { manifest, factory });
  }

  registerPiModelProvider(manifest: ModelProviderManifest, provider: Provider): void {
    validateBase(manifest);
    if (provider.id !== manifest.id) throw new Error(`Pi provider id ${provider.id} does not match manifest id ${manifest.id}.`);
    if (this.piModelProviderRegistrations.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    if (this.globalIds.has(manifest.id)) throw new Error(`Extension id is already registered in another kind: ${manifest.id}`);
    this.globalIds.add(manifest.id);
    this.piModelProviderRegistrations.set(manifest.id, { manifest, provider });
  }

  registerPiModelProviderCatalog(manifest: ModelProviderManifest): void {
    if (manifest.id !== 'custom-openai') throw new Error('Only custom-openai may be registered without a concrete Pi provider.');
    validateBase(manifest);
    if (this.piModelProviderCatalogManifests.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    if (this.globalIds.has(manifest.id)) throw new Error(`Extension id is already registered in another kind: ${manifest.id}`);
    this.globalIds.add(manifest.id);
    this.piModelProviderCatalogManifests.set(manifest.id, manifest);
  }

  /** §settings: declarative operator-facing configuration. Storage, routes,
   * and the Settings-page renderer are all generic — the manifest is the
   * only per-setting code. */
  registerSetting(manifest: SettingManifest): void {
    validateBase(manifest);
    if (this.settingManifests.has(manifest.id)) throw new Error(`Extension id is already registered: ${manifest.id}`);
    if (this.globalIds.has(manifest.id)) throw new Error(`Extension id is already registered in another kind: ${manifest.id}`);
    this.globalIds.add(manifest.id);
    if (!manifest.section.trim()) throw new Error(`Setting ${manifest.id} needs a section.`);
    if (manifest.kind === 'select' && (!manifest.options?.length)) throw new Error(`Setting ${manifest.id} of kind select needs options.`);
    if (manifest.kind !== 'select' && manifest.options?.length) throw new Error(`Setting ${manifest.id} of kind ${manifest.kind} cannot have options.`);
    this.settingManifests.set(manifest.id, manifest);
  }

  setting(id: string): SettingManifest | undefined { return this.settingManifests.get(id); }
  settings(): SettingManifest[] { return byId(this.settingManifests.values()); }

  procedure(id: string): ProcedurePrimitiveManifest | undefined { return this.procedures.get(id); }
  tool(id: string): ToolRegistration | undefined { return this.tools.get(id); }
  toolByName(name: string): ToolRegistration | undefined { return [...this.tools.values()].find((entry) => entry.manifest.name === name); }
  toolProvider(id: string): ToolProviderRegistration | undefined { return this.toolProviders.get(id); }
  modelProvider(id: string): ModelProviderRegistration | undefined { return this.modelProviders.get(id); }
  piModelProvider(id: string): PiModelProviderRegistration | undefined { return this.piModelProviderRegistrations.get(id); }
  piModelProviders(): PiModelProviderRegistration[] { return [...this.piModelProviderRegistrations.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id)); }
  delegationType(id: string): DelegationTypePresetManifest | undefined { return this.delegationTypes.get(id); }

  catalog(): ExtensionCatalog {
    return {
      apiVersion: HARNESS_EXTENSION_API_VERSION,
      procedurePrimitives: byId(this.procedures.values()),
      tools: byId([...this.tools.values()].map((entry) => entry.manifest)),
      toolProviders: byId([...this.toolProviders.values()].map((entry) => entry.manifest)),
      modelProviders: byId([
        ...[...this.modelProviders.values()].map((entry) => entry.manifest),
        ...[...this.piModelProviderRegistrations.values()].map((entry) => entry.manifest),
        ...this.piModelProviderCatalogManifests.values(),
      ]),
      delegationTypePresets: byId(this.delegationTypes.values()),
      settings: byId(this.settingManifests.values()),
      presets: byId(this.presets.values()),
    };
  }
}

// §18 Workstream O: no process-wide active registry — registries are
// APP-OWNED and injected (see HarnessApplication.extensionCatalog and the
// engine/executor constructor parameters).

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
