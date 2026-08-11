# Scenario composition

Conventional MUN defaults are pre-populated. Authors only need to edit departures from those defaults.

## Delegation types

A delegation type is the policy boundary for procedural rights, tool access, budgets, and optional provider-profile selection. Individual delegations cannot receive a one-off tool grant. Assign them to another type instead; this keeps experiments reproducible and comparisons meaningful.

Core presets are:

- `core.delegation.member-state`: ordinary speaking, motion, document, and voting rights;
- `core.delegation.observer`: debate participation without voting, sponsorship, or veto;
- `core.delegation.rapporteur`: record-oriented officer behavior without ordinary voting or document sponsorship.

Create types such as `permanent-member`, `non-state-actor`, or `press-corps` in the scenario builder. Veto is a right, not a committee-wide special case. The substantive-vote policy decides how a negative veto-holder vote affects passage.

## Delegate profiles

`country` remains the stable roster label for compatibility, but `display_name` can describe any real or fictional delegation. `stance`, `behavior_profile`, and `communication_style` are supplied to the delegate as explicit prompt guidance. They are not hidden state and do not bypass tool or procedural enforcement.

## Procedure components

A component instance references an installed primitive. For example, two differently named motions may both use `core.motion.moderated-caucus` with different timing, topic, availability, and precedence settings.

The bundled motion primitives are:

- `core.motion.moderated-caucus`
- `core.motion.unmoderated-caucus`
- `core.motion.consultation-of-whole`
- `core.motion.present-draft-resolution`

Creating a new component does not create executable code. A truly new execution topology—such as a specialized crisis-room sequence—must be installed as a new procedure primitive.

Availability conditions deliberately form a constrained tree rather than a general expression language. Conditions can refer to phases, session kinds, schedule position, prior events, document status, or a delegation right, and can be composed with `all`, `any`, and `not`.

## Source format

The scenario editor writes additive keys alongside the legacy procedure block:

```yaml
delegation_types:
  - id: observer
    name: Observer
    preset_id: core.delegation.observer
    rights:
      procedural_vote: false
      substantive_vote: false

procedure_components:
  - id: short-moderated-caucus
    primitive_id: core.motion.moderated-caucus
    name: Short moderated caucus
    enabled: true
    configuration:
      minTotalSeconds: 120
      maxTotalSeconds: 600
      maxSpeakerSeconds: 45
    availability:
      kind: phase_in
      phases: [motion_window]
    precedence:
      priority: 220
      tie_break: longer_duration
```

Existing schema-version-1 scenarios load unchanged. The loader synthesizes conventional member-state and core-motion components before hashing and snapshotting the scenario.
