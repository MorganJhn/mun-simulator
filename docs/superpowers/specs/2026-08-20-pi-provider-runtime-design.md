# Pi-Native Provider Runtime Design

## Status

Approved in design review on 2026-08-20.

## Purpose

Replace the simulator's partial, hand-built Pi integration with a first-class provider runtime based on `@earendil-works/pi-ai`. Operators select a supported provider, save its credential, refresh models, select a model and reasoning level, and optionally configure one custom OpenAI-compatible inference provider.

Pi owns provider metadata, authentication resolution, model catalogs, protocol-specific request construction, reasoning-level mapping, streaming, and model invocation. The simulator continues to own its agent/tool loop, opportunity limits, scheduling, persistence, recovery, visibility, and audit semantics.

## Context

The repository already pins `@earendil-works/pi-ai` at `0.84.2`, but the current integration copies Pi catalog JSON and sends every provider through `OpenCodeGoAdapter`. It also constructs request URLs by appending `/chat/completions`. That split authority caused the current OpenCode failure: an endpoint already ending in `/responses` became `/responses/chat/completions`.

The current provider configuration service also hardcodes OpenCode credentials, guesses live reasoning endpoints, and exposes three hand-authored model-provider manifests. The web UI appears provider-agnostic, but the server still resolves one OpenCode credential for every provider.

## Goals

- Make Pi the single runtime authority for built-in provider endpoints, APIs, authentication, models, reasoning levels, and inference calls.
- Expose Pi providers that use API-key authentication or are intentionally keyless/local.
- Persist one server-side credential per provider, with environment credentials taking precedence.
- Support one custom OpenAI-compatible provider with automatic Chat Completions versus Responses detection.
- Fetch and cache model catalogs and expose model-specific reasoning levels.
- Preserve the simulator's existing `ProviderAdapter` execution boundary and all orchestration invariants.
- Preserve legacy settings and stored runs through compatibility normalization.
- Prevent credentials from leaving their configured origins or appearing in APIs, logs, traces, probes, or exports.
- Leave deterministic mock mode on `DeterministicMockAdapter`; Pi is the provider-mode runtime.

## Non-goals

- Replacing the simulator's tool/agent loop with `pi-agent-core` or `pi-coding-agent`.
- OAuth login flows, AWS/Google ambient-cloud credentials, or other interactive authentication in this release.
- Multiple custom inference-provider records.
- Multimodal simulation prompts, deferred responses, or provider-native dynamic tools.
- Encryption-at-rest changes. Provider credentials retain the existing `settings_store` at-rest behavior; this design changes access and redaction boundaries, not database encryption.
- Automatically enabling every future Pi provider without review. Dependency upgrades pass the compatibility filter and tests before new providers become visible.

## Architectural decision

Use a Pi-native bridge rather than replacing the simulator execution contract.

```text
Settings/API ----> PiProviderRuntime ----> Pi Models + Provider APIs
Simulation ------> PiProviderAdapter ----> PiProviderRuntime
```

Each application instance owns one `PiProviderRuntime`. It is constructed in the application composition root and injected into provider configuration and extension registration. There is no process-global mutable provider registry.

`PiProviderAdapter` implements the existing simulator `ProviderAdapter`. The simulation engine, provider invocation service, tool loop, attempt unit of work, event spine, and audit persistence continue to depend on that stable interface.

Mock-mode adapter creation does not enter `PiProviderRuntime`. Existing deterministic simulations and fault profiles remain unchanged.

## Alternatives considered

### Replace the simulator provider and agent contracts with Pi

Rejected for this scope. It would spread the change through tool execution, retries, persistence, traces, correction behavior, and recovery. It offers no meaningful inference-performance benefit.

The installed Pi `0.84.2` low-level agent loop is usable, but Pi's general durable `AgentHarness` is not ready to replace the simulator's recovery layer: restore, prompt, compact, resume, abort, and run-to-completion paths are still unimplemented. The coding-agent session runtime is mature but brings coding tools, cwd-bound resources, JSONL sessions, and a second persistence authority.

