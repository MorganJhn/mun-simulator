# Operator Console UI System

## Scope

This system covers the web operator console. It applies to the application
shell, run registry, committee workspace, sheets, dialogs, and inspection
views. It does not change the simulation data model or operator permissions.

## Product direction

The console is a dense desktop application. A fixed tool rail provides global
navigation. A compact top bar identifies the current committee and holds global
commands. The context strip identifies the selected run. Each route owns one
working surface. The interface does not use marketing copy, decorative metric
cards, or generic dashboard layouts.

## Foundations

| Token | Value | Use |
| --- | --- | --- |
| Canvas | `#eef0f2` | Application background |
| Surface | `#ffffff` | Primary working surfaces |
| Raised surface | `#ffffff` | Menus, sheets, and dialogs |
| Ink | `#1d1d1f` | Primary text and the start-run action |
| Muted ink | `#858a93` | Supporting text |
| Accent | `#7057e8` | Selection, focus, and active state |
| Accent soft | `#eeeaff` | Selected rows and secondary emphasis |
| Positive | `#19845b` | Healthy runtime state |
| Warning | `#b87318` | Attention state |
| Critical | `#cf4747` | Failed state |

Use Manrope for interface text. Use IBM Plex Mono for technical data. Use an
8 px spacing rhythm. Use compact controls with a 36 px minimum height. Use
8 px radii for controls, 12 px radii for major frames, and 16 px radii for
overlays. Use one primary accent. Use 120 ms and 180 ms motion. Use tabular
figures for run, step, time, token, and count data.

## Component policy

Use Radix primitives through the local Shadcn-compatible component layer for
menus, tooltips, dialogs, sheets, and other overlay controls. Use Phosphor
icons for the application shell and primary actions. Use SVG country flags for
delegate identity. Keep project wrappers as the single styling boundary. Do
not add page-local overlay implementations.

## Layout rules

- Keep the global rail at 82 px and the top bar at 56 px.
- Keep run context visible below the header.
- Place primary work in the centre. Put inspection and secondary actions at the edge.
- Use tables and lists for records. Do not turn every metric into a card.
- Use a delegate-window grid for preparation monitoring. Each window owns its
  full vertical history and its own scroll position.
- Use one full chronological stream for conference proceedings. Do not collapse
  committed history.
- Use visible labels for destructive or state-changing actions.
- Use icon-only controls for repeat operator actions when a tooltip and an
  accessible name state the action clearly.

## Surface guidance

- Runs: compact operations desk, launch actions, scenario list, and run table.
- Scenario studio: section rail, working canvas, and save-review inspector.
- Preparation: roster, scalable agent-window grid or combined stream, and a
  delegate document/intervention inspector.
- Conference: procedure controls, full proceedings stream, and detail inspector.
- Diagnostics: tabbed record inspection with dense tables and master-detail views.
- Settings: anchored form sections with a narrow local index.

## Accessibility baseline

- All icon-only controls need an accessible name and a tooltip.
- Keyboard focus uses the violet focus token and stays visible on all surfaces.
- Status must use text or an icon in addition to color.
- Reduced-motion mode removes decorative transitions and spinners.

## Governance

Add a shared token only when two routes need it. Add a shared primitive only
when two product surfaces use the same behavior. Keep committee-specific cards,
stream rows, and agent windows local to the workspace. Review new colors,
radii, overlays, and navigation patterns against this file before use.
