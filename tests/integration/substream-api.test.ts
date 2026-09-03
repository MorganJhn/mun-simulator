/**
 * Step 4A §C — v2 substream API + human action/submission path.
 *
 * Builds the API app + service against a completed scripted substream-2024
 * run and exercises the contract surface:
 *  - the delegate lobby hides invite_only rooms; the operator lobby lists all;
 *  - an active member delegate sees room messages, a non-member sees none;
 *  - applyAction request_to_join creates a pending join_requested membership
 *    through the shared commitRoomEffects machinery;
 *  - submitTurn flips a fresh open opportunity to 'submitted' (row created
 *    directly via SQL on the completed run — all scripted opportunities are
 *    consumed at completion), and a repeated POST with the same
 *    Idempotency-Key replays the first result.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication, SubstreamService } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'substream-api-test-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;
const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

/** The scripted substream-2024 mock run recipe shared by the CLI and tests. */
function substreamScripting(): Record<number, { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }> {
  return Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      index + 1,
      { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 },
    ]),
  );
}

async function completedRun(): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-substream-api-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({
    scenarioId: 'substream-2024',
    mode: 'mock',
    mockProfile: 'happy_path',
    seed: 'substream-e2e',
    mockScripting: { motionByRosterPosition: substreamScripting() },
  });
  let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  let guard = 0;
  while (done.status !== 'completed') {
    done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    if (++guard > 900) throw new Error('run did not complete');
  }
  return { store, app, runId: run.id };
}

