# Phase diagram re-review — 4 subagents, 2026-09-04 22:00–22:15 (deleg_789c2ed8)

Targets: `/tmp/phase-map.mmd` + `/home/ubuntu/phase-map.png` (post-b9545d8/c119757 render).
Reviewer 4 = code verification against HEAD. Every code claim below re-verified by the
parent (repro script + greps) before acting.

## Code verification (46 elements): 38 matches / 3 wrong / 5 divergent

### WRONG (diagram lied about code)
1. `motion_validation --> gsl "none valid"` — code opens the **fallback MODERATED
   caucus** into session_execution (`resolution-reducer.ts:56-59`); NEXT has no
   mv→gsl. **Fixed in diagram** → `mv --> session_execution: none valid - Chair opens
   default moderated caucus`.
2. `session_execution --> gsl "resume speakers list"` — closure routes to
   **motion_window** (`session-registry.ts:124-140`) or session_hold. **Fixed** →
   `se --> motion_window: session closed - floor reopens for motions`.
3. GSL note "2/3-majority" — no 2/3 threshold exists anywhere; ballots are simple
   majority (`procedure.ts:3`, `resolution-reducer.ts:266`); fallback is moderated,
   not unmoderated. **Fixed** → simple-majority motion.

### DIVERGENT (most important first)
4. **`motion_ballot --> gsl` was UNREACHABLE — real bug in b9545d8, fixed `db8ae71`:**
   reduceBallot returns 'gsl' correctly, but `NEXT['motion_ballot']` (initial commit
   `866f4cd`) lacked 'gsl' → `assertTransition` throws "Illegal phase transition:
   motion_ballot -> gsl" (reproduced by execution before fix; e2e missed it because it
   simulates resume by poking the DB). One-line fix in `packages/domain/src/procedure.ts:45`.
5. `motion_window --> motion_validation` fires after EVERY collection round, not only
   "no further motions" — **label fixed** to "motion collection round complete".
6. note_passing is an exclusive interrupting phase (returnPhase), not a "concurrent
   overlay" — **label fixed**.
7. Ballot note "no veto" — veto belongs to substantive voting only
   (`simulation-engine.ts:866-867`). **Note fixed** to simple majority + out-of-order
   ruling.
8. preparation edge trigger is all-delegates-settled, not "research sources locked"
   (no lock mechanism in code) — **label fixed**.

### Correct after b9545d8/c119757 (spot list)
Quorum simple majority (`roll-call-service.ts:54-65`), resume wiring
(gslResumedFromMotions + hasApprovedUnspoken), threshold percent/fixed, no-signups-twice,
seed only breaks ties inside deterministic_draw groups, precedence = priority desc with
submission-order/longer-duration tie-break, veto in substantive voting only, adjourn via
timeline complete or chair command, slate requires holdReason awaiting_voting_slate.

## Visual (SVG-geometry + OCR review; vision_analyze still unavailable on this box)
- Previous render's roll_call overflow and self-loops-crossing-text: **FIXED** (0
  overflowing labels of 58; loops clear node text ≥20px; no edge crosses a node box).
- Remaining: motion_ballot self-loop label prints on top of the pass-branch label
  (~11,000 px² overlap — the critical fails/passes branch is still hard to read; high);
  3 return arrowheads converge on one 5px stretch of GSL's border (high); label
  pile-ups around GSL and preparation self-loop (medium); note_passing 5-curve fan
  sub-6px gaps (medium); 2 detached notes; minor label corner overlaps (low).

## Semantic vs MUN ruleset (NMUN/HMUN) — still-open engine-scope divergences
(These are engine scope decisions, not diagram errors; documented, not "fixed".)
1. No agenda-setting state between roll call and GSL.
2. Voting/suspension/adjournment are Chair-discretion, not 2/3-majority delegate
   motions (closure-of-debate motion unmodeled).
3. No amendment flow before draft-resolution voting.
4. No points of order/privilege/inquiry or appeals.
5. Threshold gate on the motion floor is engine scheduling, not MUN procedure
   (labeled as house rule in the diagram).
6. Quorum failure has no branch (Chair postpone/suspend path unmodeled).
7. Each session re-enters conference_reset instead of a fresh roll call.

## Actions taken
- `db8ae71` — NEXT['motion_ballot'] += 'gsl' (the real engine bug).
- `/tmp/phase-map.mmd` corrected on all wrong/divergent label claims; re-rendered
  1568×1874 → `/home/ubuntu/phase-map.png`.
- Gates: typecheck 16 = baseline; reducers/procedure/roll-call units 54/54; e2e 5/5;
  mock-run integration same 5 pre-existing failures as stash baseline; API restarted
  (health 200).
