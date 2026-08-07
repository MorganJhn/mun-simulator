/**
 * §remediation 4: procedural Chair authority is protected by backend
 * authorization.
 *
 * `POST /chair-commands` and `GET /chair-capabilities` require an
 * authenticated operator principal. The gate runs BEFORE idempotency
 * reservation, validation, or any store insert, so an unauthorized caller
 * leaves every command table untouched.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { ChairCapabilities, ChairCommandRequest, ProceduralPhase, RunView } from '../../packages/contracts/src/index.js';

const OPERATOR_TOKEN = 'chair-security-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

const SCENARIOS = resolve(process.cwd(), 'scenarios');

interface Fixture {
  store: HarnessDatabase;
  app: HarnessApplication;
  run: RunView;
  server: ReturnType<typeof buildServer>;
}

async function setup(seed = 'chair-security'): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'mun-chair-sec-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  // Drive preparation to the motion window.
  for (let i = 0; i < 40 && app.getRun(run.id).phase !== 'motion_window'; i += 1) {
    await app.executeCommand(run.id, `sec-drive-${i}`, 'advance_one_step');
  }
  expect(app.getRun(run.id).phase).toBe('motion_window');
  const server = buildServer(app);
  return { store, app, run, server };
}

function expectationsFor(app: HarnessApplication, run: RunView): { expectedStepSeq: number; expectedPhase: ProceduralPhase; expectedControlRevision: number; expectedActiveSessionId: string | null } {
  const capabilities = app.chairCapabilities(run.id) as ChairCapabilities;
  return { expectedStepSeq: capabilities.stepSeq, expectedPhase: capabilities.phase, expectedControlRevision: capabilities.controlRevision, expectedActiveSessionId: capabilities.activeSessionId };
}

function tableCounts(store: HarnessDatabase, runId: string): { chairCommands: number; applicationCommands: number; resolutionSteps: number; runtimeEvents: number } {
  const count = (table: string): number => (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=?`).get(runId) as { n: number }).n;
  return {
    chairCommands: count('chair_commands'),
    applicationCommands: count('application_commands'),
    resolutionSteps: count('resolution_steps'),
    runtimeEvents: count('runtime_events'),
  };
}

describe('chair-command authorization', () => {
  it('rejects Chair commands without any authorization header (403, nothing recorded)', async () => {
    const { store, app, run, server } = await setup();
    const before = tableCounts(store, run.id);
    const capabilities = await server.inject({ method: 'GET', url: `/api/v2/runs/${run.id}/chair-capabilities` });
    expect(capabilities.statusCode).toBe(403);
    expect((capabilities.json() as { error: { code: string } }).error.code).toBe('visibility_forbidden');
    const request: ChairCommandRequest = { command: { action: 'open_unmoderated_caucus', purpose: 'Unauthorized attempt', totalDurationSeconds: 300 }, ...expectationsFor(app, app.getRun(run.id)) };
    const command = await server.inject({ method: 'POST', url: `/api/v2/runs/${run.id}/chair-commands`, headers: { 'idempotency-key': 'sec-no-auth' }, payload: request });
    expect(command.statusCode).toBe(403);
    expect((command.json() as { error: { code: string } }).error.code).toBe('visibility_forbidden');
    expect(tableCounts(store, run.id)).toEqual(before);
    await server.close();
    store.close();
  });

  it('rejects Chair commands with an invalid token and with X-MUN-View omniscient alone', async () => {
    const { store, app, run, server } = await setup();
    const before = tableCounts(store, run.id);
    const request: ChairCommandRequest = { command: { action: 'open_unmoderated_caucus', purpose: 'Spoofed attempt', totalDurationSeconds: 300 }, ...expectationsFor(app, app.getRun(run.id)) };
    const invalidToken = await server.inject({ method: 'POST', url: `/api/v2/runs/${run.id}/chair-commands`, headers: { 'idempotency-key': 'sec-bad-token', authorization: 'Bearer wrong-token' }, payload: request });
    expect(invalidToken.statusCode).toBe(403);
    const viewOnly = await server.inject({ method: 'POST', url: `/api/v2/runs/${run.id}/chair-commands`, headers: { 'idempotency-key': 'sec-view-only', 'x-mun-view': 'omniscient' }, payload: request });
    expect(viewOnly.statusCode).toBe(403);
    expect((viewOnly.json() as { error: { code: string } }).error.code).toBe('visibility_forbidden');
    expect(tableCounts(store, run.id)).toEqual(before);
    await server.close();
    store.close();
  });

  it('accepts a Chair command with a valid operator token', async () => {
    const { store, app, run, server } = await setup();
    const request: ChairCommandRequest = { command: { action: 'open_unmoderated_caucus', purpose: 'Authorized opening', totalDurationSeconds: 300 }, ...expectationsFor(app, app.getRun(run.id)) };
    const response = await server.inject({ method: 'POST', url: `/api/v2/runs/${run.id}/chair-commands`, headers: { 'idempotency-key': 'sec-valid-token', authorization: `Bearer ${OPERATOR_TOKEN}` }, payload: request });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { status: string }).status).toBe('accepted');
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM chair_commands WHERE run_id=?').get(run.id) as { n: number }).n).toBe(1);
    await server.close();
    store.close();
  });

  it('an unauthorized caller cannot adjourn a run', async () => {
    const { store, app, run, server } = await setup();
    const request: ChairCommandRequest = { command: { action: 'adjourn_committee', reason: 'Spoofed adjournment' }, ...expectationsFor(app, app.getRun(run.id)) };
    const response = await server.inject({ method: 'POST', url: `/api/v2/runs/${run.id}/chair-commands`, headers: { 'idempotency-key': 'sec-adjourn' }, payload: request });
    expect(response.statusCode).toBe(403);
    expect(app.getRun(run.id).status).not.toBe('completed');
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM chair_commands WHERE run_id=?').get(run.id) as { n: number }).n).toBe(0);
    await server.close();
    store.close();
  });

  it('an unauthorized caller cannot approve or reject a draft resolution', async () => {
    const { store, app, run, server } = await setup();
    // Seed an approved frozen draft resolution through the same fenced path
    // the e2e seam uses, so approve/reject commands have a target document.
    const chair = app.store.delegates(run.id)[0]!;
    const sponsor = app.store.delegates(run.id)[1]!;
    const created = app.documents.createDocument({ runId: run.id, delegateId: chair.id, documentType: 'draft_resolution', title: 'Security test resolution', topic: 'Security test resolution', context: 'preparation' });
    app.commitDocumentProposal(run.id, 'document.created', 'document.created', created.events, created.effects);
    const documentId = created.effects.documentCreates?.[0]?.id!;
    for (const delegate of [chair, sponsor]) {
      const role = app.documents.setRoles({ runId: run.id, documentId, delegateId: delegate.id, role: 'sponsor', action: 'add' });
      app.commitDocumentProposal(run.id, 'document.role_changed', 'document.role_changed', role.events, role.effects);
    }
    const revision = app.documents.listRevisions(run.id, documentId).find((item) => item.revision === 0)!;
    const submitted = app.documents.submitDocument({ runId: run.id, documentId, delegateId: chair.id, opportunityId: 'opp_sec_1', submittedRevision: 0, contentHash: revision.contentHash });
    app.commitDocumentProposal(run.id, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
    const approved = app.documents.reviewDraftResolution({ runId: run.id, delegateId: chair.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/SEC' });
    app.commitDocumentProposal(run.id, 'document.approved', 'document.approved', approved.events, approved.effects);

    const before = tableCounts(store, run.id);
    const approve: ChairCommandRequest = { command: { action: 'approve_draft_resolution', documentId, expectedRevision: 0 }, ...expectationsFor(app, app.getRun(run.id)) };
    const reject: ChairCommandRequest = { command: { action: 'reject_draft_resolution', documentId, expectedRevision: 0, rejectionCode: 'insufficient_sponsorship', summary: 'Spoofed rejection', revisable: false }, ...expectationsFor(app, app.getRun(run.id)) };
    for (const [key, body] of [['sec-approve', approve], ['sec-reject', reject]] as const) {
      const response = await server.inject({ method: 'POST', url: `/api/v2/runs/${run.id}/chair-commands`, headers: { 'idempotency-key': key }, payload: body });
      expect(response.statusCode).toBe(403);
    }
    expect(tableCounts(store, run.id)).toEqual(before);
    // The document stays submitted-free of Chair actions: status remains approved.
    expect(app.documents.get(run.id, documentId)!.status).toBe('approved');
    await server.close();
    store.close();
  });

  it('leaves every command table unchanged after a batch of unauthorized attempts', async () => {
    const { store, app, run, server } = await setup();
    const before = tableCounts(store, run.id);
    const request: ChairCommandRequest = { command: { action: 'open_consultation_of_whole', topic: 'Spoofed topic', totalDurationSeconds: 300, turnDurationSeconds: 60 }, ...expectationsFor(app, app.getRun(run.id)) };
    const attempts = [
      { headers: {}, payload: request },
      { headers: { authorization: 'Bearer bad' }, payload: request },
      { headers: { 'x-mun-view': 'omniscient' }, payload: request },
      { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` }, payload: { ...request, command: { action: 'open_unmoderated_caucus', purpose: 'x', totalDurationSeconds: 60 }, expectedStepSeq: request.expectedStepSeq + 1 } },
    ];
    for (const [index, attempt] of attempts.entries()) {
      const response = await server.inject({ method: 'POST', url: `/api/v2/runs/${run.id}/chair-commands`, headers: { 'idempotency-key': `sec-batch-${index}`, ...attempt.headers }, payload: attempt.payload });
      // The fourth attempt carries a valid token but a body that does not
      // match the current expectations — it must be a 409 stale, never a
      // side-effect-free success; the gate itself is proven by the others.
      expect(response.statusCode).toBe(index === 3 ? 409 : 403);
    }
    expect(tableCounts(store, run.id)).toEqual(before);
    await server.close();
    store.close();
  });
});
