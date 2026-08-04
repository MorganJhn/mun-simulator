# MUN Simulation — ChatGPT Discussion Handoff

Use this file as the complete context for a discussion-only ChatGPT session. Do not start code, choose a stack, design screens, or produce an implementation plan. First polish the base concept and approve its parts one by one.

## Product goal

Build a topic-agnostic, publishable simulation harness where LLMs role-play natural Model UN delegates in a conference. It must work with BYOK and user-defined topics, delegations, rulesets, providers, models, resources, and session settings.

The product is not one fixed MUN simulation. It provides the harness for many simulations.

## Core premise

The project takes inspiration from AI Village-style multi-agent environments. A simulation engine runs the conference. LLM delegates interact as if they are human delegates. The system must support procedure, debate, diplomacy, resolution drafting, voting, and post-run analysis.

The core design rule is **no meta-gaming**:

- Delegates act in first person as delegates.
- Delegates do not know about the simulation harness, hidden engine state, hidden scores, token counts, model names, or evaluation metrics.
- The engine keeps orchestration and evaluation data outside delegate context.
- Delegates may know parliamentary rules because real MUN delegates study and use them.
- The system audits transcripts after a run for meta-gaming. The audit affects the run report only. It never feeds the delegate during the session.

## Approved decisions

1. **Fidelity:** Hybrid. A procedural rules engine enforces conference structure. LLMs retain agency within that structure.
2. **Social layer:** Full. The simulation includes relationships and corridor diplomacy between delegates.
3. **Initial scale:** Ten delegates.
4. **LLM access:** BYOK. Use an OpenAI-compatible provider abstraction and allow a keyless mock mode. Never put keys in the repository.
5. **Scope:** Topic-agnostic and publishable. Users supply the agenda and other session inputs.
6. **Persona principle:** Two layers. A stable country/entity profile exists, while a session-specific stance develops from the given topic and allowed materials. Do not inject hidden "instructions from capital" as an engine-authored objective.
7. **Speech limits:** Diegetic. The delegate hears an in-world limit such as "a 90-second speaking limit." The engine converts this to its enforcement mechanism privately. Do not expose word or token budgets to the delegate.
8. **Parliamentary actions:** Tool calls represent in-world actions. Core examples: `give_speech`, `raise_motion`, `point_of_information`, `yield_to`, and `send_message`. No JSON or orchestration scaffolding should leak into the delegate frame.
9. **Product framing correction:** This is a configurable harness. The base concept must not require one research model or one tool-access policy. App design and implementation stay deferred until the concept is complete.

## Current concept: configurable delegate capabilities

Separate these four concerns:

1. **Persona** — who the delegate is: country or entity context, diplomatic style, and stable traits.
2. **Capabilities** — what the delegate may do: web search, document retrieval, private notes, private messaging, and parliamentary actions.
3. **Session resources** — what material exists: committee guide, rules, source packs, country documents, public conference documents, and drafts.
4. **Information boundary** — what each delegate can see at each phase. A delegate sees only material allowed by the session configuration.

Research and tool access must be configurable by phase. A session could allow a pre-conference research phase and disable web search once the conference starts. Another session may use a fixed cited source pack, or permit different tools. The harness must define the interface and the information boundaries, but must not prescribe one policy.

When a research phase exists, each delegate can compile a private research bank from its allowed sources. During a conference, it may use that bank plus allowed shared events and documents. The engine may retain source data for later auditing. Other delegates do not automatically see the private bank.

## Important clarification

The purpose is to give LLM delegates access to the same *types* of resources a human MUN delegate would have, adjusted for an LLM interface. The engine must not precompute political orders, concessions, priorities, relationship scores, or strategic goals and present them as private government instructions. Delegates form and revise positions from their persona, permitted materials, and in-world events.

## Not approved yet

These are ideas only. Do not treat them as settled.

- The final persona section layout.
- The exact research-bank schema.
- Which capability profiles ship as defaults.
- Whether sessions permit live web research, fixed source packs, or both.
- Whether delegates can conduct research autonomously, or need a user-provided research brief or approval stage.
- How memory works and when delegates summarize notes.
- Corridor-diplomacy timing, pairing, and limits.
- Relationship representation: narrative journal, engine-side affinity state, or both.
- The chair design: procedural, LLM, or hybrid.
- The debate engine state machine.
- Resolution drafting, sponsorship, amendments, and voting.
- Output artifacts, observability, determinism, and cost controls.

## Earlier architecture direction (not approved)

One proposed path, called **P2 — Natural delegates**, included structured personas, delegate-owned diegetic notes, reactive floor turns plus scheduled corridor ticks, a narrative relationship journal plus private engine affinity state, model-per-delegate and role tiers, and a hybrid chair. It fits the approved goals, but it remains a recommendation, not a decision.

## Discussion state

The discussion started the **persona format** aspect. A first proposal used these sections:

1. Identity.
2. Instructions from capital.
3. Relationships.
4. Current situation.
5. Conduct.

The user rejected "instructions from capital" as an engine-authored source of objectives. The discussion then moved toward a research-based stance, but the user corrected the scope again: resource and tool access must stay configurable because this is a general-purpose harness.

Therefore, continue with persona design while keeping capabilities and session resources separate.

## Recommended next question

Ask and resolve this question first:

> What belongs inside the stable persona, and what must the delegate derive only from session resources and allowed research?

A useful starting split is:

- **Stable persona:** represented country/entity, role, communication style, diplomatic norms, and durable public context.
- **Derived session state:** topic position, claims, proposed solutions, negotiating priorities, and current strategy.
- **Capability/session configuration:** available tools, allowed sources, and phase-specific access.

Do not assume this split is final. Discuss it with the user and lock it only after explicit approval.

## Conversation style requirements

- Keep the discussion focused on concept and specifications.
- Explain tradeoffs before requesting a decision.
- Do not treat a proposal as approved unless the user explicitly approves it.
- Keep implementation, app design, and coding work deferred.

