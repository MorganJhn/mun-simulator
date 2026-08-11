# Harness Extensibility Design

## Purpose

Make the OSS harness straightforward to adapt to different MUN conference formats without adding a bespoke setting for every conference. Scenario authors receive focused visual builders for reasonable conference configuration. Maintainers and external coding agents receive stable, documented registries and manifests for executable extensions. Delegate agents never receive permission to change either layer.

## Design principles

1. **Composition over toggles.** Conference variants are assembled from typed primitives rather than an expanding list of special cases.
2. **Configuration is not code.** Scenario files contain serializable component instances. Executable behavior is installed as trusted server-side TypeScript.
3. **Snapshots remain authoritative.** A run records the resolved component manifests, scenario instances, provider bindings, and tool policy. Later installation or scenario changes do not mutate an existing run.
4. **Safe defaults remain easy.** Creating a scenario starts with a conventional MUN preset; authors only touch variations.
5. **Agent-maintainable source.** Registries use small objects, explicit IDs, JSON-schema-compatible field definitions, narrow handlers, and colocated Markdown guides.
6. **Delegation-type policy.** Tool access, procedural rights, voting rights, and provider/model selection may vary by delegation type, not by individual delegation.

## Authoring layers

### Scenario authoring in the web UI

The scenario builder owns:

- delegation types and their rights;
- roster entries, including fictional delegations and delegation-type assignment;
- preconfigured stance and behavior/personality guidance;
- provider profile selection by delegation type;
- motion instances built from installed motion primitives;
- speaking, availability, precedence, voting, document, and schedule policies;
- tool access and budget overrides by delegation type.

The UI never edits a tool input schema, writes TypeScript, accepts secrets, or creates a provider adapter.

### Maintainer and coding-agent authoring

An installed extension module exports one `registerHarnessExtension(registry)` function. It may register:

- component primitive manifests and optional runtime evaluators;
- tool manifests, JSON schemas, costs, and handlers;
- model-provider manifests and adapter factories;
- tool-provider manifests and dependency factories;
- presets composed from registered primitives.

The extension API is intentionally object-oriented at its public edge: one manifest plus one handler/factory. Registration rejects duplicate IDs and unsupported API versions at startup.

## Registry contract

Every registration has:

- a stable namespaced ID such as `core.motion.moderated-caucus`;
- a semantic version and extension API version;
- a title, description, category, and documentation reference;
- an explicit configuration schema;
- UI field metadata only for fields appropriate for scenario editing;
- capability flags describing what the runtime may do;
- an implementation handler or factory when executable behavior is required.

The application exposes a sanitized catalog endpoint. It contains only manifests and JSON schemas, never handlers, secrets, environment names, or server paths.

## Scenario component model

The additive scenario schema introduces four component families.

### Delegation types

A delegation type contains:

- identity: ID, name, description, and visual label;
- participation rights: speak, propose motions, raise points, join informal rooms, author documents, sponsor, sign, and present;
- vote rights: procedural, substantive, abstention, and veto policy;
- officer capabilities: chairing and rapporteur record access;
- tool policy: granted/denied tool IDs and per-tool budget overrides;
- optional provider-profile binding.

Core presets include `member-state`, `observer`, and `rapporteur`. The conventional default roster uses `member-state`.

### Delegation profiles

A roster entry contains a display name rather than assuming a real country. It may be marked fictional and carries:

- delegation-type ID;
- stance/background guidance;
- behavior/personality guidance;
- communication style;
- optional public metadata.

Prompts present these as instructions, not as hidden model state.

### Procedure components

Procedure instances reference installed primitives. The first catalog covers:

- motions and their session executor archetype;
- availability conditions;
- precedence and tie-breaking;
- speaking topology: total time, per-speaker time, speaker count, concurrency, repeat-speaker rules, yields, interruption, and topic constraints;
- proposal and seconding rules;
- vote thresholds, eligible electorates, abstention treatment, secret/open ballot, and veto effect;
- document submission/presentation gates;
- points and officer-only actions.

A motion created in the UI selects an installed executor archetype. Authors can create multiple motion types backed by the same executor. A completely new execution flow requires a new installed primitive handler.

Conditions use a constrained typed tree, not a general programming language. Core predicates include phase, active session kind, schedule position, prior event, document status, delegation right, and boolean `all`/`any`/`not` composition.

### Policies

