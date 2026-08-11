# Basic extension example

This example registers one tool-provider dependency and one preparation research tool. It intentionally has no package or network dependency.

From the repository root, start the API with:

```bash
MUN_EXTENSION_MODULES="./examples/extensions/basic/register.ts" npm run dev:api
```

Open the scenario builder's Tool policy section and enable **Example archive search**. The tool is disabled by default and is only eligible during `preparation_research` invocations.
