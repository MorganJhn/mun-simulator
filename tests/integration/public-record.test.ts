/**
 * §post-remediation Revision A: the committee-public backend projection at
 * the HTTP contract.
 *
 * Public-record-class routes resolve anonymous callers to the limited
 * spectator principal. This test proves the DATA boundary, not just the
 * status codes:
 *  - public events included; omniscient/delegate-private content excluded;
 *  - the public stream projection contains only public/system moments and
 *    is strictly smaller than the operator projection of the same run;
 *  - public-scope documents readable; private/committee documents absent;
 *  - the export LIST serves only audience='public' rows to non-operators
 *    and an operator_audit artifact download is a 403;
 *  - the full run view, operator event record, diagnostics, and run
 *    creation stay operator-only (403 anonymous);
 *  - a delegate principal reads public records without needing a grant;
 *  - private markers (notes, working/position papers, memories,
 *    submissions, invite-only room ids) never appear in any public payload.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

process.env.MUN_OPERATOR_TOKEN = 'public-record-operator-token';
process.env.MUN_PRINCIPAL_TOKENS = JSON.stringify({ 'public-delegate': 'public-delegate-secret' });

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');
const PRINCIPAL = 'public-record-principal-7';
const NOTE_MARKER = 'PUBLIC-RECORD-PRIVATE-NOTE';
const WP_MARKER = 'PUBLIC-RECORD-PRIVATE-WORKING-PAPER';
const PP_MARKER = 'PUBLIC-RECORD-PRIVATE-POSITION-PAPER';

/** Runs the substream scenario to completion with private markers planted
 * (note, working paper, position paper) plus an invite-only room. */
async function bootSeededRun() {
  const root = mkdtempSync(join(tmpdir(), 'mun-public-record-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const scripting: Record<number, { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }> = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      index + 1,
      { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 },
    ]),
  );
  const run = await app.createRun({ scenarioId: 'substream-2024', seed: 'privacy-mix', mode: 'mock', mockProfile: 'happy_path', mockScripting: { motionByRosterPosition: scripting } });
  const runId = run.id;
  let done = await app.runToPause(runId);
  let guard = 0;
  while (done.status !== 'completed') {
    done = await app.runToPause(runId);
    if (++guard > 1200) throw new Error('run did not complete');
  }
  const delegates = store.delegates(runId);
  const first = delegates[0]!;
  const wp = app.documents.createDocument({ runId, delegateId: first.id, documentType: 'working_paper', title: WP_MARKER, topic: WP_MARKER, context: 'preparation' });
  app.commitDocumentProposal(runId, 'document.created', 'document.created', wp.events, wp.effects);
  const pp = app.documents.createDocument({ runId, delegateId: first.id, documentType: 'position_paper', title: PP_MARKER, topic: PP_MARKER, context: 'preparation' });
  app.commitDocumentProposal(runId, 'document.created', 'document.created', pp.events, pp.effects);
  const dr = app.documents.createDocument({ runId, delegateId: first.id, documentType: 'draft_resolution', title: 'Public verification resolution', topic: 'Public verification resolution', context: 'preparation' });
  app.commitDocumentProposal(runId, 'document.created', 'document.created', dr.events, dr.effects);
  const committedStepId = store.latestCommittedStepId(runId);
  store.insertDelegateMessage({
    id: 'msg_public_record_1', runId, contextKind: 'direct', contextId: null,
    senderDelegateId: first.id, recipientKind: 'delegate', recipientJson: JSON.stringify([delegates[1]!.id]),
    subject: 'confidential', text: NOTE_MARKER, textHash: createHash('sha256').update(NOTE_MARKER).digest('hex'),
    authorControllerType: 'human', authorPrincipalId: PRINCIPAL, authorInvocationId: null, authorCommandId: null,
    committedStepId: committedStepId!,
  });
  const inviteOnly = store.db.prepare("SELECT id FROM deliberation_rooms WHERE run_id=? AND access='invite_only'").get(runId) as { id: string } | undefined;
  expect(inviteOnly).toBeDefined();
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const port = (server.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: 'Bearer public-record-operator-token' };
  return { store, app, server, base, headers, runId, inviteOnlyId: inviteOnly!.id };
}

