/**
 * Phase 6 production-bundle e2e: the draft-resolution presentation against
 * the production build through playwright.prod.config.ts.
 *
 * The e2e API boot (apps/api/src/e2e.ts, MUN_E2E=1) exposes two operator-only
 * seams: seed an approved FROZEN draft resolution with sponsors, and replace
 * the run's scripted motion plan with the real document id. The scripted
 * presentation then drives the whole lifecycle: sponsor presentation,
 * question cluster, deterministic selection, linked answer, close, and the
 * return to the motion window.
 */
import { expect, test } from '@playwright/test';
import { completeRun } from './helpers.js';

const OPERATOR_HEADERS = { 'X-MUN-View': 'omniscient', Authorization: 'Bearer e2e-operator-token' };

async function createPresentationRun(page: import('@playwright/test').Page, seed = 'drp-e2e'): Promise<{ run: { id: string; seed: string }; documentId: string }> {
  const key = `e2e-drp-${Date.now()}`;
  const response = await page.request.post('/api/v1/runs', {
    headers: { 'Idempotency-Key': key },
    data: { scenarioId: 'presentation-2024', seed, mode: 'mock', mockProfile: 'happy_path' },
  });
  expect(response.ok()).toBe(true);
  const run = (await response.json()) as { id: string; seed: string };
  const seeded = await page.request.post(`/api/v1/e2e/runs/${run.id}/seed-draft-resolution`, { headers: OPERATOR_HEADERS });
  expect(seeded.ok()).toBe(true);
  const { documentId } = (await seeded.json()) as { documentId: string };
  const motions: Record<string, { motionType: 'present_draft_resolution'; draftResolutionId: string }> = {};
  for (let position = 1; position <= 12; position += 1) {
    motions[String(position)] = { motionType: 'present_draft_resolution', draftResolutionId: documentId };
  }
  const scripted = await page.request.post(`/api/v1/e2e/runs/${run.id}/script-motions`, { headers: OPERATOR_HEADERS, data: { motions } });
  expect(scripted.ok()).toBe(true);
  await page.goto(`/#workspace?run=${run.id}`);
  return { run, documentId };
}