### Use Pi for discovery but retain hand-built inference

Rejected. Discovery and request construction could still disagree about protocol, base URL, and model compatibility. This is the failure mode the design must remove.

## Runtime components

### `PiProviderRuntime`

The app-owned runtime:

- creates one Pi `Models` collection;
- registers the approved built-in Pi providers at boot;
- registers or replaces the custom provider when its configuration changes;
- owns the Pi `CredentialStore` and `ModelsStore` implementations;
- provides sanitized provider and model DTOs to the application layer;
- refreshes selected dynamic providers only on explicit setup/refresh actions;
- resolves a model by canonical provider and model ID;
- creates `PiProviderAdapter` instances for run snapshots; and
- exposes Pi package version and sanitized model metadata for snapshot provenance.

Providers are filtered by an explicit policy. Version 1 includes providers whose supported setup is a stored API key or deliberately keyless/local access. Providers that require OAuth or ambient cloud setup are omitted even if Pi models their auth through an API-key-shaped resolver.

The policy also records the supported environment key or keys for each exposed provider. The filter and environment-key map are covered by a checked-in expectation test so a Pi dependency update cannot silently change the operator-visible provider list or credential behavior.

### Database-backed `CredentialStore`

Credentials are keyed by canonical Pi provider ID and stored in `settings_store` under an internal provider-credential namespace. The stored value is a Pi `ApiKeyCredential` JSON document. Only the provider runtime reads the secret.

The store implements Pi's `read`, `list`, `modify`, and `delete` contract. `modify` is serialized per provider inside the application process and commits through the existing SQLite persistence gateway. `list` returns only provider ID and credential type.

Credential resolution order is:

1. the provider's Pi-supported environment configuration;
2. the stored Pi credential;
3. keyless/local provider resolution where applicable; otherwise unconfigured.

Pi normally gives a stored credential ownership over ambient environment resolution. To implement the approved environment-first policy, `PiProviderRuntime` checks the curated environment-key map before invoking Pi and passes the first configured value as Pi's explicit per-request `apiKey` override. When no mapped environment value exists, Pi resolves the stored credential normally. The custom provider uses `MUN_CUSTOM_OPENAI_API_KEY` as its optional environment override.

The UI and HTTP API receive only configured state, source label, and stored update time. Saving a replacement key never echoes the old or new value.

Legacy raw settings such as `provider.opencode-go-v1.api-key`, `provider.opencode.api-key`, and `provider.generic-openai.api-key` remain readable fallbacks. Migration copies them to canonical credential entries without deleting the original rows.

### Database-backed `ModelsStore`

Pi model catalogs are persisted by provider ID using its `ModelsStoreEntry` shape: models, `checkedAt`, `lastModified`, and `etag`. These non-secret entries live in an internal settings namespace and are not rendered as operator settings.

At startup, Pi restores the last-known catalog without network access. Explicit refresh asks Pi to update the selected provider. A failed refresh keeps the last-known catalog and reports a stale state plus the refresh error.

### Custom provider factory

Version 1 supports one record with the stable ID `custom-openai`. Its non-secret configuration contains:

- display name;
- normalized base URL;
- detected API: `openai-responses` or `openai-completions`;
- detection timestamp and configuration hash; and
- sanitized detected capabilities.

The configuration is stored as validated JSON in the internal `provider.custom-openai.config` settings row. It is not treated as a secret and is returned only through the sanitized custom-provider DTO.

Its API key is a separate Pi credential under `custom-openai`.

The provider is constructed with Pi `createProvider`, a dynamic `fetchModels` implementation, and Pi's Responses or Chat Completions API implementation selected by detection. The model list comes from `GET {baseUrl}/models` and is converted into Pi `Model` records with conservative defaults when the endpoint omits context, token, cost, or input metadata.

