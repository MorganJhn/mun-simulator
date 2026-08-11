import type { DelegationRights, ExtensionCatalog, ExtensionFieldManifest, ScenarioCondition } from '../../contracts/src/extensions.js';
import type { MotionType, ToolName } from '../../contracts/src/index.js';

export interface DelegationTypeDefinition {
  id: string;
  name: string;
  description: string;
  presetId?: string;
  rights: DelegationRights;
  toolPolicy: {
    grantedToolIds: string[];
    deniedToolIds: string[];
    budgets: Record<string, number>;
  };
  providerProfileId?: string;
}

export interface ExtensibleDelegateProfile {
  id: string;
  country: string;
  displayName: string;
  fictional: boolean;
  delegationTypeId: string;
  stance: string;
  behaviorProfile: string;
  communicationStyle?: string;
  publicMetadata: Record<string, string>;
}

export interface ProcedureComponentInstance {
  id: string;
  primitiveId: string;
  name: string;
  enabled: boolean;
  configuration: Record<string, unknown>;
  availability: ScenarioCondition;
  precedence: {
    priority: number;
    tieBreak: 'longer_duration' | 'shorter_duration' | 'submission_order' | 'deterministic_draw';
  };
}

export interface ScenarioToolPolicy {
  enabledToolIds: string[];
  budgets: Record<string, number>;
  configurations: Record<string, Record<string, unknown>>;
}

export interface ScenarioExtensibility {
  requiredExtensions: Array<{ id: string; version: string }>;
  delegationTypes: DelegationTypeDefinition[];
  procedureComponents: ProcedureComponentInstance[];
  toolPolicy: ScenarioToolPolicy;
}

export const DEFAULT_MEMBER_RIGHTS: DelegationRights = {
  speak: true,
  propose_motion: true,
  raise_point: true,
  join_informal_session: true,
  author_document: true,
  sponsor_document: true,
  sign_document: true,
  present_document: true,
  procedural_vote: true,
  substantive_vote: true,
  abstain: true,
  veto: false,
  chair: false,
  rapporteur_record: false,
};

export const DEFAULT_DELEGATION_TYPES: DelegationTypeDefinition[] = [{
  id: 'member-state',
  name: 'Member state',
  description: 'Full conventional committee participation rights.',
  presetId: 'core.delegation.member-state',
  rights: { ...DEFAULT_MEMBER_RIGHTS },
  toolPolicy: { grantedToolIds: [], deniedToolIds: [], budgets: {} },
}];

const MOTION_PRIMITIVES: Record<MotionType, string> = {
  moderated_caucus: 'core.motion.moderated-caucus',
  unmoderated_caucus: 'core.motion.unmoderated-caucus',
  consultation_of_whole: 'core.motion.consultation-of-whole',
  present_draft_resolution: 'core.motion.present-draft-resolution',
};

const motionLabel = (motion: string) => motion.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());

export function legacyProcedureComponents(allowedMotions: MotionType[], precedence: Array<{ motionType: MotionType; priority: number; tieBreak: ProcedureComponentInstance['precedence']['tieBreak'] }>, configuration: {
  moderatedCaucus: Record<string, unknown>;
  unmoderatedCaucus: Record<string, unknown>;
  consultationOfWhole: Record<string, unknown>;
}, presentation: Record<string, unknown>): ProcedureComponentInstance[] {
  return allowedMotions.map((motionType) => {
    const rule = precedence.find((entry) => entry.motionType === motionType);
    const componentConfiguration = motionType === 'moderated_caucus' ? configuration.moderatedCaucus
      : motionType === 'unmoderated_caucus' ? configuration.unmoderatedCaucus
        : motionType === 'consultation_of_whole' ? configuration.consultationOfWhole
          : presentation;
    return {
      id: motionType.replaceAll('_', '-'),
      primitiveId: MOTION_PRIMITIVES[motionType],
      name: motionLabel(motionType),
      enabled: true,
      configuration: { ...componentConfiguration },
      availability: { kind: 'phase_in', phases: ['motion_window'] },
      precedence: { priority: rule?.priority ?? 0, tieBreak: rule?.tieBreak ?? 'submission_order' },
    };
  });
}

