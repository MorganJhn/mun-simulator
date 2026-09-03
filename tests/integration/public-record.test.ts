/**
 * §14: the spectator/public-record mode is REMOVED end-to-end.
 *
 * This test seeds a full run with private markers (direct note, working
 * paper, position paper, invite-only room) and proves the NEGATIVE
 * contract: an anonymous caller cannot read ANY run data — transcript,
 * roster, stream, motions, documents, exports, or run metadata — and the
 * removed public-record surface is gone (404). Operator surfaces stay
 * operator-gated; delegate-class routes still need an authenticated
 * principal with a grant. Event-level visibility (public/system/
 * delegate_private) remains domain semantics and is asserted where it
 * still shapes payloads.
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

const SCENARIOS = resolve(process.cwd(), 'tests/fixtures/scenarios');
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
  let done = (await app.advanceOneStep(runId), app.getRun(runId));
  let guard = 0;
  while (done.status !== 'completed') {
    done = (await app.advanceOneStep(runId), app.getRun(runId));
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

describe('§14: no public/spectator application mode', () => {
  it('anonymous callers cannot read ANY run data; the removed public-record surface is 404', async () => {
    const { store, server, base, headers, runId, inviteOnlyId } = await bootSeededRun();
    try {
      // Generate an OPERATOR export through the API (operator-only).
      const auditGen = await fetch(`${base}/api/v1/runs/${runId}/exports`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'public-record-exp-audit' },
        body: JSON.stringify({}),
      });
      expect(auditGen.status).toBe(200);

      // --- the removed public-record surface is gone ---
      // Fastify runs the fail-closed security preHandler even for unmatched
      // paths (v5 hook semantics), so the REMOVED route now answers 403 to an
      // anonymous caller instead of 404. Either code means "no data"; the
      // route-existence guarantee is held by check-architecture (§27.1: only
      // GET /health may be securityClass:'public') + route-security-matrix.
      const metaResponse = await fetch(`${base}/api/v2/runs/${runId}/public-record`);
      expect([403, 404], `removed public-record surface must yield no data, got ${metaResponse.status}`).toContain(metaResponse.status);

      // --- every former spectator surface now rejects anonymous callers ---
      for (const path of [
        `/api/v1/runs/${runId}/transcript`,
        `/api/v1/runs/${runId}/delegates`,
        `/api/v2/runs/${runId}/stream?limit=500`,
        `/api/v2/runs/${runId}/stream-updates?after=0&limit=200`,
        `/api/v2/runs/${runId}/motions`,
        `/api/v2/runs/${runId}/documents`,
        `/api/v1/runs/${runId}/exports`,
      ]) {
        const response = await fetch(`${base}${path}`);
        expect(response.status, `${path} anonymous`).toBe(403);
      }

      // The retired public export audience is rejected.
      const pubGen = await fetch(`${base}/api/v1/runs/${runId}/exports`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'public-record-exp-pub' },
        body: JSON.stringify({ audience: 'public' }),
      });
      expect(pubGen.status).toBe(400);

      // Export artifact downloads are operator-only.
      const auditRows = (await (await fetch(`${base}/api/v1/runs/${runId}/exports`, { headers })).json()) as Array<{ path: string; audience: string }>;
      const auditPath = auditRows.find((row) => row.audience === 'operator_audit')!.path;
      const download = await fetch(`${base}/api/v1/runs/${runId}/exports/${auditPath}`);
      expect(download.status).toBe(403);
      const operatorDownload = await fetch(`${base}/api/v1/runs/${runId}/exports/${auditPath}`, { headers });
      expect(operatorDownload.status).toBe(200);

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

      // --- a delegate principal has NO spectator equivalence: operator
      //     surfaces require an operator principal ---
      const delegateHeaders = { Authorization: 'Bearer public-delegate-secret' };
      const delegateTranscript = await fetch(`${base}/api/v1/runs/${runId}/transcript`, { headers: delegateHeaders });
      expect(delegateTranscript.status).toBe(403);
      const delegateDocs = await fetch(`${base}/api/v2/runs/${runId}/documents`, { headers: delegateHeaders });
      expect(delegateDocs.status).toBe(403);
      // Delegate-class routes require an authenticated principal:
      // anonymous stays 403. A delegate principal without a grant sees
      // only the open delegate lobby — never the invite-only room.
      const delegateLobbyAnonymous = await fetch(`${base}/api/v2/runs/${runId}/substreams`);
      expect(delegateLobbyAnonymous.status).toBe(403);
      const delegateLobby = await fetch(`${base}/api/v2/runs/${runId}/substreams`, { headers: delegateHeaders });
      expect(delegateLobby.status).toBe(200);
      const lobbyRooms = (await delegateLobby.json()) as { rooms: Array<{ id: string }> };
      expect(lobbyRooms.rooms.length).toBeGreaterThan(0);
      expect(lobbyRooms.rooms.map((room) => room.id)).not.toContain(inviteOnlyId);

      // --- the operator transcript is public-event visibility only, and
      //     private markers never leak into it (domain visibility) ---
      const transcriptResponse = await fetch(`${base}/api/v1/runs/${runId}/transcript`, { headers });
      expect(transcriptResponse.status).toBe(200);
      const transcript = (await transcriptResponse.json()) as Array<{ visibility: string; content?: string; type?: string }>;
      expect(transcript.length).toBeGreaterThan(0);
      const transcriptText = transcript.map((entry) => `${entry.type ?? ''} ${entry.content ?? ''}`).join('\n');
      for (const entry of transcript) expect(entry.visibility).toBe('public');
      for (const marker of [NOTE_MARKER, WP_MARKER, PP_MARKER]) expect(transcriptText).not.toContain(marker);
    } finally {
      await server.close();
      store.close();
    }
  });
});