Custom-provider setup permits HTTPS everywhere and HTTP only on `localhost`, `127.0.0.1`, or `::1`. An origin-locked fetch implementation rejects cross-origin redirects before credentials can be forwarded.

### `PiProviderAdapter`

The bridge converts simulator inputs to Pi and Pi outputs back to `ProviderCallResult`.

Input conversion covers:

- system, user, assistant, and tool-result messages;
- assistant tool calls and their IDs;
- simulator tool schemas converted to Pi/TypeBox-compatible tools;
- reasoning level;
- maximum output tokens;
- correlation/session ID;
- abort signal and absolute deadline; and
- provider retry count.

Pi is the only network retry owner. The bridge maps simulator `maxAttempts` to Pi `maxRetries = max(0, maxAttempts - 1)` and does not wrap Pi calls in another retry loop. The absolute opportunity deadline remains authoritative. The bridge retains the existing streaming-idle guard while consuming Pi events.

Output conversion covers:

- text and reasoning blocks;
- tool calls and validated arguments;
- finish/stop reason;
- input, output, cache-read, and cache-write usage where available;
- provider response ID and request ID where available; and
- streaming output, reasoning, and tool lifecycle events.

Pi request `onPayload` and `onResponse` hooks populate redacted audit data. `rawRequest` contains the sanitized assembled payload and target metadata. `rawResponse` contains the sanitized normalized Pi assistant message plus status, selected headers, IDs, and diagnostics. Exact raw response bodies are not required and are not retained.

Pi stream failures arrive as terminal error/aborted assistant messages. The bridge maps them into the simulator's typed provider error taxonomy rather than allowing generic string-based retry decisions.

Token counting remains the simulator's explicitly labeled estimator unless Pi exposes a provider-reported count for the concrete request. Heuristic counts never become `actual` counts.

## Extension integration

At boot, the core extension registration enumerates the filtered Pi providers and registers one sanitized `ModelProviderManifest` per provider. The registration factory closes over the app-owned `PiProviderRuntime` and creates a bridge for the requested canonical provider/model pair.

External trusted extensions may register additional Pi `Provider` instances through the same boot-time path. Registries remain immutable after startup, provider IDs stay globally unique, and the application retains per-instance isolation.

The extension catalog remains sanitized. It contains display metadata and capabilities but never credential environment names, credential values, arbitrary headers, server paths, or executable handlers.

## Provider setup experience

The provider section follows one ordered flow:

1. Select a supported built-in provider or Custom inference provider.
2. Enter or replace an API key when the provider requires one.
3. Save and explicitly refresh models.
4. Select a model.
5. Select one of Pi's supported reasoning levels for that model.
6. Run the explicit connection/capability test.
7. Save the selection as the default for new provider-backed runs.

Credentials remain configured independently, so switching providers does not discard earlier setup.

The default selection is stored in three non-secret settings rows: `provider.default.id`, `provider.default.model`, and `provider.default.reasoning-level`. They affect only new provider-backed runs; existing run snapshots are immutable.

For built-in models, reasoning options come exclusively from Pi `getSupportedThinkingLevels(model)`. The UI includes `off` when Pi supports or requires it and never invents low/medium/high fallbacks.

For the custom provider, the setup action first refreshes `/models`. After the operator selects a model, the explicit connection test may make small billable inference requests. The UI states this before the action.

Custom detection:

1. Send a minimal valid Pi Responses request.
2. If it succeeds, select Responses.
3. On a deterministic unsupported-route result (`404`, `405`, or `501`), send a minimal Chat Completions request.
4. Authentication, rate-limit, timeout, and transient server failures stop detection and report their real category; they do not trigger protocol guessing.
5. If both protocols succeed, prefer Responses.
6. Probe baseline streaming/tool behavior and each canonical Pi thinking level (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) with minimal output. A successful request means the level is accepted, not that the server proved it was semantically honored.
7. Cache results by provider ID, normalized base URL, credential revision, model ID, and Pi version.