const stringArray = (value: unknown): string[] => Array.isArray(value) ? value.map(String).filter(Boolean) : [];
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const numericRecord = (value: unknown): Record<string, number> => Object.fromEntries(Object.entries(record(value)).filter(([, entry]) => Number.isFinite(Number(entry))).map(([key, entry]) => [key, Number(entry)]));

export function normalizeDelegationTypes(value: unknown): DelegationTypeDefinition[] {
  if (!Array.isArray(value) || value.length === 0) return structuredClone(DEFAULT_DELEGATION_TYPES);
  const output = value.map((entry): DelegationTypeDefinition => {
    const item = record(entry);
    const rightsInput = record(item.rights);
    const toolPolicy = record(item.tool_policy ?? item.toolPolicy);
    const rights = Object.fromEntries(Object.entries(DEFAULT_MEMBER_RIGHTS).map(([key, fallback]) => [key, typeof rightsInput[key] === 'boolean' ? rightsInput[key] : fallback])) as unknown as DelegationRights;
    const id = String(item.id ?? '').trim();
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(id)) throw new Error(`Delegation type id is invalid: ${id || '<missing>'}`);
    return {
      id,
      name: String(item.name ?? id).trim(),
      description: String(item.description ?? '').trim(),
      ...(item.preset_id ?? item.presetId ? { presetId: String(item.preset_id ?? item.presetId) } : {}),
      rights,
      toolPolicy: {
        grantedToolIds: stringArray(toolPolicy.granted_tool_ids ?? toolPolicy.grantedToolIds),
        deniedToolIds: stringArray(toolPolicy.denied_tool_ids ?? toolPolicy.deniedToolIds),
        budgets: numericRecord(toolPolicy.budgets),
      },
      ...(item.provider_profile_id ?? item.providerProfileId ? { providerProfileId: String(item.provider_profile_id ?? item.providerProfileId) } : {}),
    };
  });
  if (new Set(output.map((item) => item.id)).size !== output.length) throw new Error('Delegation type ids must be unique.');
  return output;
}

export function normalizeProcedureComponents(value: unknown, fallback: ProcedureComponentInstance[]): ProcedureComponentInstance[] {
  if (!Array.isArray(value)) return structuredClone(fallback);
  const output = value.map((entry): ProcedureComponentInstance => {
    const item = record(entry);
    const precedence = record(item.precedence);
    const id = String(item.id ?? '').trim();
    const primitiveId = String(item.primitive_id ?? item.primitiveId ?? '').trim();
    const tieBreak = String(precedence.tie_break ?? precedence.tieBreak ?? 'submission_order') as ProcedureComponentInstance['precedence']['tieBreak'];
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(id)) throw new Error(`Procedure component id is invalid: ${id || '<missing>'}`);
    if (!primitiveId) throw new Error(`Procedure component ${id} needs a primitive id.`);
    if (!['longer_duration', 'shorter_duration', 'submission_order', 'deterministic_draw'].includes(tieBreak)) throw new Error(`Procedure component ${id} has an invalid tie break.`);
    return {
      id,
      primitiveId,
      name: String(item.name ?? id).trim(),
      enabled: item.enabled !== false,
      configuration: record(item.configuration),
      availability: record(item.availability).kind ? item.availability as ScenarioCondition : { kind: 'always' },
      precedence: { priority: Number(precedence.priority ?? 0), tieBreak },
    };
  });
  if (new Set(output.map((item) => item.id)).size !== output.length) throw new Error('Procedure component ids must be unique.');
  return output;
}

export function normalizeScenarioToolPolicy(value: unknown, allowedTools: ToolName[]): ScenarioToolPolicy {
  const input = record(value);
  return {
    enabledToolIds: stringArray(input.enabled_tool_ids ?? input.enabledToolIds).length ? stringArray(input.enabled_tool_ids ?? input.enabledToolIds) : allowedTools.map((tool) => `core.tool.${tool.replaceAll('_', '-')}`),
    budgets: numericRecord(input.budgets),
    configurations: Object.fromEntries(Object.entries(record(input.configurations)).map(([key, configuration]) => [key, record(configuration)])),
  };
}

