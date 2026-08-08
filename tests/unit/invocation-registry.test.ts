/**
 * Phase 6 §11.5: InvocationRegistry drift guards.
 *
 * The registry is the ONE owner of the per-reason invocation contract; the
 * exposed tools, terminal tools, participation windows, and prompt
 * obligations derive from it. These guards iterate every reason and pin the
 * cross-references that used to live in hand-maintained tables.
 */
import { describe, expect, it } from 'vitest';
import { TOOL_NAMES, type InvocationReason } from '../../packages/contracts/src/index.js';
import {
  INVOCATIONS,
  invocationSpec,
  isMandatoryInvocation,
  reasonForActivityType,
  terminalToolForReason,
  toolsFor,
  windowKindForReason,
} from '../../packages/domain/src/invocation-registry.js';

const REASONS = Object.keys(INVOCATIONS) as InvocationReason[];

/** The canonical terminal tool each participation window kind resolves to
 * (window.kind is not authority; the reason is). */
const WINDOW_TERMINAL: Record<string, string[]> = {
  motion_intent: ['raise_motion'],
  procedural_vote: ['cast_vote'],
  floor_request: ['request_floor', 'request_cotw_floor'],
  recognized_speech: ['give_speech', 'give_cotw_speech'],
  substream_room_turn: ['submit_room_turn'],
  presentation_question: ['ask_draft_resolution_question'],
  presentation_answer: ['answer_draft_resolution_question'],
};

describe('InvocationRegistry drift guards (§11.5)', () => {
  it('every InvocationReason has a registry entry', () => {
    expect(REASONS.length).toBeGreaterThan(0);
    for (const reason of REASONS) {
      expect(invocationSpec(reason).reason).toBe(reason);
    }
  });

  it('every exposed tool is a real TOOL_NAMES member and the primary terminal is exposed', () => {
    for (const reason of REASONS) {
      const spec = invocationSpec(reason);
      for (const tool of spec.tools) {
        expect(TOOL_NAMES.includes(tool), `${reason} exposes unknown tool ${tool}`).toBe(true);
      }
      if (spec.primaryTerminalTool !== null) {
        expect(spec.tools.includes(spec.primaryTerminalTool), `${reason} primary terminal ${spec.primaryTerminalTool} not exposed`).toBe(true);
        expect(TOOL_NAMES.includes(spec.primaryTerminalTool)).toBe(true);
      }
    }
  });

  it('a participation window kind resolves to the canonical terminal for its reason', () => {
    for (const reason of REASONS) {
      const spec = invocationSpec(reason);
      const kind = windowKindForReason(reason);
      if (kind === null) {
        expect(spec.participationKind).toBeNull();
        continue;
      }
      expect(spec.primaryTerminalTool).not.toBeNull();
      expect(WINDOW_TERMINAL[kind]).toContain(spec.primaryTerminalTool);
    }
  });

  it('mandatory obligations cannot decline unless explicitly allowed as an acknowledgement', () => {
    for (const reason of REASONS) {
      const spec = invocationSpec(reason);
      expect(isMandatoryInvocation(reason)).toBe(spec.mandatory);
      if (spec.mandatory && spec.primaryTerminalTool === 'end_turn') {
        // A mandatory end_turn obligation is an explicit acknowledgement
        // (listening barriers) — it must be marked as an allowed decline,
        // never a silent default.
        expect(spec.allowNoAction, `${reason} must explicitly allow the acknowledgement`).toBe(true);
      }
      if (spec.mandatory && spec.primaryTerminalTool !== 'end_turn') {
        expect(spec.allowNoAction, `${reason} is mandatory and must not decline`).toBe(false);
      }
    }
  });

  it('the activityType reverse mapping is unique and consistent with the planner', () => {
    // Every claimed activity type maps to exactly one reason (a duplicate
    // claim fails the registry at module load — this just proves the map
    // is populated for every primary and alias).
    for (const reason of REASONS) {
      const spec = invocationSpec(reason);
      if (spec.activityType !== null) {
        expect(reasonForActivityType(spec.activityType)).toBe(reason);
      }
      for (const alias of spec.activityTypes ?? []) {
        expect(reasonForActivityType(alias)).toBe(reason);
      }
    }
  });

  it('derived helpers agree with the registry', () => {
    for (const reason of REASONS) {
      const spec = invocationSpec(reason);
      expect(toolsFor(reason)).toEqual(spec.pointGated === true ? [] : [...spec.tools]);
      expect(terminalToolForReason(reason)).toBe(spec.primaryTerminalTool);
      expect(windowKindForReason(reason)).toBe(spec.participationKind);
    }
    // Point-class reasons are gated behind pointsEnabled.
    for (const reason of ['formal_point', 'answer_directed_point'] as const) {
      expect(toolsFor(reason, false)).toEqual([]);
      expect(toolsFor(reason, true).length).toBeGreaterThan(0);
    }
  });
});
