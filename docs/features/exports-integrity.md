# Exports and integrity

Deterministic audit views of committed records plus the verifiers that prove the database, stream, substreams, and documents agree.

## Sub-features

- exports: `POST /api/v1/runs/:runId/exports` (idempotent create), `GET .../exports` (list), `GET .../exports/*` (octet-stream read); `run export` CLI; `schema_version: 2`, secrets redacted.
- integrity: `GET .../integrity`, `db integrity` / `db check <run-id>` CLI (SQLite checks + committed-step continuity).
- verifiers: `verify` (stream projection), `substream:verify`, `documents:verify`; `check:architecture` (structural invariants); e2e `test:e2e:prod`, bundle budget.
- recovery-semantics: failed/cancelled attempts persist as inspectable non-authoritative records — never deleted.

## How to get to it (user POV)

Operator opens RunDetailsSheet → Export: create (audience select), download artifacts, integrity badge. Failed verifiers surface the divergent stepSeq/anchor with a diff hint. CLI: `run export <id>`, `db integrity <id>`, `verify`, `substream:verify`, `documents:verify`.

## Driving it with API and CLI

```bash
curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: e1' \
  $BASE/api/v1/runs/<id>/exports
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v1/runs/<id>/integrity
pnpm tsx apps/cli/src/index.ts run export <run-id>
pnpm tsx apps/cli/src/index.ts db integrity <run-id>
pnpm stream:verify && pnpm substream:verify && pnpm documents:verify
```

- Export-determinism/idempotency/privacy/remediation tests are the crucible: byte-identical re-exports, no secret leakage.
- `stream:verify` runs against a temp copy — safe on a live database.

## Gotchas

- Export POST without key → `400` (nothing minted); rotating keys across retries mints duplicates — reuse the key, list-then-read to confirm.
- Export read is `application/octet-stream` — JSON parsers on the artifact path corrupt binary proof.
- Recovery never deletes attempts; a "clean" history with missing failed attempts is itself an integrity failure.
