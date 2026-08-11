# Model providers

Model providers implement the existing `ProviderAdapter` interface and are registered with a manifest plus factory.

```ts
registry.registerModelProvider(manifest, ({ endpoint, model, apiKey }) =>
  new ExampleProviderAdapter({ endpoint, model, apiKey })
);
```

The adapter must implement:

- `complete(input)` with abort, absolute deadline, per-request timeout, tools, and streaming events;
- `countTokens(input)` with an explicit count method;
- `probe(input)` returning capability information.

The manifest declares default endpoint/model, reasoning levels, streaming, tool-call, strict-schema, and exposed-reasoning support. The provider ID is stored with the run. Run creation probes the selected provider and fails before preparation if required capabilities are missing.

Credentials remain server-side. Persistent runs store only a non-secret credential profile ID; raw API keys are probe-only. Do not serialize authorization headers or provider wire bodies into manifests, scenarios, prompts, exports, or public tool results.

`opencode-go-v1` is registered through this same contract and remains the default. Add a new adapter by registering it; do not add another conditional branch to run lifecycle code.

## Delegation-type routing

Set a delegation type's `providerProfileId` to a server profile such as `observer-model`. Configure that non-secret binding at startup:

```bash
MUN_MODEL_PROVIDER_PROFILE_OBSERVER_MODEL='{"id":"example-provider-v1","endpoint":"https://provider.example/v1","model":"example-model","credentialSource":"opencode_go","credentialProfileId":"OBSERVER"}'
MUN_CREDENTIAL_PROFILE_OBSERVER='server-held-secret'
MUN_PROVIDER_ALLOWED_ORIGINS='https://provider.example'
```

The run snapshot stores only `observer-model`. At runtime, the routing adapter selects the bound provider for delegates of that type and uses the run provider as the fallback. Raw API keys are rejected from profile JSON.