describe('substream v2 API (§C)', () => {
  it('the delegate lobby hides invite_only rooms; the operator lobby lists all', async () => {
    const { store, app, runId } = await completedRun();
    const server = buildServer(app);
    try {
      // Anonymous: the delegate-class lobby rejects unauthenticated callers.
      const anonymous = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams` });
      expect(anonymous.statusCode).toBe(403);
      const anonymousError: { error: { code: string } } = (anonymous.json());
      expect(anonymousError.error.code).toBe('principal_required');

      // A granted delegate principal sees the committee-facing lobby: every
      // discoverable room, never an invite_only room.
      const lobbyDelegate = store.delegates(runId)[0]!.id;
      app.assignDelegateController(runId, lobbyDelegate, 'human', 'principal-lobby');
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-lobby': 'secret-lobby' });
      const delegateLobby = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams`, headers: { 'x-mun-delegate': lobbyDelegate, authorization: 'Bearer secret-lobby' } });
      expect(delegateLobby.statusCode).toBe(200);
      const delegateRooms: Array<{ id: string; access: string }> = (delegateLobby.json()).rooms;
      expect(delegateRooms.length).toBeGreaterThanOrEqual(2);
      expect(delegateRooms.every((room) => room.access !== 'invite_only')).toBe(true);

      const operatorLobby = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams`, headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(operatorLobby.statusCode).toBe(200);
      const operatorRooms: Array<{ id: string; access: string }> = (operatorLobby.json()).rooms;
      expect(operatorRooms.length).toBe(store.roomRows(runId).length);
      expect(operatorRooms.some((room) => room.access === 'invite_only')).toBe(true);
    } finally {
      await server.close();
      store.close();
    }
  });

  it('member delegate sees messages; a non-member sees none; grants gate the represented delegate', async () => {
    const { store, app, runId } = await completedRun();
    const server = buildServer(app);
    try {
      const room = store.roomRows(runId)[0]!;
      const roomId = String(room.id);
      const members = store.roomMemberships(runId, roomId).filter((row) => String(row.status) === 'active');
      expect(members.length).toBeGreaterThan(0);
      const memberId = String(members[0]!.delegate_id);
      const allMessages = store.roomMessages(runId, roomId);
      expect(allMessages.length).toBeGreaterThan(0);

      // A delegate principal with a grant for the member reads the room;
      // the header alone never authorizes (§5.2).
      app.assignDelegateController(runId, memberId, 'human', 'principal-m');
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-m': 'secret-m' });
      const grantedHeaders = { 'x-mun-delegate': memberId, authorization: 'Bearer secret-m' };
      const asMember = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${roomId}/messages`, headers: grantedHeaders });
      expect(asMember.statusCode).toBe(200);
      const asMemberMessages: unknown[] = (asMember.json()).messages;
      expect(asMemberMessages.length).toBe(allMessages.length);

      // Same member id WITHOUT any principal: the delegate-class route
      // rejects the unauthenticated caller outright.
      const spoofed = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${roomId}/messages`, headers: { 'x-mun-delegate': memberId } });
      expect(spoofed.statusCode).toBe(403);
      const spoofedError: { error: { code: string } } = (spoofed.json());
      expect(spoofedError.error.code).toBe('principal_required');

      // A principal with a valid secret but NO grant for the member: the
      // header is inert — 403 at the grant gate, and no rows are returned.
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-ng': 'secret-ng' });
      const ungranted = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${roomId}/messages`, headers: { 'x-mun-delegate': memberId, authorization: 'Bearer secret-ng' } });
      expect(ungranted.statusCode).toBe(403);
      const ungrantedError: { error: { code: string } } = (ungranted.json());
      expect(ungrantedError.error.code).toBe('delegate_control_forbidden');

      // A granted principal cannot represent a different delegate.
      const otherDelegate = store.delegates(runId).find((delegate) => delegate.id !== memberId)!;
      const crossRepresent = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${roomId}/messages`, headers: { 'x-mun-delegate': otherDelegate.id, authorization: 'Bearer secret-m' } });
      expect(crossRepresent.statusCode).toBe(403);

      // Ending the assignment removes the grant (§5.6 item 5).
      const assignment = app.listControllerAssignments(runId).find((row) => row.delegateId === memberId)!;
      app.delegateControl(runId).endAssignment(runId, String(assignment.id));
      const ended = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${roomId}/messages`, headers: grantedHeaders });
      expect(ended.statusCode).toBe(403);

      // Anonymous: rejected — there is no anonymous read surface.
      const anonymous = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${roomId}/messages` });
      expect(anonymous.statusCode).toBe(403);
      const anonymousError: { error: { code: string } } = (anonymous.json());
      expect(anonymousError.error.code).toBe('principal_required');
      // An authenticated principal WITHOUT the room membership sees public
      // facts only — the private message arrays are empty.
      const asUngrantedReader = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${roomId}/messages`, headers: { authorization: 'Bearer secret-ng' } });
      expect(asUngrantedReader.statusCode).toBe(200);
      const asUngrantedReaderMessages: unknown[] = (asUngrantedReader.json()).messages;
      expect(asUngrantedReaderMessages).toEqual([]);

      // An operator may inspect every room and every message.
      const asOperator = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${roomId}/messages`, headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(asOperator.statusCode).toBe(200);
      const asOperatorMessages: unknown[] = (asOperator.json()).messages;
      expect(asOperatorMessages.length).toBe(allMessages.length);

      // An invite_only room stays hidden from a non-member viewer.
      const inviteOnly = store.roomRows(runId).find((row) => String(row.access) === 'invite_only')!;
      const hidden = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${String(inviteOnly.id)}` });
      expect(hidden.statusCode).toBe(403);
      // ... even when the caller supplies an active member id without a grant.
      const inviteMembers = store.roomMemberships(runId, String(inviteOnly.id)).filter((row) => String(row.status) === 'active');
      const inviteMemberId = String(inviteMembers[0]!.delegate_id);
      const hiddenSpoof = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/${String(inviteOnly.id)}`, headers: { 'x-mun-delegate': inviteMemberId } });
      expect(hiddenSpoof.statusCode).toBe(403);
    } finally {
      await server.close();
      store.close();
    }
  });

  it('applyAction request_to_join creates a pending membership through the shared effect machinery', async () => {
    const { store, runId } = await completedRun();
    try {
      const service = new SubstreamService(store);
      const room = store.roomRows(runId)[0]!;
      const roomId = String(room.id);
      // Human actions require an active or forming room; the completed run's
      // rooms are closed/dormant, so re-open one for the action path.
      store.db.prepare("UPDATE deliberation_rooms SET status='active' WHERE id=?").run(roomId);
      const candidate = store.delegates(runId).find((delegate) => !store.roomMemberships(runId, roomId).some((row) => String(row.delegate_id) === delegate.id))!;
      const sessionRow = store.sessionRow(String(room.parent_session_id))!;
      const cycle = (sessionRow.config as { cycle: number }).cycle;

      const result = service.applyAction(runId, roomId, candidate.id, {
        expectedParentSessionId: String(room.parent_session_id),
        expectedCycle: cycle,
        action: { action: 'request_to_join' },
      });
      expect(result.myMembership).toMatchObject({ roomId, delegateId: candidate.id, role: 'join_requested', status: 'pending' });
      const row = store.roomMemberships(runId, roomId).find((membership) => String(membership.delegate_id) === candidate.id);
      expect(row).toBeDefined();
      expect(String(row!.role)).toBe('join_requested');
      expect(String(row!.status)).toBe('pending');
      // The shared machinery also appended the authoritative runtime event.
      const spineEvents = store.runtimeEventsRange(runId, 0, Number.MAX_SAFE_INTEGER);
      expect(spineEvents.some((event) => String((event as { event_type: string }).event_type) === 'substream.membership_changed')).toBe(true);

      // A duplicate request is a state conflict, not a silent no-op.
      expect(() =>
        service.applyAction(runId, roomId, candidate.id, {
          expectedParentSessionId: String(room.parent_session_id),
          expectedCycle: cycle,
          action: { action: 'request_to_join' },
        }),
      ).toThrowError(/already has a membership/);
    } finally {
      store.close();
    }
  });

  it('submitTurn flips an open opportunity to submitted; the idempotency replay returns the first result', async () => {
    const { store, app, runId } = await completedRun();
    const server = buildServer(app);
    try {
      const service = new SubstreamService(store);
      const room = store.roomRows(runId)[0]!;
      const roomId = String(room.id);
      const member = store.roomMemberships(runId, roomId).find((row) => String(row.status) === 'active')!;
      const delegateId = String(member.delegate_id);
      const sessionRow = store.sessionRow(String(room.parent_session_id))!;
      const cycle = (sessionRow.config as { cycle: number }).cycle;
      const opportunityId = `opp_${runId}_test_${delegateId}`;

      // All scripted opportunities are consumed at completion — create a
      // fresh open row for the room directly via SQL.
      store.db.prepare(
        "INSERT INTO delegate_action_opportunities(id,run_id,window_id,delegate_id,action_kind,context_snapshot_id,context_hash,status,cycle,room_id,created_step_seq,updated_step_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'open',?,?,?,NULL,?,NULL)",
      ).run(opportunityId, runId, `win_${runId}_000001_0000000100`, delegateId, 'substream_room_turn', `snap_${opportunityId}`, 'ctx-hash', cycle, roomId, 0, new Date().toISOString());

      const submission = { opportunity_id: opportunityId, room_id: roomId, room_actions: [], terminal_action: 'yield_room_turn' as const };
      const body = {
        expected_parent_session_id: String(room.parent_session_id),
        expected_cycle: cycle,
        expected_room_seq: Number(room.latest_room_seq),
        submission,
      };
      const headers = { 'idempotency-key': `sub-${opportunityId}`, authorization: `Bearer ${OPERATOR_TOKEN}`, 'x-mun-delegate': delegateId };

      const first = await server.inject({ method: 'POST', url: `/api/v2/runs/${runId}/substreams/${roomId}/submissions`, headers, payload: body });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({ opportunityId, status: 'submitted' });

      const flipped = store.db.prepare('SELECT status,submission_json FROM delegate_action_opportunities WHERE id=?').get(opportunityId) as { status: string; submission_json: string | null };
      expect(flipped.status).toBe('submitted');
      expect(flipped.submission_json).toContain('yield_room_turn');

      // The same Idempotency-Key replays the first result without touching
      // the (now consumed) opportunity.
      const second = await server.inject({ method: 'POST', url: `/api/v2/runs/${runId}/substreams/${roomId}/submissions`, headers, payload: body });
      expect(second.statusCode).toBe(200);
      expect(second.body).toBe(first.body);

      // A DIFFERENT key on the consumed opportunity is an opportunity
      // conflict — the CAS guard rejects it.
      const third = await server.inject({ method: 'POST', url: `/api/v2/runs/${runId}/substreams/${roomId}/submissions`, headers: { ...headers, 'idempotency-key': `sub2-${opportunityId}` }, payload: body });
      expect(third.statusCode).toBe(409);
      expect(third.json()).toMatchObject({ error: { code: 'opportunity_conflict' } });

      // Direct service validation matches: the turn is no longer open.
      expect(() =>
        service.submitTurn(runId, roomId, delegateId, {
          expectedParentSessionId: String(room.parent_session_id),
          expectedCycle: cycle,
          expectedRoomSeq: Number(room.latest_room_seq),
          submission,
        }),
      ).toThrowError(/not open/);
    } finally {
      await server.close();
      store.close();
    }
  });

  it('POSTs reject a missing or unknown acting delegate and unauthenticated callers', async () => {
    const { store, app, runId } = await completedRun();
    const server = buildServer(app);
    try {
      const room = store.roomRows(runId)[0]!;
      const roomId = String(room.id);
      const url = `/api/v2/runs/${runId}/substreams/${roomId}/actions`;

      // An unauthenticated caller cannot act even with an X-MUN-Delegate
      // header (§5.5).
      const noAuth = await server.inject({ method: 'POST', url, headers: { 'x-mun-delegate': store.delegates(runId)[0]!.id }, payload: { expected_parent_session_id: String(room.parent_session_id), expected_cycle: 1, action: { action: 'request_to_join' } } });
      expect(noAuth.statusCode).toBe(403);
      const noAuthError: { error: { code: string } } = (noAuth.json());
      expect(noAuthError.error.code).toBe('principal_required');

      // A principal WITHOUT a grant cannot act for a delegate either.
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-x': 'secret-x' });
      const ungranted = await server.inject({ method: 'POST', url, headers: { 'idempotency-key': 'k0', 'x-mun-delegate': store.delegates(runId)[0]!.id, authorization: 'Bearer secret-x' }, payload: { expected_parent_session_id: String(room.parent_session_id), expected_cycle: 1, action: { action: 'request_to_join' } } });
      expect(ungranted.statusCode).toBe(403);

      const noDelegate = await server.inject({ method: 'POST', url, headers: { 'idempotency-key': 'k1', authorization: `Bearer ${OPERATOR_TOKEN}` }, payload: { expected_parent_session_id: String(room.parent_session_id), expected_cycle: 1, action: { action: 'request_to_join' } } });
      expect(noDelegate.statusCode).toBe(400);

      const unknownDelegate = await server.inject({ method: 'POST', url, headers: { 'idempotency-key': 'k2', authorization: `Bearer ${OPERATOR_TOKEN}`, 'x-mun-delegate': 'del_unknown' }, payload: { expected_parent_session_id: String(room.parent_session_id), expected_cycle: 1, action: { action: 'request_to_join' } } });
      expect(unknownDelegate.statusCode).toBe(400);

      // A granted delegate principal may act WITHOUT the operator view
      // (human control is the point of the grant).
      const actingMember = store.roomMemberships(runId, roomId).find((row) => String(row.status) === 'active')!;
      const actingDelegateId = String(actingMember.delegate_id);
      app.assignDelegateController(runId, actingDelegateId, 'human', 'principal-a');
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-a': 'secret-a' });
      const grantedWrite = await server.inject({ method: 'POST', url, headers: { 'idempotency-key': 'k3', 'x-mun-delegate': actingDelegateId, authorization: 'Bearer secret-a' }, payload: { expected_parent_session_id: String(room.parent_session_id), expected_cycle: 1, action: { action: 'request_to_join' } } });
      // The room is active (re-opened above) but the delegate is already a
      // member — the grant gate passed, so this fails on room state (409),
      // never on authorization.
      expect(grantedWrite.statusCode).toBe(409);

      const missingRoom = await server.inject({ method: 'GET', url: `/api/v2/runs/${runId}/substreams/room_does_not_exist`, headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(missingRoom.statusCode).toBe(404);
    } finally {
      await server.close();
      store.close();
    }
  });
});
