# Exports and visibility

`run:export <run-id>` creates a manifest, JSONL audit trace, public transcript,
run summary, research banks, and notebooks. Files use UTF-8, LF endings, and
stable record ordering. A repeated export of unchanged state has identical
content.

Exports carry an audience (`public` or `operator_audit`). A public export
omits the private Phase-7 tables (direct notes, note deliveries, delegate
action submissions, and controller assignments); the audit export includes
them. Both strip provider wire bodies and never include secrets or raw user
accounts.

## Audit trace

The JSONL trace is a deterministic, ordered audit of the whole run. Every
line is `{ schema_version, run_id, record_type, ordinal, data }` with
`schema_version: 2`. Record types:

```text
run, scenario_snapshot, delegates, step, event, state_snapshot, session,
invocation, provider_message, context_telemetry, tool_call,
research_revision, notebook_revision, source_access, motion, ballot, vote,
random_draw,
step_attempt, activity, activity_trace_node, runtime_event, stream_moment,
run_control
```

The step_attempt/activity/activity_trace_node/runtime_event/stream_moment/
run_control record types were added in schema version 2 (Phase 9).

### Authoritative marking

Every table-derived record carries an `authoritative` boolean. A cancelled or
abandoned activity, its trace nodes, and the transport records of an
abandoned attempt appear in the audit but are marked `authoritative: false`.
Committed steps, committed events, and committed record_state rows are
`authoritative: true`.

### No secrets

Raw provider wire bodies (`raw_request_json`, `raw_response_json`) are never
exported; only normalized message content and payloads appear. The
provider_message records and the per-delegate session traces are sanitized
before serialization.

## Transcript

The public transcript contains only committed public proceeding events, in
commit order. Private, system, and internal events never enter it. The web
workspace is omniscient for operators; the export summary reports the counts
of public events, speeches, no-action outcomes, listener batches, procedural
failures, and integrity status.
