# MUN simulator feature map

Behavior-level inventory of the MUN agent simulation harness (operator-first committee simulator). Agents use this map to decide what to drive and what evidence counts. Humans use it as the regression checklist.

Mirrors [verify-atlas features README](https://github.com/poteto/verification-skill-example/blob/main/.cursor/skills/verify-atlas/references/features/README.md): one file per area, shared conventions here, multi-surface journeys in a single file at the end.

## Baseline preconditions

- API at `127.0.0.1:4310` (`pnpm dev:api` sets `MUN_OPERATOR_TOKEN=dev-operator-token`); web via `pnpm dev:web` (`:4311`). Snippets below use `export TOKEN=dev-operator-token BASE=http://127.0.0.1:4310` as shorthand — the bearer value is what matters.
- Operator-first auth: `GET /health` is the only anonymous route. Every other surface needs operator bearer or authenticated delegate token; browser app fails closed without operator auth.
- Deterministic mock mode for automation: `--mode mock --profile happy_path|no_action|fault_injection --seed <seed>`. Provider runs are billable and non-deterministic.
- SQLite is authoritative; stream projection is a derived view. Never assert provenance by parsing ids — use the typed activity/trace API.
- Operator-class POST mutations require `Idempotency-Key` == `body.commandId` (missing → `400`, hash mismatch on replay → `409`). Delegate GSL/roll-call POSTs carry no key (fenced on stepSeq/phase/session); delegate opportunity submissions DO require one.
- SSE/live paths are non-deterministic. Wait on observable end states (run status, stepSeq, stream anchor), not timing.
- Exports are deterministic audit views (`schema_version: 2`); secrets are redacted via `redactProviderAudit`.
- Web components live under `apps/web/src/components/` (`workspace/`, `scenario/` subdirs); queries in `apps/web/src/api/`.
- Scenario ids: `undp-waste-trade-2025` ships in `./scenarios`; fixtures (`paros-2024`, …) live in `tests/fixtures/scenarios/` and need `MUN_SCENARIO_ROOT=tests/fixtures/scenarios`.

## Quickstart (mock, free)

```bash
export TOKEN=dev-operator-token BASE=http://127.0.0.1:4310
pnpm dev:api # :4310, in background
pnpm tsx apps/cli/src/index.ts run create --scenario undp-waste-trade-2025 --mode mock --profile happy_path --seed local-seed # → run id
pnpm tsx apps/cli/src/index.ts run auto <run-id>
pnpm tsx apps/cli/src/index.ts run export <run-id>
```

## Caller and audience matrix

| Caller | Sees |
|---|---|
| Anonymous | `GET /health` only; everything else `403` |
| Operator bearer | Everything: operator_audit stream, transcript endpoint (public rows), all docs/notes/rooms, all delegate state |
| Delegate grant (+ `X-MUN-Delegate`) | Entitled docs/rooms/notes, own procedural view; writes fenced on stepSeq/phase/session |
| Exports | Redacted deterministic views (`schema_version: 2`), no secrets |

## Proof and skip reporting

For a fix or feature, the relevant feature file defines the coverage set. When a change spans preparation → conference → resolution → export, also read `multi-surface-journeys.md`.

- Exercise every reachable entry point, role (operator vs delegate), gated variant (mock vs provider), and the success, cancel, error, empty, and persistence paths the change can affect.
- Record the action and the final observable state (HTTP status + body, run status, stepSeq, stream anchor).
- Mocks count only behind the same production boundary an unavailable provider would use. They do not count when they skip the runtime event spine, persistence, or the tool path under test.
- When a path is unreachable, name it, say whether operator auth, provider key, entitlement, or native driver blocks it, and cover the closest real path that remains.

## Full sweep

Walk this map top to bottom for a broad regression. Finish with `multi-surface-journeys.md`. Keep new entries behavior-level, grounded in routes or visible state, and short enough to run without reading source.

## Runs & lifecycle

- [runs-lifecycle](runs-lifecycle.md): Create/list/get runs, run control (pause/resume/stop/step/auto/boundary), journey continue/complete/rollback/voting-slate.

## Preparation phase

- [preparation](preparation.md): Prep overview/feed/commands, research bank, position papers, readiness gate.

## Conference procedure

- [conference-procedure](conference-procedure.md): Motions, GSL request/approve/speak, roll call, points, speeches, participation windows.
- [chair-controls](chair-controls.md): Chair commands/capabilities, controller assignment (agent/human/assisted), delegate guidance.
- [substreams-cotw](substreams-cotw.md): Substream lobby/rooms/messages, COTW floor and speeches, informal sessions.

## Documents & diplomacy

- [documents](documents.md): Working papers, draft resolution, revisions, contributions, presentation and Q&A, templates.
- [diplomacy-notes](diplomacy-notes.md): Direct notes, bloc channels, crisis updates and responses.

## Observability

- [stream-live](stream-live.md): Stream snapshot/updates/anchor, SSE live + ticket, transcript, activities/traces/steps, public vs operator_audit. Diagnostics UI (`#diagnostics`: State/Context/Calls/Integrity tabs) and the command palette are covered there too.

## Access, providers, scenarios

- [delegate-access](delegate-access.md): Delegate auth tokens, procedural view, opportunity submissions.
- [providers-settings](providers-settings.md): Provider list/credentials/models/refresh, explicit probes (billable), custom-openai, runtime settings, web-search keys.
- [scenarios-templates](scenarios-templates.md): Scenario CRUD/editor/validate, source-index build/preflight, document templates, extension catalog.

## Audit & verification

- [exports-integrity](exports-integrity.md): Exports create/list/read, integrity check, stream/substream/documents verifiers.

## Multi-surface journeys

- [multi-surface-journeys](multi-surface-journeys.md): Full committee arc, mock vs provider, human-in-the-loop, failure and recovery.

## Mobile UI contract

- Shell: `apps/web/src/components/MobileShell.tsx` (top status bar + 4 bottom tabs + More action-sheet) + `apps/web/src/styles/mobile.css` (the ONLY mobile stylesheet) + `apps/web/src/lib/useIsMobile.ts` (mount query: `(max-width: 640px), (max-height: 500px)` — narrow OR short viewports; ≤500px height also compacts to icon-only tabs).
- Parity rule: every desktop page renders inside MobileShell with the SAME components and props (`pageContent` in `App.tsx`) — no `*Mobile.tsx` content forks. Section nav uses the reusable `MobileSectionPicker` (native select), never a copy.
- CSS rule: all mobile rules scope under `.mobile-shell` (portalled sheets via `body:has(.mobile-shell)`); switcher/tab rows WRAP, never horizontal-scroll — `tests/e2e/mobile-shell.spec.ts` asserts strict zero overflow (`scrollWidth <= innerWidth`, empty overflowers) per task leg. Exception: the prep commandbar keeps one horizontal control row on mobile.
- Full-screen sheets under the shell (create/details/TemplateManager/palette/dialogs) must exclude `body[data-mobile-more='open']` so the More bottom-sheet keeps its docked geometry.
- New desktop UI must render in the shell at 390x844 with no h-scroll and ≥44px targets; extend `mobile-shell.spec.ts`.
- Known gap: conference-phase e2e is unreachable on the 2CPU/2G box (app snapshot stalls; annotated `CONFERENCE_UNREACHABLE` in the spec) — conference mobile CSS is written against code shapes, reprove on a faster box.

## Entry contract

Every feature file uses the same four H2s:

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with API and CLI`
4. `Gotchas`
