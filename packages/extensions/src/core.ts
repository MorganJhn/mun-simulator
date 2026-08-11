import { TOOL_NAMES, ToolSchemas } from '../../contracts/src/tools.js';
import { HARNESS_EXTENSION_API_VERSION, type DelegationRights, type ProcedurePrimitiveManifest } from '../../contracts/src/extensions.js';
import { INVOCATIONS } from '../../domain/src/invocation-registry.js';
import { OpenCodeGoAdapter } from '../../providers/src/opencode-go.js';
import { HarnessExtensionRegistry } from './registry.js';

const version = '1.0.0';
const apiVersion = HARNESS_EXTENSION_API_VERSION;
const allRights = (overrides: Partial<DelegationRights> = {}): DelegationRights => ({
  speak: true, propose_motion: true, raise_point: true, join_informal_session: true,
  author_document: true, sponsor_document: true, sign_document: true, present_document: true,
  procedural_vote: true, substantive_vote: true, abstain: true, veto: false,
  chair: false, rapporteur_record: false, ...overrides,
});

const motion = (input: Pick<ProcedurePrimitiveManifest, 'id' | 'title' | 'description' | 'runtimeHandler' | 'fields' | 'defaults'>): ProcedurePrimitiveManifest => ({
  ...input, version, apiVersion, category: 'motion', documentation: 'docs/customization/scenarios.md',
});

