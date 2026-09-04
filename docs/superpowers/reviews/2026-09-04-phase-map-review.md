# Phase-rule architecture review — 3 subagents, consolidated

Reviewers: structural (vision), semantic-edges, visual+terminology. Every code-behavior
claim below was re-verified by the parent against source (marked ✓/✗).

## CONSENSUS FLAWS (2+ reviewers, high confidence)

**1. No return path from motions → GSL** (structural #1, semantic #2) ✓ VERDICT: DIAGRAM-ONLY GAP, BUT SPEC/ENGINE DIVERGE
- Diagram: after motion_ballot fails, committee never re-enters GSL.
- Design spec (`docs/superpowers/specs/2026-08-22-roll-call-gsl-design.md:153`) says: "if motion fails: return to gsl (same queue, next approved speaker, not cleared)".
- CODE REALITY: `reduceBallot` failure paths go to next motion (stay motion_ballot) or fallback caucus (session_execution). NO path returns phase to 'gsl' after motions begin. The queue survives (statuses preserved) but the ENGINE never re-enters gsl phase mid-session.
- → This is BOTH a diagram error (omits an edge the spec promises) AND a real engine/spec gap (spec's promise is unimplemented).

**2. roll_call → gsl requires 100% response; MUN requires quorum (simple majority)** (structural #7, semantic #8) ✓ VERIFIED: `roll-call-service.ts:61` `delegates.every(...)` — all must respond. MUN standard: debate opens at quorum, late delegates join in parallel.

**3. note_passing drawn as a blocking exclusive state** (structural #9, semantic #7) — In MUN, note passing is concurrent with floor business, never suspends it. Engine treats it as a phase with saved returnPhase. Presentation issue, not engine bug per se, but the diagram misrepresents.

**4. Fallback caucus opened by Chair without motion/vote** (structural #2, semantic #9) ✓ VERIFIED: `resolution-reducer.ts:58,291` — caucus.fallback / all-fail → session_execution with NO vote shown. Standard MUN: unmoderated caucus requires a motion + 2/3 majority. (Engine models it as scenario fallbackCaucus config — a deliberate design choice, but the diagram should mark it "chair's discretion / house rule" not present it as standard procedure.)

**5. Label pile-up / unreadable clusters** (structural #10, visual #1) — motion_ballot cluster garbled at any zoom; roll_call label overflows box; ~9px label text at Telegram scale.

## VALID SINGLE-REVIEWER FINDINGS (verified)

**6. Threshold presentation** (semantic #1): "spokenCount >= threshold" is the house-configured trigger (modes fixed|percent, chairCanOverride), NOT the standard MUN rule (GSL exhausted / chair's discretion). Diagram should annotate as config default.

**7. Motion ordering label** (semantic #4): misstated. Code ✓: `orderMotions` uses precedence rules FIRST, seeded deterministic draw ONLY for equal-precedence ties (`motions.ts:215-240`). Diagram label "valid motions ordered (seeded)" wrong — should be "descending precedence (seed = tie-break only)".

**8. note_passing returnPhase** (semantic #5): diagram edge says "returns to saved returnPhase" but arrow is hard-drawn to motion_window. ✓ VERIFIED: code DOES return to saved phase (`simulation-engine.ts:712` `state.notePassingReturnPhase??'motion_window'`, saved at :899). Diagram's single static arrow can't express a dynamic target — needs fan-out return edges.

**9. Note intervals during ballots** (semantic #6): engine's exclusion list at :893 excludes preparation/reset/note_passing/session_hold/substantive_voting/run_complete — motion_ballot and gsl ARE interruptible. MUN: notes suspended during voting. Partially a design gap.

**10. Missing standard MUN elements** (structural, single): adjourn/suspend motion, closure of debate (voting entered by operator slate not floor motion — ✓ verified timeline-command-service.ts:83-100), DR introduction/amendment stages, agenda-setting, points/appeals. All are ENGINE SCOPE LIMITS, not diagram errors — but the diagram should say so (legend: "operator-driven stages marked; points/appeals not modeled").

**11. Terminology** (visual #5-10): node/edge names are code-speak. MUN-native renames proposed:
- conference_reset → "Opening of Conference (Call to Order)"
- session_execution → "Committee Session (moderated/unmod caucus, consultation, DR presentation)"
- run_complete → "Adjournment"
- session_hold → "Suspended (between sessions)"
- motion_ballot → "Vote on Motions (procedural)"
- "operator" → "Chair"; gsl → "General Speakers List (GSL)"; slate → "voting order of draft resolutions"

## RENDER DEFECTS (visual #2-4, mechanical)
- Self-loop strokes cross node text (preparation ~716px, roll_call 187px).
- Right-edge labels within 20-30px of canvas edge (Telegram clips).
- No title/legend; large dead zones.

## RECOMMENDED ACTIONS (priority order)
1. Fix engine-vs-spec gap #1 (biggest: either implement motion-fail→gsl return per spec, or update spec to match fallback-caucus behavior).
2. Quorum for roll call (#2) — change `delegates.every` to majority-present (config flag).
3. Re-render diagram: MUN-native labels (#11), fix note_passing representation (#3, #8 fan-out edges), mark fallback caucus as house-rule (#4), annotate threshold as config (#6), fix ordering label (#7), add title/legend, crop padding.
4. Document engine scope limits (#10) in the diagram legend rather than adding states.
