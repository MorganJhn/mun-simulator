# Customizing the MUN harness

The harness has two extension layers. Choose the smallest one that fits the change.

| Change | Author it in | Requires trusted code |
|---|---|---|
| Roster, fictional delegation, stance, behavior | Scenario builder | No |
| Observer, veto-holder, rapporteur, or other rights bundle | Scenario builder, Delegation types | No |
| Another motion using an installed session implementation | Scenario builder, Procedure components | No |
| New motion execution flow | Extension module | Yes |
| Enable or restrict an installed tool | Scenario builder, Tool policy and Delegation types | No |
| New tool schema or handler | Extension module | Yes |
| New external search/retrieval dependency | Tool-provider registration | Yes |
| New language-model API | Model-provider registration | Yes |

Scenario files are data. They cannot import modules, run scripts, access secrets, or modify the harness. Delegate agents receive only the resolved read-only scenario policy and the tools available for the current opportunity.

## Loading extensions

An extension is an ES module exporting:

```ts
export async function registerHarnessExtension(registry: HarnessExtensionRegistry) {
  registry.registerTool(manifest, handler);
}
```

Install the module with the harness and list its server-side module specifier in `MUN_EXTENSION_MODULES`, separated by commas:

```bash
MUN_EXTENSION_MODULES="./examples/extensions/basic/register.ts,@org/mun-crisis-extension" npm run dev:api
```

Only the server process reads this variable. Scenario YAML and API requests cannot add imports. The API stops during startup if a module is missing, exports the wrong function, registers a duplicate ID, or targets an unsupported extension API version.

## Stable IDs and versions

- Use a namespaced lowercase ID such as `org.example.tool.archive-search`.
- Use semantic versions such as `1.2.0`.
- Never reuse an ID for incompatible behavior.
- Additive manifest changes increment the minor version; behavior or schema breakage increments the major version.
- A scenario may list exact `required_extensions`; run snapshots record the resolved scenario and extension references.

See [scenario customization](./scenarios.md), [custom tools](./tools.md), and [model providers](./providers.md).
