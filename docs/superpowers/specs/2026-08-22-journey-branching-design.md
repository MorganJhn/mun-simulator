# Journey Branching Graph + Stream Reset Design

## Context
- JourneySurface renders only `activeBranchId` sessions linearly plus flat `branches` list. No lane-per-branch, no edges from `parent_branch_id`/`fork_checkpoint_id`. User request: "branching timelines as separate nodes with connected edges based on timeline connection".
- After `rollback(prep checkpoint)` → `continue`, new branch `scheduleCursor=0` should reset conference stream, but `listSteps`/`stream_moments` are `WHERE run_id=?` without lineage, and `workspaceKeys.stream*` lacks `activeBranchId`, so `usePagedWorkspaceStream` window not cleared on branch change — old branch moments persist in merged view.
- Second issue is coupled to first: correct graph and correct stream both require topology-aware, branch-aware data.

## Goals
- Graph accurately depicts branching timelines as separate lanes with connected edges.
- `rollback(prep)` → `continue` shows new branch's `preparation→conference_reset` only (no old conference events), and `journey.branches.length===2` with fork edge.
- Inactive lanes remain inspectable (faded but clickable via `useJourneyNode`).

## Non-Goals
- Full DAG SVG with bezier curves (deferred).
- Changing persistence topology schema.
- New graph library; stay on existing custom `journey-node` styles.

## Approach A — Lanes (chosen)
Group `checkpoints`/`sessions` by `branchId`, sort by `stepSeq`/`ordinal`, render each branch as a horizontal row (`journey-lane`), draw edge from `fork_checkpoint_id` (parent branch node) to child branch's first node. Solid for `active`, dashed/faded for `inactive`. Uses `topology`'s `parent_branch_id`/`fork_checkpoint_id` for edges and `status` for styling.

Alternatives:
- B DAG git-graph: SVG positioned by stepSeq, precise but heavy.
- C Minimal list with badges: no edges, fails requirement.

Tradeoff: A satisfies "separate nodes with connected edges" with minimal CSS and reuses existing styles; B noted as future enhancement.

## Data Flow
- `journey()` returns `branches`, `checkpoints`, `sessions`, `future` (already branch-aware for future filtering).
- Client groups: `lanes = Map<branchId, {branch, nodes: (checkpoint|session)[] sorted}>`. Nodes unified: checkpoint `kind==='preparation'` at root, then per-session checkpoint + session. Order by `stepSeq` for checkpoints, `ordinal` for sessions (they align).
- Edges: `branches.filter(b=>parent_branch_id!==null).map(b=>{from: fork_checkpoint_id, to: lanes.get(b.id)?.nodes[0]?.id, parent: parent_branch_id, child: b.id})`.

## UI Changes
- `apps/web/src/components/workspace/JourneySurface.tsx`: replace `activeSessions` filter with `lanes` map; render `<div class="journey-lanes">` → `<div class="journey-lane" data-branch data-status>` per branch, sorted by `ordinal`. Each lane header `Timeline {ordinal} · {active?'Active':'Preserved'}`. Nodes as `journey-node--checkpoint|session|future` with `is-active`/`is-selected` as before. Edge layer `<div class="journey-edges">` with `<i class="journey-edge" data-parent data-child>` positioned via CSS flex gap + absolute connector (thin line from fork node X to child lane start). Inactive lanes: `opacity: .72`, `border-style: dashed` for future, but `onClick` still sets `selected` and loads `useJourneyNode`.
- `apps/web/src/styles/app-workspace.css`: add `.journey-lanes{display:grid;gap:18px; padding: 34px 42px 48px}` , `.journey-lane{position:relative; display:flex; align-items:center; gap:0;}`, `.journey-lane[data-status="inactive"]{opacity:.72}`, `.journey-edge` etc. Keep existing `.journey-canvas` grid for backward compat or replace.

## Stream / Query Changes
- Persistence: `packages/persistence/src/step-repository.ts:listSteps` → `SELECT ... FROM resolution_steps WHERE run_id=? AND branch_id IN (visible lineage branches)` or `JOIN visibleLineagePredicate`. Keep audit reads untouched; only active projection filtered. Similarly `SqliteStreamMomentRepository` pages are already rebuild-filtered via `eventVisible` + generation flip, but ensure `listSteps` for proceedings also filtered. If stream moments lack branch_id, rely on rebuild filtering; add lineage check in `HarnessApplication::listSteps` to call `visibleLineageOf` and filter.
- App: `packages/application/src/stream-projector.ts` already rebuilds on `lineageHash` change — no change needed, but ensure `syncTo` called before `streamSnapshot` (already).
- Web: `apps/web/src/api/query-keys.ts` — `workspaceKeys.stream`, `streamPage`, `streamAnchor`, `steps`, `events`, `state` include `activeBranchId`: e.g. `stream: (runId, branchId)=>['workspace', runId, branchId, 'stream']`. `apps/web/src/api/workspace-queries.ts:usePagedWorkspaceStream(runId, branchId)` takes `branchId` from `useJourney().data?.activeBranchId`, `useEffect([runId, branchId])` clears `window`/`historical`. Same for `CommitteeWorkspacePage` `pagedStream = usePagedWorkspaceStream(runId, activeBranchId)`.
- Invalidation: `JourneySurface.mutate` already invalidates `['journey', runId]` and `runKeys.run`; add `workspaceFamily(runId, 'stream')` invalidation or rely on query-key branch change (automatic cache miss).

## Verification
- Scripted: create run, `advance` to conference (commit at least one session), `rollback` to prep checkpoint (`kind==='preparation'`), `continue`, then assert `journey.branches.length===2`, `topology` has `parent_branch_id` edge, graph renders two `.journey-lane` with edge, `steps`/`stream` `total` equals new branch's steps (old conference `type==='conference'` not present), `moments` first is `conference_reset` with `first_stream_seq` > fork.
- Manual: click prep node's "Create timeline from here" → branch switches (activeBranchId changes), UI shows new lane active, old lane preserved, conference stream shows reset (no old blocks).

## Risks
- Query-key change busts cache for all workspace streams — acceptable, but ensure `activeBranchId` null handling (prep before any branch).
- `listSteps` lineage filtering must not break diagnostics export (audit) — keep separate audit method if needed.

## Future
- DAG SVG as enhancement when node count >20 or when fork depth >3.

