/**
 * Participation projection unit tests (corrective revision §5, §11.2): the
 * pure view model maps backend participation windows + controller
 * assignments into ONE human/assisted participation item per required
 * delegate. Agent-controlled delegates never become human rows, and
 * settlement policy never decides human actionability.
 */
import { describe, expect, it } from 'vitest';
import {
  buildParticipationItems,
  isParticipationOutstanding,
  type ControllerAssignmentView,
  type ParticipationWindowView,
} from '../../apps/web/src/view-models/participation.js';

function window(overrides: Partial<ParticipationWindowView> = {}): ParticipationWindowView {
  return {
    id: 'win_1',
    runId: 'run_test',
    kind: 'motion_intent',
    phase: 'motion_window',
    sessionId: null,
    settlementPolicy: 'all_required',
    status: 'open',
    revision: 3,
    requiredDelegateIds: ['del_a'],
    receivedDelegateIds: [],
    openedStepId: 'run_test_step_000013',
    closedStepId: null,
    createdAt: '2026-08-07T02:00:00.000Z',
    updatedAt: '2026-08-07T02:00:00.000Z',
    ...overrides,
  };
}

function assignment(delegateId: string, controllerType: ControllerAssignmentView['controllerType'], status: ControllerAssignmentView['status'] = 'active'): ControllerAssignmentView {
  return {
    id: `assign_${delegateId}`,
    runId: 'run_test',
    delegateId,
    controllerType,
    principalId: controllerType === 'agent' ? null : 'principal_1',
    agentProfileId: controllerType === 'agent' ? 'agent_1' : null,
    activeFromStepSeq: 1,
    activeThroughStepSeq: null,
    status,
  };
}

const DELEGATES = [
  { id: 'del_a', country: 'France' },
  { id: 'del_b', country: 'Germany' },
  { id: 'del_c', country: 'Brazil' },
];

const STEPS = [{ id: 'run_test_step_000013', stepSeq: 13 }];

function project(windows: ParticipationWindowView[], controllers: ControllerAssignmentView[] | undefined = []) {
  return buildParticipationItems({ windows, controllers, steps: STEPS, delegates: DELEGATES });
}

describe('buildParticipationItems (§5.1)', () => {
  it('mixed controller window: only the active human delegate becomes a row', () => {
    // required [A, B, C]; A human, B/C agent — the settlement responder set
    // must NOT create three "human response required" rows.
    const items = project(
      [window({ requiredDelegateIds: ['del_a', 'del_b', 'del_c'] })],
      [assignment('del_a', 'human'), assignment('del_b', 'agent'), assignment('del_c', 'agent')],
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.delegateId).toBe('del_a');
    expect(items[0]!.delegateCountry).toBe('France');
    expect(items[0]!.windowId).toBe('win_1');
    expect(items[0]!.id).toBe('win_1:del_a');
    expect(isParticipationOutstanding(items[0]!)).toBe(true);
  });

  it('only ACTIVE assignments count — ended/scheduled humans are not rows', () => {
    const items = project(
      [window({ requiredDelegateIds: ['del_a', 'del_b'] })],
      [assignment('del_a', 'human', 'ended'), assignment('del_b', 'assisted', 'scheduled')],
    );
    expect(items).toHaveLength(0);
  });

  it('controller data not loaded yet → no rows (the UI stays in its loading state)', () => {
    const items = project([window()], undefined);
    expect(items).toHaveLength(0);
  });

  it('human already responded: item is kept for inspection but not outstanding', () => {
    const items = project(
      [window({ receivedDelegateIds: ['del_a'] })],
      [assignment('del_a', 'human')],
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.responded).toBe(true);
    expect(isParticipationOutstanding(items[0]!)).toBe(false);
  });

  it('two human responders: unique identities, selection resolves the right delegate', () => {
    const items = project(
      [window({ requiredDelegateIds: ['del_a', 'del_b'] })],
      [assignment('del_a', 'human'), assignment('del_b', 'assisted')],
    );
    expect(items).toHaveLength(2);
    expect(new Set(items.map((item) => item.id)).size).toBe(2);
    const b = items.find((item) => item.delegateId === 'del_b')!;
    expect(b.id).toBe('win_1:del_b');
    expect(b.delegateCountry).toBe('Germany');
    // After A responds, exactly one item stays outstanding.
    const afterA = buildParticipationItems({
      windows: [window({ requiredDelegateIds: ['del_a', 'del_b'], receivedDelegateIds: ['del_a'] })],
      controllers: [assignment('del_a', 'human'), assignment('del_b', 'assisted')],
      steps: STEPS,
      delegates: DELEGATES,
    });
    expect(afterA.filter((item) => isParticipationOutstanding(item))).toHaveLength(1);
    expect(isParticipationOutstanding(afterA.find((item) => item.delegateId === 'del_a')!)).toBe(false);
    expect(isParticipationOutstanding(afterA.find((item) => item.delegateId === 'del_b')!)).toBe(true);
  });

  it('settled/expired windows produce no outstanding responses', () => {
    for (const status of ['settled', 'cancelled', 'expired', 'ready_to_settle', 'settling'] as const) {
      const items = project([window({ status })], [assignment('del_a', 'human')]);
      expect(items).toHaveLength(1);
      expect(isParticipationOutstanding(items[0]!)).toBe(false);
    }
  });

  it('settlement policy does not hide human delegates (deadline/chair_closes)', () => {
    for (const policy of ['deadline', 'chair_closes'] as const) {
      const items = project([window({ settlementPolicy: policy })], [assignment('del_a', 'human')]);
      expect(items).toHaveLength(1);
      expect(items[0]!.settlementPolicy).toBe(policy);
      expect(isParticipationOutstanding(items[0]!)).toBe(true);
    }
  });

  it('resolves the opening step from the committed step id', () => {
    const items = project([window()], [assignment('del_a', 'human')]);
    expect(items[0]!.openedStep).toBe(13);
    expect(items[0]!.openedStepId).toBe('run_test_step_000013');
    expect(items[0]!.revision).toBe(3);
    expect(items[0]!.actionKind).toBe('motion_intent');
    expect(items[0]!.form.kind).toBe('motion');
  });
});