Changing the custom URL, replacing its credential, changing the model, or upgrading Pi invalidates the applicable detection cache.

## HTTP contracts

Canonical provider DTOs live in `packages/contracts`. The main views are:

- provider summary: ID, name, built-in/custom kind, credential requirement and configured source, refresh state, and default selection;
- model option: ID, name, Pi API, reasoning levels, input types, context window, and maximum output tokens;
- custom configuration: name, normalized base URL, detection state, and sanitized capabilities; and
- connection result: connected flag, protocol, models, selected-model reasoning levels, capability results, cache state, and structured error.

The operator-only API provides:

- `GET /api/v1/providers` for the sanitized provider list;
- `PUT /api/v1/providers/:providerId/credential` to save or replace a key;
- `DELETE /api/v1/providers/:providerId/credential` to remove the stored key;
- `GET /api/v1/providers/:providerId/models` for the last-known catalog;
- `POST /api/v1/providers/:providerId/models/refresh` for explicit network refresh;
- `GET /api/v1/providers/:providerId/models/:modelId/reasoning-levels` for Pi reasoning metadata;
- `PUT /api/v1/providers/custom-openai` for non-secret custom configuration; and
- `POST /api/v1/providers/:providerId/probes` for the explicit, potentially billable connection/capability test.

Existing model, reasoning-effort, connection, and provider-probe routes remain as temporary compatibility wrappers. New UI code uses the canonical contracts. A compatibility GET must never initiate a billable inference probe.

Compatibility routes that accept an `endpoint` query may not attach a built-in stored credential to a caller-supplied origin. A non-Pi endpoint is handled only through the normalized custom-provider path and its origin policy.

## Run snapshots and runtime resolution

New run snapshots contain:

- canonical Pi provider ID;
- model ID and name;
- Pi API identifier;
- requested reasoning level;
- timeout, opportunity deadline, concurrency, and attempt settings;
- sanitized model limits and capabilities;
- Pi package version; and
- for `custom-openai`, the complete non-secret custom configuration and its detection hash.

No credential or authorization header enters a run snapshot. Runtime credential resolution uses the canonical provider ID for each invocation. Credential rotation therefore affects future requests without rewriting the run.

Built-in provider URLs come from the selected Pi model. A custom run uses its snapshotted base URL, detected protocol, and model metadata so later edits to the default custom configuration do not change active or historical run behavior.

Legacy snapshots normalize at read/execution time:

- `opencode-go-v1` aliases Pi `opencode-go`;
- `opencode` remains `opencode`;
- `generic-openai` normalizes to a custom provider snapshot; and
- legacy endpoint and credential-source fields remain readable but are not written by new run creation.

Normalization never rewrites historical database rows in place.

## Failure behavior

Discovery and setup are fail-soft:

- catalog refresh failures preserve the last-known catalog;
- stale catalogs are labeled with the last successful check and current error;
- failed probes preserve prior successful results but do not mark the changed configuration as verified; and
- an unreachable optional provider does not prevent the API from starting.

Execution is fail-closed:

- unknown or excluded provider IDs fail before preparation;
- missing credentials fail before a paid request;
- missing models and unsupported reasoning levels fail run creation;
- stale catalogs may be used only when the selected model still exists in the restored Pi catalog;
- credentials are sent only through the selected Pi provider/custom origin policy; and
- typed provider failures retain the current retryability rules.

Provider errors map to the current stable categories: configuration, authentication, rate limit, timeout, transport, and request rejection. Provider status, safe response snippets, and provider request IDs may be recorded after redaction. Credential strings and authorization/cookie headers may not be recorded.

## Security invariants

