# Scenarios and templates

Declarative committee definitions, source corpus indexing, document templates, and trusted extensions.

## Sub-features

- scenarios: `GET /api/v1/scenarios`, `GET .../:id`, `POST ...` (create draft), `PUT .../:id` (update; id-mismatch `400`); `pnpm scenario:validate`.
- scenario-editor: web editor (newScenarioDraft/normalize), delegation types + rights, tool_policy, phases, corpus/delegates.
- activity-nudges: scenario builder 'Activity nudges' section — per-invocation-reason freeform templates with `{{variables}}` (see conference-procedure.md); stored as `prompts.nudges` in the scenario YAML.
- source-index: `GET|POST /api/v1/scenarios/:id/source-index` (build is `202` async), preflight dialog, hybrid/embedding search config, `GET /api/v1/source-search/config`.
- doc-templates: `/api/v1/document-templates` CRUD (see documents.md for per-run snapshots).
- extensions: `GET /api/v1/extensions/catalog` (server-installed tools/providers), extension isolation + read-tool execution.

## How to get to it (user POV)

Operator opens Scenarios (`#scenarios`, SCENARIO STUDIO): draft title input, Unsaved changes badge, Export, Create scenario (disabled until brief valid) with 'N items to fix' badge; 9-section config nav (Committee brief, Delegations, Agent instructions, Activity nudges, Resource library, Rules of procedure, Conference schedule, Run defaults, Tool policy). Committee brief: title/id/committee/short/cutoff/seed/agenda inputs (empty agenda blocks creation). Delegations: Add delegation / Add type; type cards (Member state 11 rights, Observer, Rapporteur) with FLOOR / DOCUMENTS / VOTING / OFFICERS right toggles; roster rows (name/display/type/fictional/stance/style + Remove). Agent instructions: 4 phase-scoped textareas. Activity nudges: one template box per invocation reason (24) with click-to-insert `{{variable}}` chips and reset-to-default; blank = harness default. Resource library: Add resource + cards + editor (ID, type, title, publisher, origin radio, URL, dates, text). Rules of procedure: Add component + primitive picker; motion cards with ON toggles + editor (name, stable ID, priority, tie-break, parameters, availability); roll-call attendance table + Add type; GSL panel (percent/fixed, counts, seconds, chair override). Conference schedule: Add session + session cards (stable ID, block limit, objectives, milestones incl. DR deadline/presentation, vote, custom; start/end rules); DR governance (max active, min sponsors, signatory rule, clause minima). Run defaults: 3 snapshotted template selects; cadence toggles + intervals; per-delegate budget numbers; resilience numbers. Tool policy: 26 built-in actions in 8 groups with enable/disable + extension cards (Web search limits). Outline counts + SAVE REVIEW panel (snapshot note). CLI: `scenario list`, `scenario:validate` gate before runs. (No scenario-list empty state — the library lives on `#runs`.)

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
