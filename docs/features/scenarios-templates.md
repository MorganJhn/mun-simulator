# Scenarios and templates

Declarative committee definitions, source corpus indexing, document templates, and trusted extensions.

## Sub-features

- scenarios: `GET /api/v1/scenarios`, `GET .../:id`, `POST ...` (create draft), `PUT .../:id` (update; id-mismatch `400`); `pnpm scenario:validate`.
- scenario-editor: web editor (newScenarioDraft/normalize), delegation types + rights, tool_policy, phases, corpus/delegates.
- source-index: `GET|POST /api/v1/scenarios/:id/source-index` (build is `202` async), preflight dialog, hybrid/embedding search config, `GET /api/v1/source-search/config`.
- doc-templates: `/api/v1/document-templates` CRUD (see documents.md for per-run snapshots).
- extensions: `GET /api/v1/extensions/catalog` (server-installed tools/providers), extension isolation + read-tool execution.

## How to get to it (user POV)

Operator opens Scenarios (`#scenarios`): list, editor with validation errors inline, source-index status + Build button + preflight check before runs, template manager (TemplateManager), extension catalog (served via extension-queries; no dedicated panel). CLI: `scenario list`, `scenario:validate` gate before runs.

## Driving it with API and CLI

```bash
pnpm tsx apps/cli/src/index.ts scenario:validate
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v1/scenarios
curl -XPOST -H "Authorization: Bearer $TOKEN" $BASE/api/v1/scenarios/<id>/source-index
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v1/extensions/catalog
```

- Source-index-preflight e2e + hybrid-source-search/api-source-search integration tests are the crucible.
- Bundled scenario `undp-waste-trade-2025` (China/Germany/Nigeria) is the reference; 7 fixtures under `tests/fixtures/scenarios/` (cotw-2024, motion-matrix, paros-2024, presentation-2024, smoke-paros, substream-2024, undp copy) cover procedure variants. Validate passes on the reference before any run.

## Gotchas

- Source-index build is async (`202`); poll status — assuming synchronous completion flakes.
- Scenario `PUT` with body.id ≠ route id is `400 scenario_id_mismatch`, not silent overwrite.
- Web-search tool needs BOTH env-or-stored key AND `tool_policy.enabled_tool_ids` + `search-provider` config — one without the other silently disables.
