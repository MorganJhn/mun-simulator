import { getSupportedThinkingLevels, type Provider } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { TOOL_NAMES, ToolSchemas } from '../../contracts/src/tools.js';
import { HARNESS_EXTENSION_API_VERSION, type DelegationRights, type ModelProviderManifest, type ProcedurePrimitiveManifest, type SettingManifest } from '../../contracts/src/extensions.js';
import { INVOCATIONS } from '../../domain/src/invocation-registry.js';
import { toolError } from '../../domain/src/tools.js';
import { isCuratedProvider, providerEnvironmentKey } from '../../providers/src/pi/provider-policy.js';
import { createWebSearchClient, webSearchToolSchema, WebSearchConfigurationError, type WebSearchClient } from '../../web-search/src/index.js';
import { HarnessExtensionRegistry } from './registry.js';

const version = '1.0.0';
const apiVersion = HARNESS_EXTENSION_API_VERSION;
// §73: the core-tool catalog mirror MUST derive from the canonical
// InvocationRegistry terminal sets — the previous hand-maintained list
// omitted send_direct_note, send_channel_message, and submit_crisis_response,
// misclassifying them as 'write' and crashing the live note_passing phase
// (run_290a29aa…: 'The batch executor answered 1 of 2 calls.').
const canonicalTerminalTools = new Set<string>(Object.values(INVOCATIONS).flatMap((spec) => [...spec.terminalTools]));

const providerFields: ModelProviderManifest['fields'] = [
  { key: 'endpoint', label: 'Endpoint', kind: 'text', required: true },
  { key: 'model', label: 'Model', kind: 'text', required: true },
  { key: 'reasoningEffort', label: 'Reasoning effort', kind: 'text', required: true },
];

function piProviderManifest(provider: Provider): ModelProviderManifest {
  const defaultModel = provider.getModels()[0];
  if (!defaultModel) throw new Error(`Curated Pi provider ${provider.id} needs at least one model.`);
  return {
    id: provider.id,
    title: provider.name,
    description: `${provider.name} models provided by Pi.`,
    version,
    apiVersion,
    defaultEndpoint: defaultModel.baseUrl,
    defaultModel: defaultModel.id,
    reasoningEfforts: getSupportedThinkingLevels(defaultModel),
    capabilities: { streaming: true, toolCalls: true, strictSchema: false, exposedReasoning: defaultModel.reasoning },
    fields: providerFields,
  };
}

const customOpenAIManifest: ModelProviderManifest = {
  id: 'custom-openai',
  title: 'Custom OpenAI-compatible',
  description: 'A configured OpenAI Responses or Chat Completions compatible endpoint.',
  version,
  apiVersion,
  defaultEndpoint: 'http://localhost:11434/v1',
  defaultModel: 'llama3.1:8b',
  reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  capabilities: { streaming: true, toolCalls: true, strictSchema: false, exposedReasoning: false },
  fields: providerFields,
};

