import { describe, expect, it } from 'vitest';
import { sweepSoloRooms } from '../../packages/application/src/sessions/unmoderated-caucus.js';

/** §C4 backroom convergence: solo-room sweep — at cycle settlement a room
 * whose ONLY active occupant is one delegate gets that delegate kicked
 * (membership leave + presence clear) and the room idled. User spec §5:
 * "close empty rooms, auto-kick delegates stuck/refusing to leave solo
 * rooms". */

type Member = { delegateId: string; status: string };

function ctx(rooms: Array<{ id: string; status: string; members: Member[] }>) {
  const memberships = new Map<string, Member[]>();
  for (const room of rooms) memberships.set(room.id, room.members);
  return memberships;
}

describe('sweepSoloRooms', () => {
  const stepSeq = 41;
  const runId = 'run_x';

  it('kicks the solo occupant and idles the room', () => {
    const sweep = sweepSoloRooms({
      runId,
      stepSeq,
      memberships: ctx([{ id: 'room_solo', status: 'active', members: [{ delegateId: 'd1', status: 'active' }] }]),
      roomStatuses: new Map([['room_solo', 'active']]),
    });
    expect(sweep.roomMembershipChanges).toEqual([{ roomId: 'room_solo', delegateId: 'd1', action: 'leave', stepSeq }]);
    expect(sweep.roomPresenceChanges).toEqual([{ runId, delegateId: 'd1', activeRoomId: null, enteredAtRoomSeq: null, stepSeq }]);
    expect(sweep.roomStatusChanges).toEqual([{ roomId: 'room_solo', status: 'idle_for_cycle', closedStepSeq: null, idleCycles: 1 }]);
  });

  it('leaves multi-member rooms, closed/dormant rooms, and guests-only splits alone', () => {
    const sweep = sweepSoloRooms({
      runId,
      stepSeq,
      memberships: ctx([
        { id: 'room_multi', status: 'active', members: [{ delegateId: 'd1', status: 'active' }, { delegateId: 'd2', status: 'active' }] },
        { id: 'room_dead', status: 'dormant', members: [{ delegateId: 'd3', status: 'active' }] },
        { id: 'room_left', status: 'active', members: [{ delegateId: 'd4', status: 'left' }] },
      ]),
      roomStatuses: new Map([['room_multi', 'active'], ['room_dead', 'dormant'], ['room_left', 'active']]),
    });
    expect(sweep.roomMembershipChanges).toEqual([]);
    expect(sweep.roomPresenceChanges).toEqual([]);
    expect(sweep.roomStatusChanges).toEqual([]);
  });
});