- Secrets are accepted only on operator-protected routes.
- Secret values are never returned after mutation.
- Pi credentials are resolved at request time and never embedded in manifests, scenarios, prompts, run snapshots, capability rows, or exports.
- Built-in credentials are sent only to Pi-owned model endpoints.
- Custom credentials are sent only to the normalized configured origin; cross-origin redirects are rejected.
- Redaction runs on payload hooks, error snippets, trace data, logs, and persistence inputs.
- A provider dependency update cannot silently expose a new auth mode or provider because the checked-in filter expectation fails.

## Performance characteristics

Provider network and model latency dominate. The bridge performs local message conversion, credential lookup, event translation, and redaction.

Performance controls:

- one Pi runtime per API process, not per invocation;
- no model refresh during simulation calls;
- one network retry owner;
- lazy provider transport loading where Pi supports it;
- existing simulator concurrency and absolute deadlines remain authoritative; and
- capability probes run only on explicit setup actions and are cached.

The target is no more than 10 ms p95 bridge overhead versus a direct local fake-provider request, excluding network/model time. This is measured by a non-flaky benchmark/smoke command rather than a timing-sensitive unit-test assertion.

## Migration and removal sequence

1. Add canonical provider contracts, Pi stores, runtime, and adapter behind tests.
2. Register filtered Pi providers while keeping legacy provider aliases.
3. Switch discovery and connection APIs to the Pi runtime.
4. Switch new run creation and invocation to `PiProviderAdapter`.
5. Migrate the Settings UI to canonical provider setup contracts.
6. Prove legacy settings and run-snapshot parity.
7. Remove copied Pi catalog JSON, guessed reasoning discovery, `resolveModelEndpoint`, and `OpenCodeGoAdapter` registrations.
8. Retain only the documented legacy aliases/wrappers needed to read old runs; mark transitional HTTP wrappers for later removal.

The migration does not delete existing settings, probes, run snapshots, or audit records.

## Verification

All automated provider tests use local fake Responses and Chat Completions servers. CI never needs paid credentials.

### Unit tests

- provider filter and dependency-upgrade expectation;
- credential persistence, environment precedence, replacement, deletion, and serialization;
- models-store restore/write/delete and stale state;
- simulator/Pi message and tool conversion;
- reasoning, usage, stop-reason, and stream-event conversion;
- typed error mapping and single retry budget;
- custom URL normalization and origin-locked redirect rejection;
- protocol/capability detection classification and cache invalidation; and
- legacy provider/run normalization.

### Integration tests

- provider list and credential mutation never expose a key;
- explicit model refresh and last-known fallback;
- built-in Pi reasoning metadata;
- automatic custom Responses detection;
- deterministic fallback to Chat Completions;
- authentication and transient failures do not cause protocol guessing;
- complete fake-provider simulation with multiple tool continuations;
- persisted redacted request/response audit records;
- credential rotation between calls; and
- old stored runs execute through compatibility aliases.

### Web tests

- provider selection and per-provider configured state;
- credential save/replace/delete interaction;
- model loading and stale/error state;
- model-specific reasoning-level selection;
- custom configuration and explicit billable-probe disclosure; and
- default selection passed into new run creation.

### Completion checks

- targeted unit, integration, API, and web tests pass;
- repository typecheck and production builds pass;
- deterministic mock simulations remain unchanged;
- no secret appears in API responses, logs, traces, probe rows, or exports;
- the local bridge benchmark reports the performance target; and
- obsolete catalog/resolver/adapter code is removed after parity tests pass.

## Deferred compatibility phase

Adopting `pi-agent-core` for the inner model/tool continuation loop is a separate future decision. It may proceed only after the provider migration and only if a parity spike proves:

- identical simulator event and audit semantics;
- equivalent continuation, tool-limit, correction, and safe-exit behavior;
- attempt staging and recovery remain under the simulator's SQLite unit of work;
- there is no second persistence authority; and
- maintenance or token-efficiency gains are measurable.

The current implementation plan must not add `pi-agent-core` or `pi-coding-agent`.
