# Scenario Builder Parity Design

## Goal

Bring the existing Scenario Library and Scenario Studio up to date with the simulation's current run configuration. A scenario remains the reusable committee definition. Creating one should begin with useful Model UN defaults, while starting a run should load those defaults, permit explicit pre-run overrides, and require a final informational review before the preparation phase is created.

## Product flow

1. The operator opens **Create scenario** from Runs → Scenario Library.
2. Scenario Studio opens with conventional, agent-adjusted MUN defaults already populated.
3. The operator changes the committee-specific identity, roster, instructions, resources, procedure, and run defaults, then saves the scenario to the existing Scenario Library.
4. The operator starts a run from either **New run** or a Scenario Library row.
5. The run sheet loads the scenario defaults. The operator may override them before the run exists.
6. **Review run** opens a confirmation step containing the effective scenario and run configuration.
7. Only **Start preparation** sends the create-run request. Run configuration and document templates are snapshotted at that point.

There is no separate run-preset library and no persisted draft-run state.

## Scenario data model

Scenario schema version 1 gains an optional `run_defaults` object. Keeping the object optional preserves all existing scenario files and imports. Loading an older scenario supplies the same conventional defaults used for a new scenario.

`run_defaults` contains:

- `document_templates`: template IDs for position paper, working paper, and draft resolution.
- `messaging`: enabled flag, round-robin/all-at-interval mode, and delegate-turn interval.
- `diplomacy`: enabled flag, delegate-turn interval, and delegates per round.
- `limits`: preparation continuations, source reads, research-bank size, notebook size, conference continuations, and speech rate.

Provider endpoint, model, credentials, mock/provider mode, and mock behavior profile remain environment/run-owned. They are not scenario content.

The run-creation resolution order is field-by-field:

1. Explicit pre-run override.
2. Selected scenario default.
3. Application fallback.

The effective document-template IDs are passed through the existing transactional snapshot path. If a saved custom template is no longer available, the pre-run UI replaces it with that document type's built-in template and shows a review warning.

## MUN-oriented defaults

The baseline represents common educational Model UN procedure rather than actual UN procedure:

- Moderated caucus, unmoderated caucus, and draft-resolution presentation enabled.
- Consultation of the whole disabled.
- Points of information enabled.
- Two committee sessions before automatic completion.
- Five-minute fallback moderated caucus with 60-second speeches.
- Moderated caucus bounds of 60–1,200 seconds and 15–180 second speeches.
- Unmoderated caucus bounds of 60–1,500 seconds.
- Three-minute draft presentation, three questions, and 30 seconds per question.
- Private notes enabled in round-robin mode every six delegate turns.
- Backroom diplomacy enabled every eight delegate turns with three delegates.
- Built-in Position Paper, Working Paper, and Draft Resolution templates.
- Current agent runtime budgets: 16 preparation continuations, 12 source reads, 16,000 research-bank characters, 8,000 notebook characters, 8 conference continuations, and 130 words per minute.
- Standard research, record, direct-note, formal-floor, working-session, draft-resolution, and diplomacy tools enabled.
- Consultation-specific and crisis-response tools disabled until those scenario capabilities are enabled.

The scenario title, committee identity, seed, initial three-delegation roster, required background guide, and rules excerpt remain pre-populated. The agenda and substantive source material remain author-owned because no honest general default exists.

## Scenario Studio UI

The existing editor navigation gains one **Run defaults** section rather than separate screens for each new group. It contains four compact blocks:

- Document templates.
- Private notes and backroom diplomacy.
- Agent budgets.
- Capability summary showing how procedure toggles affect required tools.

The Tool Policy section adds the missing backroom-diplomacy and crisis-response tools. Enabling consultation of the whole automatically makes its required tools available; disabling it removes them from the default new-scenario profile without silently removing tools from an existing custom scenario. Crisis tools remain independently selectable.

The inspector adds concise counts for enabled schedules and selected templates. Save validation covers numeric ranges and required template selections in addition to the existing scenario checks.

## Pre-run configuration and confirmation

The current Create Run sheet becomes a two-step local flow:

### Configure

- Scenario selection.
- Execution mode and mock/provider details.
- Seed.
- Document templates.
- Messaging and diplomacy cadence.
- Agent budgets and other advanced overrides.

Selecting a different scenario resets scenario-owned fields to that scenario's defaults. Global provider settings remain unchanged.

### Review

The review step is informational and optimized for mistake detection. It shows:

- Scenario name, committee, agenda, and knowledge cutoff.
- Delegation count and names.
- Enabled motions, points of information, and session limit.
- Selected document templates and versions.
- Messaging and diplomacy cadence.
- Agent budgets.
- Execution mode, model/mock profile, and seed.
- Any fallback or unavailable-template warning.

**Back** returns to configuration without losing edits. **Start preparation** is the only control that calls `POST /api/v1/runs`.

## Backend and compatibility

- Scenario parsing, editor conversion, normalization, validation, and YAML writing all carry `run_defaults`.
- Scenario summaries expose the defaults and key procedure facts needed by the run sheet, avoiding an extra scenario-detail request when a library row starts a run.
- Direct API callers that omit run overrides receive the scenario defaults from the application layer.
- Explicit API fields continue to override scenario defaults.
- Existing scenarios without `run_defaults` load successfully with the baseline defaults.
- Existing saved runs are unaffected because their scenario and run configuration are already snapshotted.

## Error handling

- Invalid scenario defaults fail scenario validation with a field-specific message.
- Missing template selections are replaced by built-in templates in the UI and clearly identified during review.
- If a caller bypasses the UI and supplies an unavailable template, run creation retains the existing validation error rather than silently changing an explicit choice.
- The confirmation step never creates or mutates backend state.

## Verification

- Type-check the workspace.
- Exercise scenario create/edit round trips through the API with the new defaults.
- Verify an old scenario without `run_defaults` still loads and starts with defaults.
- Browser-smoke the Scenario Studio run-default controls and the Configure → Review → Start preparation flow.
- Confirm the final run snapshot contains the reviewed schedules, budgets, and document-template selections.

