/**
 * §remediation 6: caller-supplied principal identity is impossible.
 *
 * `POST /opportunities/:opportunityId/submissions` derives identity from the
 * authenticated principal and the ACTIVE controller assignment. A body that
 * carries `principalId` is an unknown field (rejected by the contract); a
 * principal without an active human/assisted assignment cannot submit; an
 * ended assignment revokes the actor; a human principal never wields Chair
 * authority; and principal identity never appears in public events.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { RunView } from '../../packages/contracts/src/index.js';

const OPERATOR_TOKEN = 'delegate-submission-operator';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;
const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

interface Fixture {
  store: HarnessDatabase;
  app: HarnessApplication;
  run: RunView;
  server: ReturnType<typeof buildServer>;
  delegateId: string;
}

async function setup(seed = 'delegate-submission'): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'mun-delegate-sec-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  for (let i = 0; i < 40 && app.getRun(run.id).phase !== 'motion_window'; i += 1) {
    await app.executeCommand(run.id, `sub-sec-drive-${i}`, 'advance_one_step');
  }
  expect(app.getRun(run.id).phase).toBe('motion_window');
  const delegateId = app.store.delegates(run.id)[0]!.id;
  const server = buildServer(app);
  return { store, app, run, server, delegateId };
}

// §corrective S4: the payload is the raise_motion tool contract — snake_case
// and carrying the window's terminal-tool opportunity id, never the durable
// window id.
function submissionBody(run: RunView, delegateId: string, toolOpportunityId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    delegateId,
    actionType: 'motion_intent',
    payload: { opportunity_id: toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
    expectedStepSeq: run.stepSeq,
    expectedPhase: run.phase,
    expectedSessionId: null,
    expectedOpportunityRevision: 1,
    expectedContextVersion: 1,
    ...extra,
  };
}

describe('delegate submission authorization (§6)', () => {
  it('rejects a request body that supplies its own principalId as an unknown field', async () => {
    const { app, run, server, delegateId } = await setup();
    try {
      // No window even exists yet; the contract rejection must fire first.
      const response = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${run.id}/opportunities/win_any/submissions`,
        headers: { 'idempotency-key': 'sub-body-principal', authorization: `Bearer ${OPERATOR_TOKEN}`, 'x-mun-delegate': delegateId },
        payload: { ...submissionBody(run, delegateId, 'opp_motion_dummy'), principalId: 'principal-1' },
      });
      expect(response.statusCode).toBe(400);
      expect((response.json()).error.code).toBe('invalid_request');
      expect(app.listDelegateSubmissions(run.id)).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('rejects a principal without an active controller assignment (403, nothing recorded)', async () => {
    const { app, run, server, delegateId } = await setup();
    try {
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-1': 'secret-1' });
      const response = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${run.id}/opportunities/win_any/submissions`,
        headers: { 'idempotency-key': 'sub-no-assignment', authorization: 'Bearer secret-1' },
        payload: submissionBody(run, delegateId, 'opp_motion_dummy'),
      });
      expect(response.statusCode).toBe(403);
      expect((response.json()).error.code).toBe('delegate_control_forbidden');
      expect(app.listDelegateSubmissions(run.id)).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('validates a submission from a granted principal against an open window', async () => {
    const { app, run, server, delegateId } = await setup();
    try {
      const liveRun = app.getRun(run.id);
      app.assignDelegateController(run.id, delegateId, 'human', 'principal-1');
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-1': 'secret-1' });
      const toolOpportunityId = `opp_motion_${liveRun.stepSeq + 1}_${delegateId}`;
      const { window } = app.delegateControl(run.id).openWindow(run.id, 'motion_intent', 'all_required', null, liveRun.stepSeq, [], toolOpportunityId, { kind: 'motion_intent', toolOpportunityId, terminalContract: { type: 'tool', primaryTool: 'raise_motion', allowNoAction: true }, allowedMotionTypes: ['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution'], approvedDraftResolutions: [] });
      const response = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${run.id}/opportunities/${window.id}/submissions`,
        headers: { 'idempotency-key': 'sub-granted', authorization: 'Bearer secret-1' },
        payload: { ...submissionBody(liveRun, delegateId, toolOpportunityId), expectedOpportunityRevision: window.revision },
      });
      expect(response.statusCode).toBe(200);
      expect((response.json()).status).toBe('validated');
      const row = app.listDelegateSubmissions(run.id)[0] as Record<string, unknown>;
      expect(row.principal_id).toBe('principal-1');
      expect(row.opportunity_id).toBe(window.id);
    } finally {
      await server.close();
    }
  });

  it('rejects a stale opportunity revision with a rejected (never validated) submission', async () => {
    const { app, run, server, delegateId } = await setup();
    try {
      app.assignDelegateController(run.id, delegateId, 'human', 'principal-1');
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-1': 'secret-1' });
      const liveRun = app.getRun(run.id);
      const toolOpportunityId = `opp_motion_${liveRun.stepSeq + 1}_${delegateId}`;
      const { window } = app.delegateControl(run.id).openWindow(run.id, 'motion_intent', 'all_required', null, liveRun.stepSeq, [], toolOpportunityId, { kind: 'motion_intent', toolOpportunityId, terminalContract: { type: 'tool', primaryTool: 'raise_motion', allowNoAction: true }, allowedMotionTypes: ['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution'], approvedDraftResolutions: [] });
      const response = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${run.id}/opportunities/${window.id}/submissions`,
        headers: { 'idempotency-key': 'sub-stale-revision', authorization: 'Bearer secret-1' },
        payload: { ...submissionBody(liveRun, delegateId, toolOpportunityId), expectedOpportunityRevision: window.revision + 5 },
      });
      expect(response.statusCode).toBe(200);
      expect((response.json()).status).toBe('rejected');
      expect((app.listDelegateSubmissions(run.id)[0] as Record<string, unknown>).status).toBe('rejected');
    } finally {
      await server.close();
    }
  });

  it('revokes the actor when the assignment ends', async () => {
    const { app, run, server, delegateId } = await setup();
    try {
      const assignment = app.assignDelegateController(run.id, delegateId, 'human', 'principal-1');
      app.delegateControl(run.id).endAssignment(run.id, assignment.id);
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-1': 'secret-1' });
      const response = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${run.id}/opportunities/win_any/submissions`,
        headers: { 'idempotency-key': 'sub-ended', authorization: 'Bearer secret-1' },
        payload: submissionBody(run, delegateId, 'opp_motion_dummy'),
      });
      expect(response.statusCode).toBe(403);
      expect((response.json()).error.code).toBe('delegate_control_forbidden');
    } finally {
      await server.close();
    }
  });

  it('a human principal cannot use Chair capabilities and cannot adjourn', async () => {
    const { app, run, server } = await setup();
    try {
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-1': 'secret-1' });
      const capabilities = await server.inject({ method: 'GET', url: `/api/v2/runs/${run.id}/chair-capabilities`, headers: { authorization: 'Bearer secret-1' } });
      expect(capabilities.statusCode).toBe(403);
      const adjourn = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${run.id}/chair-commands`,
        headers: { 'idempotency-key': 'sub-chair-adjourn', authorization: 'Bearer secret-1' },
        payload: { command: { action: 'adjourn_committee', reason: 'Spoofed' }, expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedControlRevision: 0, expectedActiveSessionId: null },
      });
      expect(adjourn.statusCode).toBe(403);
      expect(app.getRun(run.id).status).not.toBe('completed');
    } finally {
      await server.close();
    }
  });

  it('public runtime events never carry principal identity', async () => {
    const { app, run, server, delegateId } = await setup();
    try {
      app.assignDelegateController(run.id, delegateId, 'human', 'principal-1');
      process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-1': 'secret-1' });
      const liveRun = app.getRun(run.id);
      // §remediation 7.4: the covered step is the NEXT one (the motion
      // window step) — the durable window is keyed to its intended step.
      const toolOpportunityId = `opp_motion_${liveRun.stepSeq + 1}_${delegateId}`;
      const { window } = app.delegateControl(run.id).openWindow(run.id, 'motion_intent', 'all_required', null, liveRun.stepSeq + 1, [], toolOpportunityId, { kind: 'motion_intent', toolOpportunityId, terminalContract: { type: 'tool', primaryTool: 'raise_motion', allowNoAction: true }, allowedMotionTypes: ['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution'], approvedDraftResolutions: [] });
      await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${run.id}/opportunities/${window.id}/submissions`,
        headers: { 'idempotency-key': 'sub-privacy', authorization: 'Bearer secret-1' },
        payload: {
          ...submissionBody(liveRun, delegateId, toolOpportunityId, { payload: { opportunity_id: toolOpportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 } }),
          expectedOpportunityRevision: window.revision,
        },
      });
      // One step INTO the motion window commits public motion-window events
      // (the human submission is the authoritative source).
      await app.executeCommand(run.id, 'sub-privacy-step', 'advance_one_step');
      const publicEvents = app.store.events(run.id, 'public');
      expect(publicEvents.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(publicEvents);
      expect(serialized).not.toContain('principal-1');
      expect(serialized).not.toContain('principalId');
      expect(serialized).not.toContain('principal_id');
    } finally {
      await server.close();
    }
  });

  it('Phase E: a validated HTTP submission wakes a run paused on a deferred window', async () => {
    const { app, run, server, delegateId } = await setup('phase-e-http-wake');
    process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'principal-1': 'secret-1' });
    try {
      app.assignDelegateController(run.id, delegateId, 'human', 'principal-1');
      // One budgeted step through the coordinator: the intent loop defers
      // (no submission yet) and the run pauses with the worker released.
      await app.executeCommand(run.id, 'phase-e-defer', 'advance_one_step');
      const paused = app.controlView(run.id);
      expect(paused.desiredState).toBe('paused');
      expect(paused.blockingReason).toBe('awaiting_delegate_input');
      expect(paused.executionMode).toBe('manual');
      expect(paused.remainingStepBudget).toBe(1);
      const stepBefore = app.getRun(run.id).stepSeq;
      const opportunitiesBody = (await server.inject({ method: 'GET', url: `/api/v2/runs/${run.id}/opportunities`, headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })).json();
      const windows: Array<Record<string, unknown>> = Array.isArray(opportunitiesBody) ? opportunitiesBody : [];
      const windowId = `win_${run.id}_motion_intent_${stepBefore + 1}`;
      const window = windows.find((item) => String(item.id) === windowId);
      expect(window).toBeDefined();
      // The HTTP submission lands; the route triggers the internal
      // continue_deferred wake — the coordinator settles the pending step
      // with the PRESERVED one-step budget, then pauses again. No play
      // command is issued.
      const submitted = await server.inject({
        method: 'POST',
        url: `/api/v2/runs/${run.id}/opportunities/${String(window!.id)}/submissions`,
        headers: { 'idempotency-key': 'phase-e-http-sub', authorization: 'Bearer secret-1', 'x-mun-delegate': delegateId },
        payload: submissionBody(app.getRun(run.id), delegateId, String(window!.toolOpportunityId ?? window!.id)),
      });
      expect(submitted.statusCode).toBe(200);
      const submittedBody = submitted.json();
      expect(submittedBody !== null && typeof submittedBody === 'object' && 'status' in submittedBody && String(submittedBody.status)).toBe('validated');
      await app.coordinator.waitForIdle(run.id);
      expect(app.getRun(run.id).stepSeq).toBe(stepBefore + 1);
      const after = app.controlView(run.id);
      expect(after.desiredState).toBe('paused');
      expect(after.blockingReason).toBeNull();
      const motion = (app.store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=?').get(run.id) as { n: number }).n;
      expect(motion).toBe(1);
    } finally {
      await server.close();
      delete process.env.MUN_PRINCIPAL_TOKENS;
    }
  });
});