const providerSetting = (providerId: string, title: string, envKey: string): SettingManifest => ({
  id: `provider.${providerId}.api-key`,
  title: `${title} API key`,
  description: `Server-held API key for ${title}.`,
  kind: 'secret',
  section: 'provider',
  envKey,
  secret: true,
  minLength: 1,
  maxLength: 4096,
  version,
  apiVersion,
});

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
  const curatedPiProviders = builtinProviders().filter(isCuratedProvider);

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
    inputSchema: ToolSchemas[tool],
    sideEffect: tool.startsWith('read_') || tool === 'search_sources' || tool === 'inspect_current_state' ? 'read' : canonicalTerminalTools.has(tool) ? 'terminal' : 'write',
    resultVisibility: 'delegate_private', invocationReasons: reasonsByTool.get(tool) ?? [], defaultEnabled: true,
    cost: { unit: 'calls', amount: 1, scenarioLimitConfigurable: true },
  });

  registry.registerToolProvider({
    id: 'web.search-provider',
    title: 'Web search provider',
    description: 'Multi-provider live web search for delegate research: Exa, Tavily, Brave, Serper, Firecrawl, or a self-hosted SearXNG. Credentials resolve from the process environment (EXA_API_KEY, TAVILY_API_KEY, BRAVE_API_KEY, SERPER_API_KEY, FIRECRAWL_API_KEY, or SEARXNG_BASE_URL) or the operator-configured Settings credential, and are never logged or exported.',
    version, apiVersion,
    fields: [
      { key: 'provider', label: 'Provider', kind: 'select', options: ['exa', 'tavily', 'brave', 'serper', 'firecrawl', 'searxng'].map((value) => ({ value, label: value })), description: 'Explicit provider; auto-selects the first configured provider when omitted.' },
      { key: 'max_results', label: 'Default result count', kind: 'integer', minimum: 1, maximum: 10, defaultValue: 6, advanced: true },
      { key: 'include_content', label: 'Include page content', kind: 'boolean', defaultValue: false, advanced: true },
      { key: 'timeout_seconds', label: 'Per-call timeout (seconds)', kind: 'integer', minimum: 1, maximum: 120, defaultValue: 30, advanced: true },
    ],
    credentialProfileSupported: false,
  }, (configuration, context) => createWebSearchClient(configuration, context?.resolveSetting === undefined ? {} : { resolveSetting: context.resolveSetting }));

  // §settings: every config item the Settings page renders is a registered
  // SettingManifest — the generic store, routes, and UI do the rest.
  const webSearchSetting = (providerId: 'exa' | 'tavily' | 'brave' | 'serper' | 'firecrawl', title: string, envKey: string): SettingManifest => ({
    id: `websearch.${providerId}.api-key`, title: `${title} API key`, description: `Server-held key for the ${title} web search provider.`, kind: 'secret', section: 'websearch', envKey, secret: true, minLength: 1, maxLength: 4096, version, apiVersion,
  });
  registry.registerSetting(webSearchSetting('exa', 'Exa', 'EXA_API_KEY'));
  registry.registerSetting(webSearchSetting('tavily', 'Tavily', 'TAVILY_API_KEY'));
  registry.registerSetting(webSearchSetting('brave', 'Brave Search', 'BRAVE_API_KEY'));
  registry.registerSetting(webSearchSetting('serper', 'Serper', 'SERPER_API_KEY'));
  registry.registerSetting(webSearchSetting('firecrawl', 'Firecrawl', 'FIRECRAWL_API_KEY'));
  registry.registerSetting({ id: 'websearch.searxng.base-url', title: 'SearXNG base URL', description: 'Base URL of a self-hosted SearXNG instance (keyless).', kind: 'string', section: 'websearch', envKey: 'SEARXNG_BASE_URL', secret: false, minLength: 1, maxLength: 2048, version, apiVersion });
  for (const provider of curatedPiProviders) {
    registry.registerSetting(providerSetting(provider.id, provider.name, providerEnvironmentKey(provider.id)!));
  }
  registry.registerSetting(providerSetting(customOpenAIManifest.id, customOpenAIManifest.title, providerEnvironmentKey(customOpenAIManifest.id)!));
  // Legacy setting rows remain available for compatibility migration. Their
  // provider IDs are aliases only and are not duplicated in the catalog.
  registry.registerSetting({ id: 'provider.opencode-go-v1.api-key', title: 'OpenCode Go API key', description: 'Server-held key for OpenCode Go (opencode.ai/zen/go). Stored in settings (never echoed); only its presence, source, and updated-at are reported.', kind: 'secret', section: 'provider', envKey: 'OPENCODE_GO_API_KEY', secret: true, minLength: 1, maxLength: 4096, version, apiVersion });
  registry.registerSetting({ id: 'provider.generic-openai.api-key', title: 'Generic OpenAI API key', description: 'API key for generic OpenAI-compatible endpoint (Ollama uses dummy "ollama", LM Studio, vLLM, etc.).', kind: 'secret', section: 'provider', envKey: 'GENERIC_OPENAI_API_KEY', secret: true, minLength: 1, maxLength: 4096, version, apiVersion });
  // §LLM monitor: system-level configuration for the preparation monitor.
  // deterministic = the built-in priority/task alternator (default, no cost);
  // llm = an LLM judge nudges delegates when a trigger rule fires. Trigger
  // rules are independent knobs (every N tokens used, every N% of the token
  // budget) — either fires the first judge read once crossed, and again after
  // the same delta from the previous read. The judge prompt and response
  // format are operator-editable; judge reads never count against a delegate's
  // generated-token budget.
  registry.registerSetting({ id: 'monitor.mode', title: 'Monitor mode', description: 'Prepare delegates with the deterministic task monitor or an LLM judge.', kind: 'select', section: 'monitor', secret: false, options: [{ value: 'deterministic', label: 'Deterministic task monitor' }, { value: 'llm', label: 'LLM judge (nudges at trigger points)' }], minLength: 1, maxLength: 64, version, apiVersion });
  registry.registerSetting({ id: 'monitor.trigger.every-tokens', title: 'Judge trigger: every N tokens used', description: 'Run a judge read after this many additional generated tokens per delegate (0 = off). Applies to the delegate token budget.', kind: 'integer', section: 'monitor', secret: false, minLength: 1, maxLength: 9, version, apiVersion });
  registry.registerSetting({ id: 'monitor.trigger.every-percent', title: 'Judge trigger: every N% of budget used', description: 'Run a judge read after this many additional percent of the delegate token budget (0 = off).', kind: 'integer', section: 'monitor', secret: false, minLength: 1, maxLength: 3, version, apiVersion });
  registry.registerSetting({ id: 'monitor.llm.prompt', title: 'Judge prompt', description: 'System prompt for the LLM monitor judge. Sees only meta-progress (status, task focus counts, token usage, artifact revision counts) — never the delegate material.', kind: 'string', section: 'monitor', secret: false, minLength: 1, maxLength: 4096, version, apiVersion });
  registry.registerSetting({ id: 'monitor.llm.format', title: 'Judge response format', description: 'brief_nudge: instruct the judge to reply with a single short nudge, no preamble. freeform: pass the prompt through verbatim.', kind: 'select', section: 'monitor', secret: false, options: [{ value: 'brief_nudge', label: 'Brief nudge' }, { value: 'freeform', label: 'Freeform' }], minLength: 1, maxLength: 64, version, apiVersion });
  registry.registerSetting({ id: 'model.default', title: 'Default delegate model', description: 'Default model for delegates in new runs (overridden per-run if set).', kind: 'string', section: 'models', secret: false, minLength: 1, maxLength: 256, version, apiVersion });
  registry.registerSetting({ id: 'model.chair', title: 'Chair model', description: 'Default model for the chair in new runs (overridden per-run if set).', kind: 'string', section: 'models', secret: false, minLength: 1, maxLength: 256, version, apiVersion });
  registry.registerSetting({ id: 'model.monitor', title: 'Monitor model', description: 'Default model for the monitor judge in new runs (overridden per-run if set).', kind: 'string', section: 'models', secret: false, minLength: 1, maxLength: 256, version, apiVersion });
  registry.registerSetting({ id: 'model.catalog', title: 'Model catalog', description: 'JSON catalog of models per provider, populated on authentication.', kind: 'string', section: 'models', secret: false, minLength: 1, maxLength: 65536, version, apiVersion });
  // ponytail: provider.default.* were unregistered ghost rows — DB edits reverted via stale draft save; registering makes them first-class settings surfaced in runtime config
  registry.registerSetting({ id: 'provider.default.id', title: 'Default provider', description: 'Provider for new runs (opencode-go, custom-openai, etc.).', kind: 'string', section: 'models', secret: false, minLength: 1, maxLength: 64, version, apiVersion });
  registry.registerSetting({ id: 'provider.default.model', title: 'Runtime model', description: 'Model the API actually uses for the next provider run (fallback when per-role model unset).', kind: 'string', section: 'models', secret: false, minLength: 1, maxLength: 256, version, apiVersion });
  registry.registerSetting({ id: 'provider.default.reasoning-level', title: 'Runtime reasoning level', description: 'Thinking level for the runtime model (off/minimal/low/medium/high/xhigh/max).', kind: 'select', section: 'models', secret: false, options: [{ value: 'off', label: 'Off' }, { value: 'minimal', label: 'Minimal' }, { value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'xhigh', label: 'Extra high' }, { value: 'max', label: 'Max' }], minLength: 1, maxLength: 64, version, apiVersion });

  registry.registerTool({
    id: 'web.search',
    name: 'web_search',
    title: 'Web search',
    description: 'Search the live web for current information through the operator-configured provider. Returns compact, cited results; optional recency filtering and inline page content where the provider supports them.',
    version, apiVersion, category: 'research',
    inputSchema: webSearchToolSchema,
    sideEffect: 'read',
    resultVisibility: 'delegate_private',
    invocationReasons: ['preparation_research', 'preparation_finalize', 'backroom_diplomacy', 'crisis_response', 'substream_room_turn', 'draft_resolution_presentation'],
    defaultEnabled: false,
    providerDependencyId: 'web.search-provider',
    cost: { unit: 'calls', amount: 1, scenarioLimitConfigurable: true },
  }, async (input, provider) => {
    const client = provider as WebSearchClient;
    const args = input.arguments as { query?: unknown; max_results?: unknown; include_content?: unknown; recency?: unknown };
    try {
      const maxResults = args.max_results === undefined ? undefined : Number(args.max_results);
      const includeContent = args.include_content === true || String(args.include_content).toLowerCase() === 'true';
      const recencyRaw = args.recency === undefined ? undefined : String(args.recency).toLowerCase();
      const recency = recencyRaw === undefined ? undefined : (['day', 'week', 'month', 'year'].includes(recencyRaw) ? (recencyRaw as 'day' | 'week' | 'month' | 'year') : undefined);
      if (args.recency !== undefined && recency === undefined) throw new Error(`recency must be one of day, week, month, year, got '${String(args.recency)}'`);
      const response = await client.search({
        query: String(args.query ?? ''),
        ...(maxResults === undefined ? {} : { maxResults }),
        includeContent,
        ...(recency === undefined ? {} : { recency }),
        signal: input.signal,
      });
      return { ok: true, data: { query: String(args.query ?? ''), provider: response.provider, results: response.results, ...(response.providerNote === undefined ? {} : { providerNote: response.providerNote }) } };
    } catch (error) {
      if (error instanceof WebSearchConfigurationError) return toolError('provider_failure', error.message, false);
      if (input.signal.aborted) throw error;
      return toolError('provider_failure', error instanceof Error ? error.message : String(error), true);
    }
  });

  for (const provider of curatedPiProviders) registry.registerPiModelProvider(piProviderManifest(provider), provider);
  registry.registerPiModelProviderCatalog(customOpenAIManifest);
  registry.registerPreset({ id: 'core.preset.conventional-mun', title: 'Conventional MUN', description: 'Moderated and unmoderated caucuses with draft-resolution presentation.', version, apiVersion, category: 'scenario', componentIds: ['core.motion.moderated-caucus', 'core.motion.unmoderated-caucus', 'core.motion.present-draft-resolution'] });
  return registry;
}

export function createCoreExtensionRegistry(): HarnessExtensionRegistry {
  return registerCoreExtensions(new HarnessExtensionRegistry());
}
