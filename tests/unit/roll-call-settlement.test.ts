import { describe, expect, it } from 'vitest';
import { RollCallService } from '../../packages/application/src/roll-call-service.js';

/** In-memory roll-call repo double: mirrors the real PK (rcr_session_delegate). */
function fakeRollCall() {
  const sessions = new Map<string, { runId: string; instanceId: string | null; status: string }>();
  const responses = new Map<string, { delegate_id: string; attendance_type_id: string }>();
  return {
    createSession(runId: string, instanceId: string | null, _step: string | null) {
      const id = `rc_${runId}_${sessions.size}`;
      sessions.set(id, { runId, instanceId, status: 'open' });
      return id;
    },
    getOpenForRun(runId: string, instanceId: string | null) {
      for (const [id, s] of sessions) {
        if (s.runId === runId && s.instanceId === instanceId && s.status === 'open') return { id };
      }
      return undefined;
    },
    addResponse(sessionId: string, delegateId: string, typeId: string, _step: string) {
      const id = `rcr_${sessionId}_${delegateId}`;
      if (responses.has(id)) throw new Error('UNIQUE constraint failed');
      responses.set(id, { delegate_id: delegateId, attendance_type_id: typeId });
    },
    listResponses(sessionId: string) {
      return [...responses.entries()]
        .filter(([id]) => id.startsWith(`rcr_${sessionId}_`))
        .map(([, r]) => r);
    },
    closeSession() {},
  };
}

function stubStore(types = ['present', 'present_and_voting']) {
  const rollCall = fakeRollCall();
  return {
    rollCall,
    getRun: () => ({ stepSeq: 4 }),
    timelines: { activeBranch: () => null, activeScheduledSession: () => null },
    delegates: () => [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }],
    scenario: () => ({ procedure: { rollCall: { attendanceTypes: types.map((id) => ({ id })) } } }),
  };
}

const answer = (calls: Array<{ name: string; args: Record<string, unknown> }>) => ({
  toolCalls: calls.map((c, i) => ({ id: `c${i}`, name: c.name, arguments: c.args })),
});

describe('roll-call settlement from answers', () => {
  it('records every missing vote so the phase can close', () => {
    const store = stubStore();
    const svc = new RollCallService(store as never);
    const delegates = [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }];
    // d1 already submitted live during the tool loop; d2's answer carries an
    // unexecuted safe/fallback submit; d3 only spoke text, no tool call.
    store.rollCall.createSession('r1', null, 's0');
    const sessId = store.rollCall.getOpenForRun('r1', null)!.id;
    store.rollCall.addResponse(sessId, 'd1', 'present', 's1');
    const answers = [
      answer([]),
      answer([{ name: 'submit_roll_call', args: { attendance_type_id: 'present_and_voting' } }]),
      answer([]),
    ];
    svc.settleFromAnswers('r1', delegates, answers, 's2');
    const got = new Map(store.rollCall.listResponses(sessId).map((r) => [r.delegate_id, r.attendance_type_id]));
    expect(got.get('d1')).toBe('present');
    expect(got.get('d2')).toBe('present_and_voting');
    expect(got.get('d3')).toBe('present');
    expect(svc.canClose('r1', null)).toBe(true);
  });
  it('canClose accepts quorum (majority) instead of full attendance', () => {
    const store = stubStore();
    const svc = new RollCallService(store as never);
    store.rollCall.createSession('r1', null, 's0');
    const sessId = store.rollCall.getOpenForRun('r1', null)!.id;
    // 2 of 3 delegates responded: quorum (simple majority) is present.
    store.rollCall.addResponse(sessId, 'd1', 'present', 's1');
    store.rollCall.addResponse(sessId, 'd2', 'present', 's1');
    expect(svc.canClose('r1', null)).toBe(true);
  });
  it('canClose stays false below quorum', () => {
    const store = stubStore();
    const svc = new RollCallService(store as never);
    store.rollCall.createSession('r1', null, 's0');
    const sessId = store.rollCall.getOpenForRun('r1', null)!.id;
    store.rollCall.addResponse(sessId, 'd1', 'present', 's1');
    expect(svc.canClose('r1', null)).toBe(false);
  });
  it('falls back to a valid type when the answer names an unknown one', () => {
    const store = stubStore(['present_and_voting']);
    const svc = new RollCallService(store as never);
    svc.settleFromAnswers(
      'r1',
      [{ id: 'd1' }],
      [answer([{ name: 'submit_roll_call', args: { attendance_type_id: 'bogus' } }])],
      's2',
    );
    const sessId = store.rollCall.getOpenForRun('r1', null)!.id;
    expect(store.rollCall.listResponses(sessId)[0]!.attendance_type_id).toBe('present_and_voting');
  });
});
