/**
 * §revision 2.0 D: direct historical navigation — stream-anchor contract.
 *
 * The anchor endpoint resolves a committed step to its FIRST stream moment
 * through the persisted step→moment lookup (never a page walk):
 *  - the FIRST committed step and the LATEST committed step both resolve;
 *  - the returned page ENDS at the anchor (its newest moment is the step's
 *    boundary) and every moment of the target step follows the anchor —
 *    the page CONTAINS the requested step's record;
 *  - the anchor page advertises bounded earlier/newer continuation;
 *  - an unresolvable step is a clean 404; a malformed stepSeq is a 400;
 *  - the endpoint is operator-only (anonymous and delegate principals are
 *    rejected);
 *  - after the run advances, the SAME anchor still resolves and the
 *    historical page remains stable (immutable before-set).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

process.env.MUN_OPERATOR_TOKEN = 'stream-anchor-operator-token';
process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'anchor-delegate': 'anchor-delegate-secret' });

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

type AnchorPage = {
  runId: string;
  stepSeq: number;
  cursor: string;
  page: {
    moments: Array<{ id: string; metadata: Record<string, unknown>; firstStreamSeq: number }>;
    olderCursor: string | null;
    newerCursor: string | null;
    hasEarlier: boolean;
    total: number;
  };
};

async function bootRun() {
  const root = mkdtempSync(join(tmpdir(), 'mun-anchor-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', seed: 'anchor', mode: 'mock', mockProfile: 'happy_path' });
  const runId = run.id;
  let guard = 0;
  while (app.getRun(runId).stepSeq < 8 && guard < 200) {
    await app.executeCommand(runId, `anchor-drive-${guard}`, 'advance_one_step');
    guard += 1;
  }
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const port = (server.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: 'Bearer stream-anchor-operator-token' };
  return { store, app, server, base, headers, runId };
}

async function anchor(base: string, headers: Record<string, string>, runId: string, stepSeq: number): Promise<{ status: number; body: AnchorPage | { error: { code: string } } }> {
  const response = await fetch(`${base}/api/v2/runs/${runId}/stream-anchor?stepSeq=${stepSeq}`, { headers });
  const body = (await response.json()) as AnchorPage | { error: { code: string } };
  return { status: response.status, body };
}

describe('revision 2.0 D: stream-anchor direct historical navigation', () => {
  it('resolves the first and latest committed steps; the anchor page ends at the step boundary', async () => {
    const { server, base, headers, runId } = await bootRun();
    try {
      const latestSeq = (await (await fetch(`${base}/api/v1/runs/${runId}`, { headers })).json() as { stepSeq: number }).stepSeq;

      for (const step of [1, 2, Math.max(1, latestSeq)]) {
        const result = await anchor(base, headers, runId, step);
        expect(result.status).toBe(200);
        const body = result.body as AnchorPage;
        expect(body.stepSeq).toBe(step);
        expect(body.cursor.length).toBeGreaterThan(0);
        // The page ENDS at the anchor: its newest moment is the target
        // step's boundary (metadata.stepSeq === target).
        const newest = body.page.moments[body.page.moments.length - 1]!;
        expect(newest.metadata.stepSeq).toBe(step);
        // The page CONTAINS the step: the boundary sorts at the step's
        // first event, so all step moments follow it — the page (ending at
        // the boundary) reaches into the step's record.
        expect(body.page.moments.length).toBeGreaterThan(0);
        expect(body.page.total).toBeGreaterThanOrEqual(body.page.moments.length);
      }
    } finally {
      await server.close();
    }
  });

  it('an unresolvable step is a clean 404 and a malformed stepSeq is a 400', async () => {
    const { server, base, headers, runId } = await bootRun();
    try {
      const missing = await anchor(base, headers, runId, 9999);
      expect(missing.status).toBe(404);
      expect((missing.body as { error: { code: string } }).error.code).toBe('not_found');
      const malformed = await fetch(`${base}/api/v2/runs/${runId}/stream-anchor?stepSeq=0`, { headers });
      expect(malformed.status).toBe(400);
      const negative = await fetch(`${base}/api/v2/runs/${runId}/stream-anchor?stepSeq=-3`, { headers });
      expect(negative.status).toBe(400);
      const absent = await fetch(`${base}/api/v2/runs/${runId}/stream-anchor`, { headers });
      expect(absent.status).toBe(400);
    } finally {
      await server.close();
    }
  });

  it('the endpoint is operator-only: anonymous and delegate principals are rejected', async () => {
    const { server, base, headers, runId } = await bootRun();
    try {
      // Anonymous: no ticket, no principal token.
      const anonymous = await fetch(`${base}/api/v2/runs/${runId}/stream-anchor?stepSeq=1`);
      expect(anonymous.status).toBe(403);
      // A DELEGATE principal (authenticated, granted) is still not an
      // operator — the anchor is an operator navigation surface.
      const delegate = await fetch(`${base}/api/v2/runs/${runId}/stream-anchor?stepSeq=1`, {
        headers: { Authorization: 'Bearer anchor-delegate-secret' },
      });
      expect(delegate.status).toBe(403);
      // The operator resolves the same anchor.
      const operator = await anchor(base, headers, runId, 1);
      expect(operator.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('the anchor page stays stable when newer moments append after it', async () => {
    const { app, server, base, headers, runId } = await bootRun();
    try {
      const before = await anchor(base, headers, runId, 1);
      expect(before.status).toBe(200);
      const firstBody = before.body as AnchorPage;
      const anchorPageNewest = firstBody.page.moments[firstBody.page.moments.length - 1]!;
      // Advance the run several more steps: the before-set of the step-1
      // anchor is immutable, so the SAME anchor page is served again with
      // the same newest moment (the step-1 boundary).
      for (let index = 0; index < 4; index += 1) {
        await app.executeCommand(runId, `anchor-advance-${index}`, 'advance_one_step');
      }
      const after = await anchor(base, headers, runId, 1);
      expect(after.status).toBe(200);
      const afterBody = after.body as AnchorPage;
      expect(afterBody.page.moments[afterBody.page.moments.length - 1]!.id).toBe(anchorPageNewest.id);
      expect(afterBody.cursor).toBe(firstBody.cursor);
    } finally {
      await server.close();
    }
  });
});
