# Documents

Working papers through draft resolution: authoring, revisions, sponsorship, presentation and Q&A, templates.

## Sub-features

- documents: `GET /api/v2/runs/:runId/documents[/:id]` (operator_audit scope), revisions list/get, contributions.
- settlement: document-settlement (sponsor/sign thresholds), resolution-planner/reducer, voting-slate journey.
- presentation: `GET .../documents/:id/presentations`, `present_draft_resolution`, `ask/answer_draft_resolution_question`.
- revisions: deterministic revision numbering via `GET .../documents/:documentId/revisions` + `.../revisions/:revision` (branch-head API), and position-paper revisions.
- templates: `/api/v1/document-templates` CRUD + per-run snapshot `GET /api/v1/runs/:runId/document-templates`.

## How to get to it (user POV)

Operator workspace → DocumentWorkspace: document list with status (draft → presented → settled), DocumentInspector (revisions, contributions, sponsors), DocumentPresentationCard + QuestionExchangeCard during presentation, PrintDocumentViewer for print rendering, TemplateManager for templates. Delegates co-author via `set_draft_resolution_role` and present via tools (no delegate web UI).

## Driving it with API and CLI

```bash
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v2/runs/<id>/documents
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v2/runs/<id>/documents/<doc>/revisions
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v2/runs/<id>/documents/<doc>/presentations
pnpm tsx apps/cli/src/index.ts documents:verify
```

- Privacy matrix: operator_audit sees all; delegate_private sees only entitled docs — assert both audiences.
- `revision-c-status` e2e is the crucible for present-then-amend flows.

## Gotchas

- Revision numbers are allocator-issued; concurrent writes serialize — assert no duplicate revision ids after parallel settlement.
- Deleting a template in use does not rewrite the per-run snapshot; new runs pick up the change.
- Presentation history is append-only; re-present creates a new entry, never edits.
