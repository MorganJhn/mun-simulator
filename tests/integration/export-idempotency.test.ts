/**
 * §revision 2.0 F: export audience canonicalization before idempotency
 * hashing.
 *
 * The effective export audience must be resolved ONCE at the HTTP boundary:
 * the no-body form, `{}`, and `{"audience":"operator_audit"}` are
 * semantically identical and MUST canonicalize to the same command — replay
 * under the same Idempotency-Key returns the SAME completed result with no
 * conflict and no duplicate export. A genuinely different audience under
 * the same key is a real conflict (409 idempotency_conflict). Different
 * keys produce both projections with correct audience metadata, and the
 * public artifact download stays privacy-safe (Revision A protection).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

process.env.MUN_OPERATOR_TOKEN = 'export-idempotency-operator-token';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

interface ExportRowView {
  id: string;
  runId: string;
  audience: string;
  path: string;
  createdAt: string;
}

async function bootRun() {
  const root = mkdtempSync(join(tmpdir(), 'mun-export-idem-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', seed: 'export-idem', mode: 'mock', mockProfile: 'happy_path' });
  const runId = run.id;
  let guard = 0;
  while (app.getRun(runId).stepSeq < 3 && guard < 100) {
    await app.executeCommand(runId, `export-idem-drive-${guard}`, 'advance_one_step');
    guard += 1;
  }
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const port = (server.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: 'Bearer export-idempotency-operator-token' };
  return { store, app, server, base, headers, runId };
}

async function postExport(base: string, headers: Record<string, string>, runId: string, key: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}/api/v1/runs/${runId}/exports`, {
    method: 'POST',
    // A truly bodiless request must NOT carry Content-Type: application/json
    // — Fastify rejects an empty JSON body with FST_ERR_CTP_EMPTY_JSON_BODY.
    headers: body === undefined ? { ...headers, 'Idempotency-Key': key } : { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: body === undefined ? null : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function exportRows(base: string, headers: Record<string, string>, runId: string): Promise<ExportRowView[]> {
  const response = await fetch(`${base}/api/v1/runs/${runId}/exports`, { headers });
  expect(response.status).toBe(200);
  return (await response.json()) as ExportRowView[];
}

/** One generation = one export run = many file rows sharing a createdAt. */
function generationCount(rows: ExportRowView[]): number {
  return new Set(rows.map((row) => row.createdAt)).size;
}

describe('revision 2.0 F: canonical export audience idempotency', () => {
  it('equivalent operator-audit forms replay under one key with no conflict and no duplicate export', async () => {
    const { server, base, headers, runId } = await bootRun();
    try {
      const key = 'export-idem-equiv-1';
      const forms: Array<{ label: string; body?: unknown }> = [
        { label: 'no body' },
        { label: 'empty object', body: {} },
        { label: 'explicit operator_audit', body: { audience: 'operator_audit' } },
      ];
      const results: Array<{ label: string; status: number; body: unknown }> = [];
      for (const form of forms) {
        results.push({ label: form.label, ...await postExport(base, headers, runId, key, form.body) });
      }
      // Every replay succeeds and returns the SAME completed command result
      // (the canonical hash matches — no idempotency_conflict).
      for (const result of results) {
        expect(result.status).toBe(200);
        expect(JSON.stringify(result.body)).toBe(JSON.stringify(results[0]!.body));
      }
      // Exactly ONE export GENERATION exists for the run, and every row of
      // it is operator_audit.
      const rows = await exportRows(base, headers, runId);
      expect(generationCount(rows)).toBe(1);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.audience === 'operator_audit')).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('changing the audience under one key conflicts in both directions', async () => {
    const { server, base, headers, runId } = await bootRun();
    try {
      // operator_audit -> public
      const first = await postExport(base, headers, runId, 'export-idem-flip-1', { audience: 'operator_audit' });
      expect(first.status).toBe(200);
      const flipped = await postExport(base, headers, runId, 'export-idem-flip-1', { audience: 'public' });
      expect(flipped.status).toBe(409);
      expect((flipped.body as { error: { code: string } }).error.code).toBe('idempotency_conflict');
      // public -> operator_audit (inverse)
      const pub = await postExport(base, headers, runId, 'export-idem-flip-2', { audience: 'public' });
      expect(pub.status).toBe(200);
      const inverse = await postExport(base, headers, runId, 'export-idem-flip-2', { audience: 'operator_audit' });
      expect(inverse.status).toBe(409);
    } finally {
      await server.close();
    }
  });

  it('different keys produce both projections with correct audience metadata; the public artifact download stays privacy-safe', async () => {
    const { server, base, headers, runId } = await bootRun();
    try {
      const audit = await postExport(base, headers, runId, 'export-idem-keys-audit', { audience: 'operator_audit' });
      expect(audit.status).toBe(200);
      const pub = await postExport(base, headers, runId, 'export-idem-keys-public', { audience: 'public' });
      expect(pub.status).toBe(200);
      const rows = await exportRows(base, headers, runId);
      expect(generationCount(rows)).toBe(2);
      expect(new Set(rows.map((row) => row.audience))).toEqual(new Set(['operator_audit', 'public']));
      // The operator can download the public artifact; it contains no
      // operator/private markers (the public projection, not the audit one).
      const publicRow = rows.find((row) => row.audience === 'public')!;
      const download = await fetch(`${base}/api/v1/runs/${runId}/exports/${encodeURIComponent(publicRow.path)}`, { headers });
      expect(download.status).toBe(200);
      const text = await download.text();
      expect(text).not.toContain('NOTE_MARKER');
      expect(text).not.toContain('PRINCIPAL');
    } finally {
      await server.close();
    }
  });
});