export function registerCoreExtensions(registry: HarnessExtensionRegistry): HarnessExtensionRegistry {
  registry.registerDelegationTypePreset({ id: 'core.delegation.member-state', title: 'Member state', description: 'Full conventional committee participation rights.', version, apiVersion, rights: allRights(), deniedToolIds: [] });
  registry.registerDelegationTypePreset({ id: 'core.delegation.observer', title: 'Observer', description: 'May participate in debate but cannot vote, sponsor, or veto.', version, apiVersion, rights: allRights({ procedural_vote: false, substantive_vote: false, sponsor_document: false, veto: false }), deniedToolIds: ['cast_vote'] });
  registry.registerDelegationTypePreset({ id: 'core.delegation.rapporteur', title: 'Rapporteur', description: 'Committee officer focused on the official record.', version, apiVersion, rights: allRights({ propose_motion: false, procedural_vote: false, substantive_vote: false, sponsor_document: false, sign_document: false, present_document: false, rapporteur_record: true }), deniedToolIds: ['raise_motion', 'cast_vote', 'set_draft_resolution_role'] });

  registry.registerProcedurePrimitive(motion({ id: 'core.motion.moderated-caucus', title: 'Moderated caucus', description: 'Sequential recognized speeches on a constrained topic.', runtimeHandler: 'moderated_caucus', fields: [
    { key: 'topicRequired', label: 'Topic required', kind: 'boolean', defaultValue: true },
    { key: 'minTotalSeconds', label: 'Minimum total time', kind: 'integer', minimum: 60, maximum: 1200, defaultValue: 60 },
    { key: 'maxTotalSeconds', label: 'Maximum total time', kind: 'integer', minimum: 60, maximum: 3600, defaultValue: 1200 },
    { key: 'minSpeakerSeconds', label: 'Minimum speaking time', kind: 'integer', minimum: 10, maximum: 300, defaultValue: 15 },
    { key: 'maxSpeakerSeconds', label: 'Maximum speaking time', kind: 'integer', minimum: 10, maximum: 600, defaultValue: 180 },
    { key: 'speakerConcurrency', label: 'Concurrent speakers', kind: 'integer', minimum: 1, maximum: 8, defaultValue: 1, advanced: true },
    { key: 'allowRepeatSpeakers', label: 'Allow repeat speakers', kind: 'boolean', defaultValue: true, advanced: true },
  ], defaults: { topicRequired: true, minTotalSeconds: 60, maxTotalSeconds: 1200, minSpeakerSeconds: 15, maxSpeakerSeconds: 180, speakerConcurrency: 1, allowRepeatSpeakers: true } }));
  registry.registerProcedurePrimitive(motion({ id: 'core.motion.unmoderated-caucus', title: 'Unmoderated caucus', description: 'Informal concurrent negotiation and document work.', runtimeHandler: 'unmoderated_caucus', fields: [
    { key: 'purposeRequired', label: 'Purpose required', kind: 'boolean', defaultValue: true },
    { key: 'minTotalSeconds', label: 'Minimum total time', kind: 'integer', minimum: 60, maximum: 1800, defaultValue: 60 },
    { key: 'maxTotalSeconds', label: 'Maximum total time', kind: 'integer', minimum: 60, maximum: 7200, defaultValue: 1500 },
    { key: 'maxRooms', label: 'Maximum working rooms', kind: 'integer', minimum: 1, maximum: 32, defaultValue: 8, advanced: true },
  ], defaults: { purposeRequired: true, minTotalSeconds: 60, maxTotalSeconds: 1500, maxRooms: 8 } }));
  registry.registerProcedurePrimitive(motion({ id: 'core.motion.consultation-of-whole', title: 'Consultation of the whole', description: 'Open-floor consultation with timed turns.', runtimeHandler: 'consultation_of_whole', fields: [
    { key: 'topicRequired', label: 'Topic required', kind: 'boolean', defaultValue: true },
    { key: 'minTotalSeconds', label: 'Minimum total time', kind: 'integer', minimum: 60, maximum: 1800, defaultValue: 60 },
    { key: 'maxTotalSeconds', label: 'Maximum total time', kind: 'integer', minimum: 60, maximum: 7200, defaultValue: 1800 },
    { key: 'minTurnSeconds', label: 'Minimum turn time', kind: 'integer', minimum: 10, maximum: 300, defaultValue: 15 },
    { key: 'maxTurnSeconds', label: 'Maximum turn time', kind: 'integer', minimum: 10, maximum: 600, defaultValue: 180 },
  ], defaults: { topicRequired: true, minTotalSeconds: 60, maxTotalSeconds: 1800, minTurnSeconds: 15, maxTurnSeconds: 180 } }));
  registry.registerProcedurePrimitive(motion({ id: 'core.motion.present-draft-resolution', title: 'Present draft resolution', description: 'Present an approved and frozen draft resolution.', runtimeHandler: 'present_draft_resolution', fields: [
    { key: 'presentationSeconds', label: 'Presentation time', kind: 'integer', minimum: 60, maximum: 600, defaultValue: 180 },
    { key: 'questionSeconds', label: 'Question time', kind: 'integer', minimum: 15, maximum: 120, defaultValue: 30 },
    { key: 'maxQuestions', label: 'Maximum questions', kind: 'integer', minimum: 1, maximum: 10, defaultValue: 3 },
  ], defaults: { presentationSeconds: 180, questionSeconds: 30, maxQuestions: 3 } }));

  const reasonsByTool = new Map<string, Array<keyof typeof INVOCATIONS>>();
  for (const [reason, invocation] of Object.entries(INVOCATIONS) as Array<[keyof typeof INVOCATIONS, (typeof INVOCATIONS)[keyof typeof INVOCATIONS]]>) {
    for (const tool of invocation.tools) reasonsByTool.set(tool, [...(reasonsByTool.get(tool) ?? []), reason]);
  }
  for (const tool of TOOL_NAMES) registry.registerTool({
    id: `core.tool.${tool.replaceAll('_', '-')}`,
    name: tool,
    title: tool.replaceAll('_', ' '),
    description: `Built-in harness tool: ${tool}.`,
    version, apiVersion, category: 'core',
    inputSchema: ToolSchemas[tool] as unknown as Record<string, unknown>,
    sideEffect: tool.startsWith('read_') || tool === 'search_sources' || tool === 'inspect_current_state' ? 'read' : ['end_preparation', 'end_turn', 'raise_motion', 'cast_vote', 'request_floor', 'give_speech', 'raise_point', 'answer_point', 'submit_room_turn', 'request_cotw_floor', 'give_cotw_speech', 'present_draft_resolution', 'ask_draft_resolution_question', 'answer_draft_resolution_question'].includes(tool) ? 'terminal' : 'write',
    resultVisibility: 'delegate_private', invocationReasons: reasonsByTool.get(tool) ?? [], defaultEnabled: true,
    cost: { unit: 'calls', amount: 1, scenarioLimitConfigurable: true },
  });

  registry.registerModelProvider({
    id: 'opencode-go-v1', title: 'OpenCode Go', description: 'OpenAI-compatible provider currently bundled with the harness.', version, apiVersion,
    defaultEndpoint: 'https://opencode.ai/zen/go/v1', defaultModel: 'deepseek-v4-flash', reasoningEfforts: ['low', 'medium', 'high'],
    capabilities: { streaming: true, toolCalls: true, strictSchema: true, exposedReasoning: true },
    fields: [
      { key: 'endpoint', label: 'Endpoint', kind: 'text', required: true },
      { key: 'model', label: 'Model', kind: 'text', required: true },
      { key: 'reasoningEffort', label: 'Reasoning effort', kind: 'select', options: ['low', 'medium', 'high'].map((value) => ({ value, label: value })) },
    ],
  }, ({ apiKey, endpoint, model }) => new OpenCodeGoAdapter(apiKey, endpoint, model));
  registry.registerPreset({ id: 'core.preset.conventional-mun', title: 'Conventional MUN', description: 'Moderated and unmoderated caucuses with draft-resolution presentation.', version, apiVersion, category: 'scenario', componentIds: ['core.motion.moderated-caucus', 'core.motion.unmoderated-caucus', 'core.motion.present-draft-resolution'] });
  return registry;
}

export function createCoreExtensionRegistry(): HarnessExtensionRegistry {
  return registerCoreExtensions(new HarnessExtensionRegistry());
}
