# AGENTS.md — working agreements for humans and coding agents

## Two config layers

1. **User layer (UI-tweakable, no code).** Anything an operator can tune in the
   app — scenario builder fields, agent instructions, activity nudge templates
   (`{{variables}}` included), run defaults, tool policy. If a request can be
   satisfied by changing data the UI already edits, do that and do not write code.
2. **Agent layer (structural, needs code).** New components, new tools, new
   prompt variables, new data sources, behavior changes. This is external
   coding-agent work ending in a reviewed commit.

Rule of thumb: needs a code change and is not easily configured through a
settings UI component → agent layer. Wording/data tweak → user layer.

## Self-extension: adding a nudge variable

Nudge templates are freeform text with `{{variable}}` placeholders
(`packages/scenario/src/nudges.ts`). To add a custom variable, in ONE PR:

1. `packages/scenario/src/nudges.ts` — one `NUDGE_VARIABLE_CATALOG` entry
   (name, description, reasons). This is what the builder submenu shows.
2. `packages/application/src/execution/nudge-variables.ts` — one resolver
   case returning a string. Best-effort: missing state yields a neutral
   fallback, never a throw.
3. `tests/unit/nudge-template.test.ts` — stays green automatically: it asserts
   every default template only uses catalogued variables for its reasons.

Renderer: `renderNudgeTemplate` (same file). Unknown `{{names}}` are left
intact so typos stay visible in the prompt instead of silently vanishing.

## Workflow (standing)

- Test-driven; one commit per task; push each task.
- Gate every commit on typecheck + build + unit + targeted integration.
- Per-file integration runs only (2GB box); `vite build` in background.
- Before calling a failure "pre-existing", prove it on a `git stash` baseline.