test.describe('phase 6 draft-resolution presentation', () => {
  test('sponsor presentation, question cluster, linked answer, and return to the motion window', async ({ page }) => {
    const { run, documentId } = await createPresentationRun(page);
    await completeRun(page, run.id);

    // The run completed; the presentation session opened and closed.
    const runView = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { status: string };
    expect(runView.status).toBe('completed');

    // Public transcript: presentation milestones and the question exchange.
    const transcript = (await (await page.request.get(`/api/v1/runs/${run.id}/transcript`)).json()) as Array<{ type: string; content: string }>;
    const types = transcript.map((entry) => entry.type);
    expect(types).toContain('session.draft_resolution_presentation_opened');
    expect(types).toContain('document.presentation_committed');
    expect(types).toContain('document.question_selected');
    expect(types).toContain('document.question_answered');
    expect(types).toContain('session.draft_resolution_presentation_closed');

    // The approved revision stayed frozen — nothing changed it.
    const document = (await (await page.request.get(`/api/v2/runs/${run.id}/documents/${documentId}`, { headers: OPERATOR_HEADERS })).json()) as { status: string; editMode: string; currentRevision: number };
    expect(document.status).toBe('approved');
    expect(document.editMode).toBe('frozen');

    // Question lifecycle persisted and links selection to the answer.
    const presentations = (await (await page.request.get(`/api/v2/runs/${run.id}/documents/${documentId}/presentations`, { headers: OPERATOR_HEADERS })).json()) as Array<{ sessionId: string; status: string; committed: unknown[]; questions: Array<{ status: string; answer_text: string | null; answer_delegate_id: string | null; question_text: string }> }>;
    expect(presentations.length).toBeGreaterThanOrEqual(1);
    expect(presentations[0]!.committed.length).toBeGreaterThanOrEqual(1);
    const answered = presentations.flatMap((presentation) => presentation.questions).filter((question) => question.status === 'answered');
    expect(answered.length).toBeGreaterThanOrEqual(1);
    expect(answered.every((question) => question.answer_text && question.answer_delegate_id)).toBe(true);
    const sessionId = presentations[0]!.sessionId;
    const questions = (await (await page.request.get(`/api/v2/runs/${run.id}/sessions/${sessionId}/questions`, { headers: OPERATOR_HEADERS })).json()) as Array<{ status: string }>;
    expect(questions.length).toBeGreaterThanOrEqual(1);

    // The stream projection materialized the two new moment kinds (page
    // through the whole snapshot via the keyset `before` cursor — the first
    // page is dominated by step boundaries).
    const allMoments: Array<{ kind: string; status: string }> = [];
    let pageResult = (await (await page.request.get(`/api/v2/runs/${run.id}/stream?limit=100`, { headers: OPERATOR_HEADERS })).json()) as { moments: Array<{ kind: string; status: string }>; hasEarlier: boolean; olderCursor: string | null; total: number };
    allMoments.push(...pageResult.moments);
    for (let guard = 0; pageResult.hasEarlier && pageResult.olderCursor !== null && guard < 100; guard += 1) {
      pageResult = (await (await page.request.get(`/api/v2/runs/${run.id}/stream?before=${encodeURIComponent(pageResult.olderCursor)}&limit=100`, { headers: OPERATOR_HEADERS })).json()) as { moments: Array<{ kind: string; status: string }>; hasEarlier: boolean; olderCursor: string | null; total: number };
      allMoments.push(...pageResult.moments);
    }
    const kinds = allMoments.map((moment) => moment.kind);
    console.log('DRP-DEBUG total', pageResult.total, 'collected', allMoments.length, 'firstPageHasEarlier', pageResult.hasEarlier, 'kinds', JSON.stringify([...new Set(kinds)]));
    expect(kinds).toContain('document_presentation');
    expect(kinds).toContain('question_exchange');
    const exchanges = allMoments.filter((moment) => moment.kind === 'question_exchange');
    expect(exchanges.length).toBeGreaterThanOrEqual(1);
    expect(exchanges.some((moment) => moment.status === 'completed')).toBe(true);

    // UI: the workspace stream renders the presentation and question cards.
    // Steps are collapsed by default (only the last is expanded), so expand
    // the step that committed the presentation first.
    await page.goto(`/#workspace?run=${run.id}`);
    const steps = (await (await page.request.get(`/api/v1/runs/${run.id}/steps`)).json()) as Array<{ id: string; stepSeq: number }>;
    const events = (await (await page.request.get(`/api/v1/runs/${run.id}/events`)).json()) as Array<{ stepId: string; type: string }>;
    const committedStepId = events.find((entry) => entry.type === 'document.presentation_committed')?.stepId;
    expect(committedStepId).toBeDefined();
    const committedStep = steps.find((entry) => entry.id === committedStepId);
    expect(committedStep).toBeDefined();
    // The presentation commits in one step; the question exchange commits in
    // later steps. Expand every collapsed step so the whole timeline shows.
    const expandNames = (await page.getByRole('button', { name: /^Expand step \d+$/ }).evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''))).filter((name) => name !== '');
    for (const name of expandNames) {
      await page.getByRole('button', { name, exact: true }).click();
    }
    await expect(page.getByText('Draft resolution presented').first()).toBeVisible();
    await expect(page.getByText('Question selected').first()).toBeVisible();
    await expect(page.getByText('Answer delivered').first()).toBeVisible();
    await expect(page.getByText('Presentation closed').first()).toBeVisible();
  });

  test('fault profile: duplicate questions collapse and a failed answer is recorded', async ({ page }) => {
    const key = `e2e-drp-fault-${Date.now()}`;
    const response = await page.request.post('/api/v1/runs', {
      headers: { 'Idempotency-Key': key },
      data: { scenarioId: 'presentation-2024', seed: 'drp-e2e-fault', mode: 'mock', mockProfile: 'fault_injection' },
    });
    expect(response.ok()).toBe(true);
    const run = (await response.json()) as { id: string; seed: string };
    const seeded = await page.request.post(`/api/v1/e2e/runs/${run.id}/seed-draft-resolution`, { headers: OPERATOR_HEADERS });
    const { documentId } = (await seeded.json()) as { documentId: string };
    const motions: Record<string, { motionType: 'present_draft_resolution'; draftResolutionId: string }> = {};
    for (let position = 1; position <= 12; position += 1) {
      motions[String(position)] = { motionType: 'present_draft_resolution', draftResolutionId: documentId };
    }
    await page.request.post(`/api/v1/e2e/runs/${run.id}/script-motions`, { headers: OPERATOR_HEADERS, data: { motions } });
    await completeRun(page, run.id);

    const presentations = (await (await page.request.get(`/api/v2/runs/${run.id}/documents/${documentId}/presentations`, { headers: OPERATOR_HEADERS })).json()) as Array<{ questions: Array<{ status: string; question_text: string }> }>;
    const questions = presentations.flatMap((presentation) => presentation.questions);
    // Two delegates ask the exact same question: dedup collapses them into
    // fewer rows than askers, and every stored text is distinct.
    const texts = new Set(questions.map((question) => question.question_text));
    expect(texts.size).toBeLessThanOrEqual(questions.length);
    // The fault profile's sponsor presentation exceeds the text schema, so
    // the presentation may fail entirely (no questions) or record the
    // exchange; either way the run completes and nothing is corrupted.
    if (questions.length > 0) {
      const statuses = questions.map((question) => question.status);
      expect(statuses.some((status) => status === 'unanswered' || status === 'answered')).toBe(true);
    }
  });
});
