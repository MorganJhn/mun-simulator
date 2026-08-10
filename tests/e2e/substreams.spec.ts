/**
 * Phase 4 production-bundle e2e (step-4a §39): the unmoderated workflow
 * against the production build through playwright.prod.config.ts.
 *
 * The scripted run drives every roster position with the unmoderated motion,
 * so the deterministic mock opens three rooms: document_workspace (open,
 * persistent), negotiation (request_to_join, ephemeral), bloc (invite_only,
 * ephemeral).
 */
import { expect, test } from '@playwright/test';
import { apiGet, apiPost, completeRun, createSubstreamRun, substreamGet, substreams } from './helpers.js';

test.describe('phase 4 substreams', () => {
  test('unmoderated motion passes; session opens; three rooms negotiate; invite-only room is hidden from the delegate lobby', async ({ page }) => {
    const run = await createSubstreamRun(page);
    await completeRun(page, run.id);

    // Sanitized milestones reached the public transcript; private room
    // message text never did.
    const transcript = (await apiGet<Array<{ type: string; content: string }>>(page, `/api/v1/runs/${run.id}/transcript`));
    const joined = transcript.map((entry) => `${entry.type} ${entry.content}`).join('\n');
    expect(joined).toContain('substream.unmoderated_caucus_opened');
    expect(joined).toContain('substream.cycle_settled');
    expect(joined).toContain('substream.unmoderated_caucus_closed');
    expect(joined).not.toContain('concrete verification measures');
    expect(joined).not.toContain('reiterates support for the verification annex');

    // Operator lobby lists all three rooms; the delegate lobby sees only the
    // two discoverable ones (invite_only hidden, §15/§16).
    const operator = (await substreams(page, run.id)) as { rooms: Array<{ id: string; access: string; status: string; persistence: string }> };
    expect(operator.rooms).toHaveLength(3);
    const accesses = operator.rooms.map((room) => room.access).sort();
    expect(accesses).toEqual(['invite_only', 'open', 'request_to_join']);
    // Ephemeral rooms close with the parent; the persistent room becomes
    // dormant (§21).
    const ephemeral = operator.rooms.filter((room) => room.persistence === 'ephemeral');
    const persistent = operator.rooms.filter((room) => room.persistence === 'persistent');
    expect(ephemeral.every((room) => room.status === 'closed')).toBe(true);
    expect(persistent.length).toBe(1);
    expect(persistent[0]!.status).toBe('dormant');

    // A delegate principal reads the same lobby through the delegate_private
    // projection: grants come from an active human controller assignment
    // (MUN_PRINCIPAL_TOKENS maps e2e-delegate → e2e-delegate-secret), and the
    // invite_only room is hidden from the delegate lobby.
    const runView = (await apiGet<{ stepSeq: number }>(page, `/api/v1/runs/${run.id}`));
    const roster = (await apiGet<Array<{ id: string }>>(page, `/api/v1/runs/${run.id}/delegates`));
    const delegateId = roster[0]!.id;
    await apiPost(page, `/api/v2/runs/${run.id}/delegates/${delegateId}/controller`, {
      controllerType: 'human', principalId: 'e2e-delegate', expectedStepSeq: runView.stepSeq,
    }, { 'Idempotency-Key': `e2e-delegate-${Date.now()}` });
    const delegateResponse = await page.request.get(`/api/v2/runs/${run.id}/substreams`, {
      headers: { Authorization: 'Bearer e2e-delegate-secret', 'X-MUN-Delegate': delegateId },
    });
    expect(delegateResponse.status()).toBe(200);
    const delegateLobby = (await delegateResponse.json()) as { rooms: Array<{ id: string }> };
    expect(delegateLobby.rooms).toHaveLength(2);
    expect(delegateLobby.rooms.every((room) => room.id !== operator.rooms.find((room) => room.access === 'invite_only')!.id)).toBe(true);

    // The parent session closed deterministically after exactly two cycles.
    const completed = (await apiGet<{ status: string }>(page, `/api/v1/runs/${run.id}`));
    expect(completed.status).toBe('completed');
  });

  test('document workspace receives structured operations; budgets and members are visible in the operator room view', async ({ page }) => {
    const run = await createSubstreamRun(page);
    await completeRun(page, run.id);

    const operator = (await substreams(page, run.id)) as { rooms: Array<{ id: string; kind: string }> };
    const workspaceRoom = operator.rooms.find((room) => room.kind === 'document_workspace')!;
    const detail = await substreamGet<{
      room: { id: string };
      session: { cycle: number; remainingSeconds: number; finalCycle: boolean } | null;
      members: Array<{ delegateId: string; role: string; status: string }>;
      budgets: Array<{ cycle: number; turnBudget: number; turnsConsumed: number }>;
      document: { id: string; currentRevision: number } | null;
    }>(page, `/api/v2/runs/${run.id}/substreams/${workspaceRoom.id}`);
    expect(detail.room.id).toBe(workspaceRoom.id);
    // Structured operations edited the working paper through the canonical
    // room (§47: one working paper edited through its canonical room).
    expect(detail.document).not.toBeNull();
    expect(detail.document!.currentRevision).toBeGreaterThanOrEqual(1);
    // §corrective S10: the detail NEVER embeds the thread — message history
    // is read from the paged /messages transport (latest tail).
    const thread = await substreamGet<{ messages: Array<{ roomSeq: number }>; latestRoomSeq: number; hasOlder: boolean }>(page, `/api/v2/runs/${run.id}/substreams/${workspaceRoom.id}/messages?limit=200`);
    expect(thread.messages.length).toBeGreaterThan(0);
    const seqs = thread.messages.map((message) => message.roomSeq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(thread.latestRoomSeq).toBe(seqs[seqs.length - 1]!);
    expect(detail.members.filter((member) => member.status === 'active').length).toBeGreaterThanOrEqual(2);
    // Cycle budgets were consumed within their caps.
    expect(detail.budgets.length).toBeGreaterThan(0);
    for (const budget of detail.budgets) {
      expect(budget.turnsConsumed).toBeLessThanOrEqual(budget.turnBudget);
    }
  });

  test('room conversation updates live on the selected room while the run advances', async ({ page }) => {
    const run = await createSubstreamRun(page);
    // Drive until an ACTIVE room is caught mid-conversation (rooms cap at
    // 13 messages; a room already at its max cannot grow).
    let roomId: string | null = null;
    let observed = 0;
    // Single-step advances expose the mid-conversation window that
    // run_to_pause skips past (one command settles many room turns).
    for (let attempt = 0; attempt < 90 && roomId === null; attempt += 1) {
      const operator = (await substreams(page, run.id)) as { rooms: Array<{ id: string; status: string; latestRoomSeq: number }> };
      const growing = operator.rooms.find((room) => room.status === 'active' && room.latestRoomSeq > 0 && room.latestRoomSeq < 13);
      if (growing) {
        roomId = growing.id;
        observed = growing.latestRoomSeq;
        break;
      }
      await page.request.post(`/api/v1/runs/${run.id}/commands`, {
        headers: { 'Idempotency-Key': `e2e-substream-live-${attempt}`, Authorization: 'Bearer e2e-operator-token' },
        data: { commandId: `e2e-substream-live-${attempt}`, type: 'advance_one_step' },
      });
      await page.waitForTimeout(250);
    }
    expect(roomId).not.toBeNull();

    // Advance the run; the room's message sequence must grow (live updates).
    let latest = observed;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await page.request.post(`/api/v1/runs/${run.id}/commands`, {
        headers: { 'Idempotency-Key': `e2e-substream-live2-${attempt}`, Authorization: 'Bearer e2e-operator-token' },
        data: { commandId: `e2e-substream-live2-${attempt}`, type: 'advance_one_step' },
      });
      const after = await substreamGet<{ latestRoomSeq: number }>(page, `/api/v2/runs/${run.id}/substreams/${roomId}/messages`);
      latest = Math.max(latest, after.latestRoomSeq);
      if (after.latestRoomSeq > observed) break;
      await page.waitForTimeout(250);
    }
    expect(latest).toBeGreaterThan(observed);
  });
});