Cross-cutting policies express substantive-vote rules, document gates, delegation rights, tool access, and budgets. They are resolved once at run creation and evaluated through focused services rather than scattered UI flags.

## Tool extensions

A tool registration contains:

- tool ID, display metadata, JSON input schema, result visibility, and side-effect class;
- allowed invocation reasons and optional required delegation rights;
- cost definition with named units, per-call amount, and optional scenario-overridable limit;
- a handler receiving a read-only execution context and returning a normalized `ToolResult`;
- an optional tool-provider dependency ID.

Tool-provider registrations create external clients such as web search, databases, or retrieval services. Secrets are resolved server-side from environment or named credential profiles. Scenario snapshots store provider IDs and non-secret settings only.

Tool availability resolves in this order:

`installed tool default -> scenario policy -> delegation-type policy -> phase/opportunity gate -> remaining budget`

Delegation-type policy may grant an installed server-permitted tool or deny it. Runtime gates always have final authority.

## Model-provider extensions

Provider registration separates adapter behavior from configuration:

- manifest: supported capabilities, model field, reasoning options, streaming/tool-call support, endpoint policy, and UI-safe fields;
- factory: creates the existing `ProviderAdapter` contract;
- credential resolver: maps a non-secret profile ID to server-held credentials;
- probe: verifies capability compatibility before a run starts.

The run stores `providerId` and resolved non-secret configuration. A routing adapter selects the provider profile for the delegate's delegation type. Existing `opencode-go-v1` behavior remains the default registration.

## Runtime compilation and compatibility

Scenario loading performs three steps:

1. normalize legacy fields and additive component fields;
2. validate every referenced registry ID and configuration object;
3. compile a `ScenarioRuntimePolicy` optimized for execution and prompt construction.

Legacy schema-version-1 scenarios synthesize core delegation types, motion instances, and tool policies from their current fields. Existing fields remain readable and writable during the migration. The scenario hash includes normalized extension references and configurations.

A run snapshot records both declarative configuration and resolved manifest identity/version. Starting a run fails with a precise missing-extension or incompatible-version message. Loading an existing run uses its snapshotted policy and refuses silent substitution if required executable code is absent.

## Scenario-builder UX

The scenario editor gains:

- a compact `Delegation types` library above the roster;
- a delegation detail editor for identity, type, stance, behavior, and provider profile;
- a `Procedure components` library with motion creation and duplication;
- an inspector generated from the selected primitive's UI field metadata;
- a readable conditions builder using nested `All`, `Any`, and `Not` groups;
- policy summaries that state who may speak, vote, veto, sponsor, sign, and use each restricted tool;
- missing-extension and invalid-reference notices with exact IDs;
- an advanced read-only source preview showing the serialized YAML fragment.

The default view shows only common fields. `Advanced rules` reveals less common speaking, availability, vote, and precedence controls. This preserves low-friction conventional MUN setup.

## API surface

- `GET /api/v1/extensions/catalog` returns sanitized installed manifests and presets.
- Existing scenario create/update operations accept the additive schema.
- Existing runtime settings include an installed-provider list while retaining the current default provider object for compatibility.
- Provider probes accept `providerId`.

All additions are additive at the HTTP boundary. Machine-readable errors include `extension_missing`, `extension_version_mismatch`, `component_configuration_invalid`, `tool_policy_invalid`, and `provider_profile_invalid`.

## Failure and security behavior

- Extension loading is explicit through server startup configuration; no scenario path or browser payload can request an import.
- Duplicate IDs, version mismatches, invalid schemas, and manifest/handler mismatches stop startup.
- Secrets never enter manifests, scenario files, snapshots, API responses, prompts, or exports.
- Tool handlers receive bounded contexts instead of the application or database object.
- Tool results pass through the existing trace, redaction, and visibility system.
- Missing extensions block scenario save/run start with actionable diagnostics; they never degrade silently.

## OSS documentation

The repository documents:

- the extension module layout and registration lifecycle;
- how to add a rule primitive;
- how to add a tool and optional external tool provider;
- how to add a model provider;
- how to add a scenario preset;
- manifest ID/versioning rules, security boundaries, and compatibility guarantees;
- one small example extension containing a read-only tool, tool provider, and procedure preset.

## Verification

This pass follows the operator's instruction not to run the full test suite. Verification consists of TypeScript typechecking, production build, scenario round-trip probes for legacy and additive schemas, catalog/API smoke checks, and browser smoke checks of the scenario builder.