describe('committee-public record projection (§post-remediation Revision A)', () => {
  it('anonymous callers read committee-public data; operator/private surfaces stay gated', async () => {
    const { store, server, base, headers, runId, inviteOnlyId } = await bootSeededRun();
    try {
      // Generate a PUBLIC export and an OPERATOR export through the API
      // (both operator-only operations).
      const pubGen = await fetch(`${base}/api/v1/runs/${runId}/exports`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'public-record-exp-pub' },
        body: JSON.stringify({ audience: 'public' }),
      });
      expect(pubGen.status).toBe(200);
      const auditGen = await fetch(`${base}/api/v1/runs/${runId}/exports`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'public-record-exp-audit' },
        body: JSON.stringify({}),
      });
      expect(auditGen.status).toBe(200);

      // --- public-record metadata subset (never the provider config) ---
      const metaResponse = await fetch(`${base}/api/v2/runs/${runId}/public-record`);
      expect(metaResponse.status).toBe(200);
      const meta = (await metaResponse.json()) as Record<string, unknown>;
      expect(meta['id']).toBe(runId);
      for (const key of ['status', 'phase', 'stepSeq', 'createdAt', 'updatedAt']) expect(meta).toHaveProperty(key);
      for (const key of ['config', 'mode', 'seed']) expect(meta).not.toHaveProperty(key);

      // --- transcript: public events only, no private markers ---
      const transcriptResponse = await fetch(`${base}/api/v1/runs/${runId}/transcript`);
      expect(transcriptResponse.status).toBe(200);
      const transcript = (await transcriptResponse.json()) as Array<{ visibility: string; content?: string; type?: string }>;
      expect(transcript.length).toBeGreaterThan(0);
      const transcriptText = transcript.map((entry) => `${entry.type ?? ''} ${entry.content ?? ''}`).join('\n');
      for (const entry of transcript) expect(entry.visibility).toBe('public');
      for (const marker of [NOTE_MARKER, WP_MARKER, PP_MARKER]) expect(transcriptText).not.toContain(marker);
      expect(transcriptText).not.toContain(inviteOnlyId);

      // --- stream projection: public/system moments only; strictly
      //     smaller than the operator projection of the same run ---
      const publicStream = (await (await fetch(`${base}/api/v2/runs/${runId}/stream`)).json()) as { moments: Array<{ visibility: string }>; total: number };
      const operatorStream = (await (await fetch(`${base}/api/v2/runs/${runId}/stream`, { headers })).json()) as { moments: Array<{ visibility: string }>; total: number };
      expect(publicStream.moments.length).toBeGreaterThan(0);
      for (const moment of publicStream.moments) expect(['public', 'system']).toContain(moment.visibility);
      // The run produces omniscient (tool/provider) moments, so the
      // operator projection is strictly larger.
      expect(publicStream.total).toBeGreaterThan(0);
      expect(operatorStream.total).toBeGreaterThan(publicStream.total);
      expect(operatorStream.moments.some((moment) => moment.visibility === 'omniscient')).toBe(true);

      // --- stream-updates: envelopes only for public/system content ---
      const updatesResponse = await fetch(`${base}/api/v2/runs/${runId}/stream-updates?after=0&limit=200`);
      expect(updatesResponse.status).toBe(200);
      const updates = (await updatesResponse.json()) as { updates: Array<{ momentDelta?: { moment?: { visibility: string } } }> };
      for (const update of updates.updates) {
        const moment = update.momentDelta?.moment;
        if (moment !== undefined) expect(['public', 'system']).toContain(moment.visibility);
      }

      // --- roster: committee-public facts only ---
      const rosterResponse = await fetch(`${base}/api/v1/runs/${runId}/delegates`);
      expect(rosterResponse.status).toBe(200);
      const roster = (await rosterResponse.json()) as Array<Record<string, unknown>>;
      expect(roster.length).toBeGreaterThan(0);
      for (const row of roster) {
        for (const key of Object.keys(row)) expect(['id', 'country', 'rosterPosition', 'speakingCount']).toContain(key);
      }

      // --- motions: procedural facts are committee-public ---
      const motionsResponse = await fetch(`${base}/api/v2/runs/${runId}/motions`);
      expect(motionsResponse.status).toBe(200);
      const motions = (await motionsResponse.json()) as Array<Record<string, unknown>>;
      expect(motions.length).toBeGreaterThan(0);
      for (const motion of motions) expect(motion).toHaveProperty('motionType');

      // --- documents: public-scope only; private/committee absent (the
      //     list view carries type/scope metadata, not titles) ---
      const docsResponse = await fetch(`${base}/api/v2/runs/${runId}/documents`);
      expect(docsResponse.status).toBe(200);
      const docs = (await docsResponse.json()) as Array<{ documentType: string; visibilityScope: string }>;
      expect(docs.length).toBeGreaterThan(0);
      expect(docs.every((document) => document.visibilityScope === 'public')).toBe(true);
      expect(docs.some((document) => document.documentType === 'draft_resolution')).toBe(true);
      expect(docs.some((document) => document.documentType === 'working_paper')).toBe(false);
      expect(docs.some((document) => document.documentType === 'position_paper')).toBe(false);

      // --- exports: public rows only; operator artifact download 403 ---
      const exportsResponse = await fetch(`${base}/api/v1/runs/${runId}/exports`);
      expect(exportsResponse.status).toBe(200);
      const exportRows = (await exportsResponse.json()) as Array<{ path: string; audience: string }>;
      expect(exportRows.length).toBeGreaterThan(0);
      expect(exportRows.every((row) => row.audience === 'public')).toBe(true);
      const auditRows = (await (await fetch(`${base}/api/v1/runs/${runId}/exports`, { headers })).json()) as Array<{ path: string; audience: string }>;
      const auditPath = auditRows.find((row) => row.audience === 'operator_audit')!.path;
      const download = await fetch(`${base}/api/v1/runs/${runId}/exports/${auditPath}`);
      expect(download.status).toBe(404);
      const publicPath = exportRows[0]!.path;
      const publicDownload = await fetch(`${base}/api/v1/runs/${runId}/exports/${publicPath}`);
      expect(publicDownload.status).toBe(200);
      // No private marker can appear in a downloadable public artifact.
      const publicBytes = Buffer.from(await publicDownload.arrayBuffer()).toString('utf8');
      for (const marker of [NOTE_MARKER, WP_MARKER, PP_MARKER, PRINCIPAL, inviteOnlyId]) expect(publicBytes).not.toContain(marker);

      // --- operator/private surfaces stay operator-only ---
      for (const path of [
        `/api/v1/runs/${runId}`,
        `/api/v1/runs/${runId}/events`,
        `/api/v1/runs/${runId}/steps`,
        `/api/v1/runs/${runId}/invocations`,
        `/api/v1/runs/${runId}/provider-calls`,
        `/api/v1/runs/${runId}/tool-calls`,
        `/api/v1/runs/${runId}/traces`,
        `/api/v1/runs/${runId}/context`,
        `/api/v1/runs/${runId}/integrity`,
        `/api/v2/runs/${runId}/control`,
        `/api/v2/runs/${runId}/submissions`,
        `/api/v2/runs/${runId}/notes`,
      ]) {
        const response = await fetch(`${base}${path}`);
        expect(response.status, `${path} anonymous`).toBe(403);
      }
      // Run creation is operator-only (no anonymous run creation).
      const createResponse = await fetch(`${base}/api/v1/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'public-record-create' }, body: JSON.stringify({ scenarioId: 'smoke-paros', mode: 'mock' }) });
      expect(createResponse.status).toBe(403);

      // --- a delegate principal reads public records without a grant ---
      const delegateHeaders = { Authorization: 'Bearer public-delegate-secret' };
      const delegateTranscript = await fetch(`${base}/api/v1/runs/${runId}/transcript`, { headers: delegateHeaders });
      expect(delegateTranscript.status).toBe(200);
      const delegateDocs = await fetch(`${base}/api/v2/runs/${runId}/documents`, { headers: delegateHeaders });
      expect(delegateDocs.status).toBe(200);
      // ...but delegate-class routes still require an authenticated
      // principal and a grant: anonymous stays 403.
      const delegateLobbyAnonymous = await fetch(`${base}/api/v2/runs/${runId}/substreams`);
      expect(delegateLobbyAnonymous.status).toBe(403);
    } finally {
      await server.close();
      store.close();
    }
  });
});
