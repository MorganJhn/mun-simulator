# Custom tools and tool providers

Tool creation is intentionally code-first. The scenario UI controls access, configuration, and budgets; it does not attempt to edit JSON schemas or handlers.

## Registering a tool

Call `registry.registerTool(manifest, handler)`. A manifest declares:

- stable `id` and provider-facing `name`;
- JSON input schema;
- invocation reasons in which the tool may appear;
- side-effect class (`read`, `write`, `terminal`, or `external`);
- result visibility;
- required delegation rights;
- default access and cost units;
- optional tool-provider dependency.

The handler receives bounded identifiers, arguments, non-secret configuration, invocation reason, phase, and abort signal. It does not receive the application, database, credential store, or extension registry.

```ts
registry.registerTool({
  id: 'org.example.tool.archive-search',
  name: 'archive_search',
  title: 'Archive search',
  description: 'Search a configured institutional archive.',
  version: '1.0.0',
  apiVersion: 1,
  category: 'research',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: { query: { type: 'string', minLength: 1, maxLength: 500 } },
  },
  sideEffect: 'external',
  resultVisibility: 'delegate_private',
  invocationReasons: ['preparation_research'],
  defaultEnabled: false,
  providerDependencyId: 'org.example.tool-provider.archive',
  cost: { unit: 'queries', amount: 1, scenarioLimitConfigurable: true, defaultLimit: 20 },
}, async (input, provider) => {
  const results = await (provider as ArchiveClient).search(String(input.arguments.query), input.signal);
  return { ok: true, data: { results } };
});
```

## External dependencies

Register external clients separately with `registerToolProvider`. This keeps a tool schema independent from a particular search, database, or retrieval vendor. The factory receives scenario-safe configuration. Resolve API keys server-side through your module's environment/credential layer; never put them in returned client metadata or tool results.

Tool calls use the existing provider-message, trace-node, redaction, correction, and retry paths. Thrown handler errors become normalized retryable `provider_failure` results unless the run abort signal has fired.

## Access order

The runtime resolves access in this order:

1. installed tool default;
2. scenario tool policy;
3. delegation-type grants and denials;
4. required delegation rights;
5. phase and invocation-reason gate;
6. remaining budget.

Runtime opportunity gates have final authority. A scenario cannot make a tool available during an invocation reason omitted by its installed manifest.
