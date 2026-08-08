import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { completeRun, OPERATOR_HEADERS } from './helpers.js';

test('probe: exchange moments in draft run', async ({ page }) => {
  const key = `e2e-drp-${Date.now()}`;
  const response = await page.request.post('/api/v1/runs', {
    headers: { 'Idempotency-Key': key },
    data: { scenarioId: 'presentation-2024', seed: 'drp-e2e', mode: 'mock', mockProfile: 'happy_path' },
  });
  const run = (await response.json()) as { id: string };
  const seeded = await page.request.post(`/api/v1/e2e/runs/${run.id}/seed-draft-resolution`, { headers: OPERATOR_HEADERS });
  const { documentId } = (await seeded.json()) as { documentId: string };
  const motions: Record<string, { motionType: 'present_draft_resolution'; draftResolutionId: string }> = {};
  for (let position = 1; position <= 12; position += 1) {
    motions[String(position)] = { motionType: 'present_draft_resolution', draftResolutionId: documentId };
  }
  await page.request.post(`/api/v1/e2e/runs/${run.id}/script-motions`, { headers: OPERATOR_HEADERS, data: { motions } });
  await page.goto(`/#workspace?run=${run.id}`);
  await completeRun(page, run.id);
  const runView = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number; status: string };
  console.log('RUN_VIEW', JSON.stringify(runView));
  const allMoments: Array<{ id: string; kind: string; status: string; firstStreamSeq: number }> = [];
  for (let offset = 0; offset < 800; offset += 200) {
    const pageResult = (await (await page.request.get(`/api/v2/runs/${run.id}/stream?after=${offset}&limit=200`, { headers: OPERATOR_HEADERS })).json()) as { moments: Array<{ id: string; kind: string; status: string; firstStreamSeq: number }>; hasMore: boolean; total: number };
    allMoments.push(...pageResult.moments);
    if (!pageResult.hasMore) break;
  }
  console.log('TOTAL', allMoments.length);
  const kindCounts: Record<string, number> = {};
  for (const m of allMoments) kindCounts[m.kind] = (kindCounts[m.kind] ?? 0) + 1;
  console.log('KIND_COUNTS', JSON.stringify(kindCounts));
  const kinds = [...new Set(allMoments.map((m) => m.kind))];
  console.log('KINDS', JSON.stringify(kinds));
  const exchanges = allMoments.filter((m) => m.kind === 'question_exchange');
  console.log('EXCHANGES', JSON.stringify(exchanges.map((m) => ({ id: m.id, status: m.status, seq: m.firstStreamSeq }))));
  const events = (await (await page.request.get(`/api/v1/runs/${run.id}/events`)).json()) as Array<{ type: string; streamSeq?: number }>;
  const stepEvents = events.filter((e) => e.type === 'proceeding.step_committed');
  console.log('STEP_EVENTS', stepEvents.length);
  const boundaries = allMoments.filter((m) => m.kind === 'step_boundary').map((m) => m.firstStreamSeq).sort((a, b) => a - b);
  console.log('BOUNDARY_SEQS', JSON.stringify(boundaries));
  const procs = allMoments.filter((m) => m.kind === 'proceeding').map((m) => m.firstStreamSeq).sort((a, b) => a - b);
  console.log('PROC_SEQS', JSON.stringify(procs));
  const db = new DatabaseSync('var/playwright-4412.sqlite', { readOnly: true });
  const committed = db.prepare(`SELECT stream_seq, event_type, payload_json AS payload FROM runtime_events WHERE run_id = ? AND event_type = 'proceeding.step_committed' ORDER BY stream_seq`).all(run.id) as Array<{ stream_seq: number; event_type: string; payload: string }>;
  console.log('COMMITTED', committed.length, JSON.stringify(committed.map((e) => e.stream_seq)));
  const details = committed.map((e) => {
    const p = JSON.parse(e.payload ?? '{}') as { committedStepId?: string; stepSeq?: number; type?: string };
    return `${e.stream_seq}:${p.stepSeq}:${p.committedStepId ? 'step' : 'NOID'}`;
  });
  console.log('COMMITTED_DETAIL', JSON.stringify(details));
  const stepRows = db.prepare('SELECT id, step_seq, type FROM resolution_steps WHERE run_id = ? ORDER BY step_seq').all(run.id) as Array<{ id: string; step_seq: number; type: string }>;
  console.log('STEPS', JSON.stringify(stepRows.slice(28).map((s) => `${s.step_seq}:${s.type}`)));
  const state = db.prepare(`SELECT * FROM stream_projection_state WHERE run_id = ?`).all(run.id) as Array<Record<string, unknown>>;
  console.log('PROJ_STATE', JSON.stringify(state));
  const boundaryRows = db.prepare(`SELECT id, first_stream_seq, last_stream_seq, revision, status FROM stream_moments WHERE run_id = ? AND kind = 'step_boundary' ORDER BY first_stream_seq`).all(run.id) as Array<Record<string, unknown>>;
  console.log('BOUNDARY_ROWS', boundaryRows.length, JSON.stringify(boundaryRows.slice(28).map((b) => `${b.first_stream_seq}:${b.last_stream_seq}:r${b.revision}`)));
  const stepPayloads = db.prepare(`SELECT stream_seq, payload_json FROM runtime_events WHERE run_id = ? AND event_type = 'proceeding.step_committed' ORDER BY stream_seq`).all(run.id) as Array<{ stream_seq: number; payload_json: string }>;
  const noRange = stepPayloads.filter((e) => {
    const p = JSON.parse(e.payload_json ?? '{}') as { firstStreamSeq?: number; lastStreamSeq?: number };
    return typeof p.firstStreamSeq !== 'number' || p.firstStreamSeq === 0;
  }).map((e) => e.stream_seq);
  console.log('NO_RANGE', JSON.stringify(noRange));
  db.close();
  expect(true).toBe(true);
});
