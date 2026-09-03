# Multi-surface journeys

Journeys that span several features. Per-surface routes live in the linked files; read those first, then sequence the journey. Baseline preconditions in [the feature-map README](README.md) apply.

## Full committee arc (mock)

Create (runs-lifecycle) → preparation gate (preparation) → roll call open/respond/close → motions + GSL + speeches (conference-procedure) → informal rooms (substreams-cotw) → working paper → draft resolution → presentation + Q&A (documents) → voting-slate journey → export + integrity (exports-integrity). Assert stream anchor advances monotonically and transcript stays ordered end to end (`mock:smoke` covers the spine; `happy_path` profile must complete).

## Provider run (billable)

Same arc with `--mode provider`, explicit probe first (providers-settings warns). Non-deterministic text: assert phase transitions, stepSeq continuity, and export schema — never exact wording. Never run the full arc in automation without approval.

## Human-in-the-loop takeover

Mid-conference, switch a delegate to `human` (chair-controls), submit its speech via opportunity submission (delegate-access), switch back to `agent`. Queue position, GSL slot, and room membership survive; the stream shows one continuous delegate voice.

## Pause, failure, and recovery

Pause mid-auto (runs-lifecycle) → inject fault (`fault_injection` profile or provider cancel) → resume. Failed/cancelled attempts persist inspectably; committed-step continuity holds (`db integrity` + all three verifiers green). Lease-loss aborts exactly once — assert neither dropped nor duplicated human-role turns.

## Auth-boundary sweep

Run the auth matrix as one pass: delegate A sending as delegate B (`403`), anonymous on everything but `/health` (`403`), operator bearer on delegate-class reads (passes). Then the audience matrix: transcript endpoint (public rows, operator-gated) vs operator_audit stream, delegate_private vs operator_audit docs/notes/rooms. One leak fails the sweep. No full-arc e2e exists; the spine is covered piecemeal.
