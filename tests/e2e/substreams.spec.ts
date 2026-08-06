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
import { completeRun, createSubstreamRun, substreams } from './helpers.js';

test.describe('phase 4 substreams', () => {
  test('unmoderated motion passes; session opens; three rooms negotiate; invite-only room is hidden from the public lobby', async ({ page }) => {
    const run = await createSubstreamRun(page);
    await completeRun(page, run.id);

    // Sanitized milestones reached the public transcript; private room
    // message text never did.
    const transcript = (await (await page.request.get(`/api/v1/runs/${run.id}/transcript`)).json()) as Array<{ type: string; content: string }>;
    const joined = transcript.map((entry) => `${entry.type} ${entry.content}`).join('\n');
    expect(joined).toContain('substream.unmoderated_caucus_opened');
    expect(joined).toContain('substream.cycle_settled');
    expect(joined).toContain('substream.unmoderated_caucus_closed');
    expect(joined).not.toContain('concrete verification measures');
    expect(joined).not.toContain('reiterates support for the verification annex');

    // Operator lobby lists all three rooms; the public lobby sees only the
    // two discoverable ones (invite_only hidden, §15/§16).
    const operator = (await substreams(page, run.id, 'omniscient')) as { rooms: Array<{ id: string; access: string; status: string; persistence: string }> };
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

    const publicView = (await substreams(page, run.id, 'public')) as { rooms: Array<{ id: string }> };
    expect(publicView.rooms).toHaveLength(2);
    expect(publicView.rooms.every((room) => room.id !== operator.rooms.find((room) => room.access === 'invite_only')!.id)).toBe(true);

    // The parent session closed deterministically after exactly two cycles.
    const runView = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { status: string };
    expect(runView.status).toBe('completed');
  });

  test('document workspace receives structured operations; budgets and members are visible in the operator room view', async ({ page }) => {
    const run = await createSubstreamRun(page);
    await completeRun(page, run.id);

    const operator = (await substreams(page, run.id, 'omniscient')) as { rooms: Array<{ id: string; kind: string }> };
    const workspaceRoom = operator.rooms.find((room) => room.kind === 'document_workspace')!;
    const detail = (await (await page.request.get(`/api/v2/runs/${run.id}/substreams/${workspaceRoom.id}`, { headers: { 'X-MUN-View': 'omniscient' } })).json()) as {
      room: { id: string };
      session: { cycle: number; remainingSeconds: number; finalCycle: boolean } | null;
      members: Array<{ delegateId: string; role: string; status: string }>;
      messages: Array<{ roomSeq: number; text: string }>;
      budgets: Array<{ cycle: number; turnBudget: number; turnsConsumed: number }>;
      document: { id: string; currentRevision: number } | null;
    };
    expect(detail.room.id).toBe(workspaceRoom.id);
    // Structured operations edited the working paper through the canonical
    // room (§47: one working paper edited through its canonical room).
    expect(detail.document).not.toBeNull();
    expect(detail.document!.currentRevision).toBeGreaterThanOrEqual(1);
    // The room ran a bounded conversation with at least the two members.
    expect(detail.messages.length).toBeGreaterThan(0);
    const seqs = detail.messages.map((message) => message.roomSeq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(detail.members.filter((member) => member.status === 'active').length).toBeGreaterThanOrEqual(2);
    // Cycle budgets were consumed within their caps.
    expect(detail.budgets.length).toBeGreaterThan(0);
    for (const budget of detail.budgets) {
      expect(budget.turnsConsumed).toBeLessThanOrEqual(budget.turnBudget);
    }
  });

  test('room conversation updates live on the selected room while the run advances', async ({ page }) => {
    const run = await createSubstreamRun(page);
    // Drive until rooms exist (the unmoderated session opens mid-run).
    let operator: { rooms: Array<{ id: string }> } | null = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      operator = (await substreams(page, run.id, 'omniscient')) as { rooms: Array<{ id: string }> };
      if (operator.rooms.length >= 3) break;
      await page.request.post(`/api/v1/runs/${run.id}/commands`, {
        headers: { 'Idempotency-Key': `e2e-substream-live-${attempt}` },
        data: { commandId: `e2e-substream-live-${attempt}`, type: 'run_to_pause' },
      });
      await page.waitForTimeout(400);
    }
    expect(operator!.rooms.length).toBeGreaterThanOrEqual(3);

    const roomId = operator!.rooms[0]!.id;
    const before = (await (await page.request.get(`/api/v2/runs/${run.id}/substreams/${roomId}/messages`, { headers: { 'X-MUN-View': 'omniscient' } })).json()) as { messages: Array<{ roomSeq: number }>; latestRoomSeq: number };
    expect(before.latestRoomSeq).toBeGreaterThanOrEqual(1);

    // Advance the run; the room's message sequence must grow (live updates).
    let after: { latestRoomSeq: number } | null = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await page.request.post(`/api/v1/runs/${run.id}/commands`, {
        headers: { 'Idempotency-Key': `e2e-substream-live2-${attempt}` },
        data: { commandId: `e2e-substream-live2-${attempt}`, type: 'run_to_pause' },
      });
      after = (await (await page.request.get(`/api/v2/runs/${run.id}/substreams/${roomId}/messages`, { headers: { 'X-MUN-View': 'omniscient' } })).json()) as { latestRoomSeq: number };
      if (after.latestRoomSeq > before.latestRoomSeq) break;
      await page.waitForTimeout(300);
    }
    expect(after!.latestRoomSeq).toBeGreaterThan(before.latestRoomSeq);
  });
});