export function delegationTypesToYaml(types: DelegationTypeDefinition[]): unknown[] {
  return types.map((type) => ({
    id: type.id, name: type.name, description: type.description, ...(type.presetId ? { preset_id: type.presetId } : {}), rights: type.rights,
    tool_policy: { granted_tool_ids: type.toolPolicy.grantedToolIds, denied_tool_ids: type.toolPolicy.deniedToolIds, budgets: type.toolPolicy.budgets },
    ...(type.providerProfileId ? { provider_profile_id: type.providerProfileId } : {}),
  }));
}

export function procedureComponentsToYaml(components: ProcedureComponentInstance[]): unknown[] {
  return components.map((component) => ({ id: component.id, primitive_id: component.primitiveId, name: component.name, enabled: component.enabled, configuration: component.configuration, availability: component.availability, precedence: { priority: component.precedence.priority, tie_break: component.precedence.tieBreak } }));
}

export function toolPolicyToYaml(policy: ScenarioToolPolicy): Record<string, unknown> {
  return { enabled_tool_ids: policy.enabledToolIds, budgets: policy.budgets, configurations: policy.configurations };
}

function validateField(componentId: string, field: ExtensionFieldManifest, value: unknown): void {
  if (field.required && (value === undefined || value === null || value === '')) throw Object.assign(new Error(`Component ${componentId} requires ${field.label}.`), { code: 'component_configuration_invalid' });
  if (value === undefined || value === null) return;
  if ((field.kind === 'integer' || field.kind === 'number') && (!Number.isFinite(Number(value)) || (field.kind === 'integer' && !Number.isInteger(Number(value))) || (field.minimum !== undefined && Number(value) < field.minimum) || (field.maximum !== undefined && Number(value) > field.maximum))) throw Object.assign(new Error(`Component ${componentId} has an invalid ${field.label}.`), { code: 'component_configuration_invalid' });
  if (field.kind === 'boolean' && typeof value !== 'boolean') throw Object.assign(new Error(`Component ${componentId} has an invalid ${field.label}.`), { code: 'component_configuration_invalid' });
  if (field.kind === 'select' && field.options && !field.options.some((option) => option.value === value)) throw Object.assign(new Error(`Component ${componentId} has an unsupported ${field.label}.`), { code: 'component_configuration_invalid' });
}

export function validateScenarioExtensionReferences(input: { requiredExtensions: Array<{id:string;version:string}>; delegationTypes: DelegationTypeDefinition[]; procedureComponents: ProcedureComponentInstance[]; toolPolicy: ScenarioToolPolicy }, catalog: ExtensionCatalog): void {
  const manifests = [...catalog.procedurePrimitives, ...catalog.tools, ...catalog.toolProviders, ...catalog.modelProviders, ...catalog.delegationTypePresets, ...catalog.presets];
  for (const required of input.requiredExtensions) {
    const installed = manifests.find((manifest) => manifest.id === required.id);
    if (!installed) throw Object.assign(new Error(`Required extension is not installed: ${required.id}`), { code: 'extension_missing' });
    if (installed.version !== required.version) throw Object.assign(new Error(`Extension ${required.id} requires version ${required.version}; installed version is ${installed.version}.`), { code: 'extension_version_mismatch' });
  }
  for (const component of input.procedureComponents) {
    const primitive = catalog.procedurePrimitives.find((manifest) => manifest.id === component.primitiveId);
    if (!primitive) throw Object.assign(new Error(`Procedure primitive is not installed: ${component.primitiveId}`), { code: 'extension_missing' });
    for (const field of primitive.fields) validateField(component.id, field, component.configuration[field.key]);
  }
  const toolIds = new Set(catalog.tools.map((tool) => tool.id));
  for (const toolId of input.toolPolicy.enabledToolIds) if (!toolIds.has(toolId)) throw Object.assign(new Error(`Tool extension is not installed: ${toolId}`), { code: 'extension_missing' });
  for (const type of input.delegationTypes) for (const toolId of [...type.toolPolicy.grantedToolIds, ...type.toolPolicy.deniedToolIds]) if (!toolIds.has(toolId)) throw Object.assign(new Error(`Delegation type ${type.id} references an unknown tool: ${toolId}`), { code: 'tool_policy_invalid' });
}
