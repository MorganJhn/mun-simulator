# Exports and visibility

`run:export <run-id>` creates a manifest, JSONL audit trace, public transcript,
run summary, research banks, and notebooks. Files use UTF-8, LF endings, and
stable record ordering. A repeated export of unchanged state has identical
content.

Exports carry an audience: `public`, `operator_audit`, or `delegate_private`.

The HTTP export endpoint (`POST /api/v1/runs/:runId/exports`) resolves the
effective audience **once, at the boundary** — a missing field means
`operator_audit`. The no-body form, `{}`, and
`{"audience":"operator_audit"}` are canonicalized to the same command, so
they replay under one `Idempotency-Key` without conflict. `undefined` never
represents an audience downstream (revision 2.0 F).

## Audiences

### public

A public export is **allowlisted**: it contains only public committee facts.
From the table registry it includes:

- public events (public visibility only);
- motions and rulings;
- session lifecycle rows (internal `config_json` / `final_state_json`
  state blobs are stripped);
- public ballots and votes;
- deterministic procedural draws;
- Chair commands;
- participation windows;
- draft-resolution presentation questions/answers;
- public documents and their parent-scoped children (revisions,
  operations, comments, roles, locks, conflicts, workspace links) —
  a child row is exported only when its parent document is public.

It never includes: provider messages, invocations, tool calls, context
telemetry, step attempts, activities, activity trace nodes, runtime
events, resolution steps, procedural snapshots, agent sessions, source
accesses, stream moments, run control, deliberation-room tables (rooms,
memberships, presence, messages, budgets, runtime, scheduler decisions,
wakes, opportunities), private documents, delegate action submissions,
suggestions, controller assignments, direct notes or deliveries, or
principal identities. No per-delegate research banks, conference
notebooks, or session traces are generated. Public run metadata is
sanitized: provider configuration (endpoint, model, reasoning effort,
timeouts, concurrency) is stripped from both the run record and the
summary.

### operator_audit

The full forensic record: every table, plus the per-delegate research
banks, conference notebooks, and provider session traces. Raw provider
wire bodies (`raw_request_json`, `raw_response_json`) are never exported —
only normalized message content and payloads appear, and the
provider_message records and per-delegate session traces are sanitized
before serialization. Secrets, credentials, reusable tokens, and raw
account data stay out.

### delegate_private

Not implemented. `createExports` rejects this audience rather than
emitting a partially correct export.

## Audit trace

The JSONL trace is a deterministic, ordered audit of the whole run. Every
line is `{ schema_version, run_id, record_type, ordinal, data }` with
`schema_version: 2`. Record types (operator audit):

```text
run, scenario_snapshot, delegates, step, event, state_snapshot, session,
invocation, provider_message, context_telemetry, tool_call,
research_revision, notebook_revision, source_access, motion, ballot, vote,
random_draw,
step_attempt, activity, activity_trace_node, runtime_event, stream_moment,
run_control
```

The step_attempt/activity/activity_trace_node/runtime_event/stream_moment/
run_control record types were added in schema version 2 (Phase 9); the
Phase-7 tables (chair commands, delegate messages and deliveries, controller
assignments, participation windows, submissions, suggestions,
draft-resolution questions) and the Phase-4 room tables are exported as
their record types in the audit audience.

### Authoritative marking

Every table-derived record carries an `authoritative` boolean. A cancelled or
abandoned activity, its trace nodes, and the transport records of an
abandoned attempt appear in the audit but are marked `authoritative: false`.
Committed steps, committed events, and committed record_state rows are
`authoritative: true`.

### No secrets

Raw provider wire bodies are never exported; only normalized message content
and payloads appear. The provider_message records and the per-delegate
session traces are sanitized before serialization.

## Transcript

The public transcript contains only committed public proceeding events, in
commit order. Private, system, and internal events never enter it. The web
workspace is omniscient for operators; the export summary reports the counts
of public events, speeches, no-action outcomes, listener batches, procedural
failures, and integrity status.

## Determinism

All exports are generated inside one read transaction (a single committed
database state), ordered by persistence-owned total orders that end in a
unique id or the complete declared composite key, and serialized with
canonical JSON. Repeated exports of the same database are byte-identical
apart from the export id and timestamp, which live in the export metadata
rows, not in the content files.
