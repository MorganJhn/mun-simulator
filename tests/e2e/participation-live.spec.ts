import { test, expect } from '@playwright/test';
import { advance, createRun, OPERATOR_HEADERS } from './helpers.js';

/**
 * §20.3/§20.4: participation without commit + human submission resume —
 * the full live path with NO reloads: the window opens and the attempt
 * defers (no step commit) while the participation rail updates via SSE,
 * then a validated submission resumes the run, is consumed, and the window
 * settles — the rail updates again at the moment the state changes.
 */
test('a deferred participation window opens and settles with live rail updates (§20.3/§20.4)', async ({ page }) => {
  const run = await createRun(page, 'participation-e2e');
  const delegates = (await (await page.request.get(`/api/v1/runs/${run.id}/delegates`)).json()) as Array<{ id: string }>;
  const delegateId = delegates[0]!.id;
  // §corrective S7 (§9.6): the transition route (with expectedStepSeq) is
  // the only controller write path — the legacy POST /controllers is gone.
  const initialState = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
  const assign = await page.request.post(`/api/v2/runs/${run.id}/delegates/${delegateId}/controller`, {
    headers: OPERATOR_HEADERS,
    data: { controllerType: 'human', expectedStepSeq: initialState.stepSeq },
  });
  expect(assign.ok()).toBe(true);

  // run_to_pause stops at the natural preparation boundary (step 11); the
  // motion window opens as step 12 (planning only), and the DELEGATE step
  // defers at 13: no commit, the window stays open, and the rail shows the
  // outstanding response WITHOUT reload.
  await advance(page, 'run_to_pause', run.id);
  const boundary = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number; status: string };
  expect(boundary.status).toBe('paused');
  await advance(page, 'advance_one_step', run.id);
  await advance(page, 'advance_one_step', run.id);
  await expect(page.locator('.ws-participation__waiting')).toContainText('Waiting for delegate input', { timeout: 30000 });
  await expect(page.locator('.ws-participation__count')).toHaveText('1 outstanding response');

  const opportunities = (await (await page.request.get(`/api/v2/runs/${run.id}/opportunities`, { headers: OPERATOR_HEADERS })).json()) as Array<{ id: string; kind: string; revision: number; status: string; toolOpportunityId: string | null; contextVersion: number }>;
  const window = opportunities.find((item) => item.kind === 'motion_intent' && item.status === 'open');
  expect(window).toBeDefined();
  const runState = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number; phase: string; status: string };
  expect(runState.status).toBe('paused');
  expect(runState.stepSeq).toBe(boundary.stepSeq + 1);

  // A validated human submission resumes the run; the consuming attempt
  // settles the window. The rail must reflect it live.
  const key = `e2e-sub-${Date.now()}-${Math.random()}`;
  const submit = await page.request.post(`/api/v2/runs/${run.id}/opportunities/${window!.id}/submissions`, {
    headers: { 'Idempotency-Key': key, ...OPERATOR_HEADERS },
    data: {
      delegateId, actionType: 'motion_intent',
      payload: { opportunity_id: window!.toolOpportunityId!, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 },
      expectedStepSeq: runState.stepSeq, expectedPhase: runState.phase, expectedSessionId: null, expectedOpportunityRevision: window!.revision, expectedContextVersion: window!.contextVersion,
    },
  });
  expect(submit.ok()).toBe(true);
  // The validated submission clears the blocking state (recovery pauses;
  // execution resumes on the next advance). The consuming attempt commits
  // and settles the window — the rail drops the motion item live.
  await advance(page, 'advance_one_step', run.id);
  await expect(page.locator('.ws-participation')).not.toContainText('motion intent', { timeout: 60000 });
  const after = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
  expect(after.stepSeq).toBeGreaterThan(runState.stepSeq);
  const settled = (await (await page.request.get(`/api/v2/runs/${run.id}/opportunities`, { headers: OPERATOR_HEADERS })).json()) as Array<{ id: string; status: string }>;
  expect(settled.find((item) => item.id === window!.id)?.status).toBe('settled');
});
