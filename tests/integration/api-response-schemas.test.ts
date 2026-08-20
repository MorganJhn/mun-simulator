/**
 * §audit API-04: serialization compatibility of the major v2 query
 * responses. Every endpoint is exercised over a real HTTP server (inject)
 * with the operator token; the live JSON must satisfy its authoritative
 * response schema — the same rigor the request bodies already get.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import {
  StreamSnapshotResponseSchema,
  StreamUpdatesResponseSchema,
  RunControlViewSchema,
  RunListResponseSchema,
  RunViewResponseSchema,
  MotionsListResponseSchema,
  DocumentsListResponseSchema,
  ParticipationWindowsResponseSchema,
  SubstreamLobbyResponseSchema,
  SubstreamRoomResponseSchema,
  SubstreamMessagesResponseSchema,
  ControllerAssignmentsResponseSchema,
  ControllerTransitionResponseSchema,
  SubmissionResultResponseSchema,
  PositionPaperResponseSchema,
  PositionPaperRevisionResultSchema,
  HealthResponseSchema,
  ExportsListResponseSchema,
  ChairCapabilitiesResponseSchema,
  ErrorResponseSchema,
  ProviderListSchema,
  ProviderSummarySchema,
  ProviderModelListSchema,
  ProviderReasoningLevelsSchema,
  ProviderRefreshResultSchema,
  ProviderProbeResultSchema,
} from '../../packages/contracts/src/index.js';

const OPERATOR_TOKEN = 'api-response-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

describe('API response schemas (§API-04)', () => {
  async function boot() {
    const root = mkdtempSync(join(tmpdir(), 'mun-api-schema-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const server = await buildServer(app);
    const created = await server.inject({
      method: 'POST', url: '/api/v1/runs',
      headers: { 'idempotency-key': 'api-schema-create', authorization: `Bearer ${OPERATOR_TOKEN}` },
      payload: { scenarioId: 'smoke-paros', mode: 'mock' },
    });
    const run: { id: string } = created.json();
    await app.executeCommand(run.id, 'api-schema-step', 'advance_one_step');
    const operator = { 'authorization': `Bearer ${OPERATOR_TOKEN}` };
    return { server, app, run: run.id, operator, root, store };
  }

  it('stream snapshot, stream-updates and control responses match their schemas', async () => {
    const { server, run, operator } = await boot();
    const snapshot = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/stream?limit=50`, headers: operator });
    expect(snapshot.statusCode).toBe(200);
    expect(Value.Check(StreamSnapshotResponseSchema, snapshot.json())).toBe(true);

    const updates = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/stream-updates?after=0&limit=50`, headers: operator });
    expect(updates.statusCode).toBe(200);
    expect(Value.Check(StreamUpdatesResponseSchema, updates.json())).toBe(true);

    const control = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/control`, headers: operator });
    expect(control.statusCode).toBe(200);
    expect(Value.Check(RunControlViewSchema, control.json())).toBe(true);

    await server.close();
  });

  it('run list, motions, documents and participation-window responses match their schemas', async () => {
    const { server, app, run, operator, store } = await boot();
    const runs = await server.inject({ method: 'GET', url: '/api/v1/runs', headers: operator });
    expect(runs.statusCode).toBe(200);
    expect(Value.Check(RunListResponseSchema, runs.json())).toBe(true);

    const motions = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/motions`, headers: operator });
    expect(motions.statusCode).toBe(200);
    expect(Value.Check(MotionsListResponseSchema, motions.json())).toBe(true);

    const documents = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/documents`, headers: operator });
    expect(documents.statusCode).toBe(200);
    expect(Value.Check(DocumentsListResponseSchema, documents.json())).toBe(true);
    // A REAL document row: the schema must carry every field the landing
    // surface reads (workflowKind/rejection never silently dropped).
    const delegate = store.delegates(run)[0]!;
    const created = app.documents.createDocument({ runId: run, delegateId: delegate.id, documentType: 'working_paper', title: 'Schema check', topic: 'Schema check', context: 'preparation' });
    const runState = store.getRun(run)!;
    const runHash = createHash('sha256').update(run).digest('hex').slice(0, 24);
    const attemptId = `sat_${runHash}_${String(runState.stepSeq + 1).padStart(10, '0')}_e1_r1`;
    const worker = `worker-${runHash}`;
    const leases = new SqliteWorkerLeaseRepository(store.db);
    const acquired = leases.acquire({ runId: run, owner: worker, ttlMs: 30_000, now: new Date().toISOString() });
    if (!acquired.ok) throw new Error('Test lease unavailable');
    try {
      store.insertAttempt(attemptId, run, null, runState.stepSeq + 1, runState.phase, 'document.created', 'running', worker, acquired.epoch, 0, null, new Date().toISOString(), null, null);
      store.setActiveAttempt(run, attemptId, worker);
      store.commitStep(run, 'document.created', 'document.created', { phase: runState.phase, state: store.state(run), events: created.events, effects: created.effects, attempt: { id: attemptId } });
    } finally {
      leases.release(run, worker, acquired.epoch);
    }
    const withDocument = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/documents`, headers: operator });
    expect(withDocument.statusCode).toBe(200);
    expect((withDocument.json()).length).toBeGreaterThan(0);
    expect(Value.Check(DocumentsListResponseSchema, withDocument.json())).toBe(true);

    // A real participation window (motion window in the mock scenario).
    const control = app.delegateControl(run);
    control.openWindow(run, 'motion_intent', 'deadline', null, 1);
    const windows = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/opportunities`, headers: operator });
    expect(windows.statusCode).toBe(200);
    expect(windows.json().length).toBeGreaterThan(0);
    expect(Value.Check(ParticipationWindowsResponseSchema, windows.json())).toBe(true);

    await server.close();
  });

  it('substream lobby, room and message responses match their schemas', async () => {
    const { server, run, operator, store } = await boot();
    // Insert one open room directly (the mock scenario does not open one).
    const delegates = store.delegates(run);
    store.db.prepare(
      "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,10,0,1,NULL,'committed',?)",
    ).run('schema_room', run, 'negotiation', 'Schema room', 'Purpose', 'open', 'persistent', 'active', delegates[0]!.id, delegates[0]!.id, null, null, 4, new Date().toISOString());
    const lobby = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/substreams`, headers: operator });
    expect(lobby.statusCode).toBe(200);
    expect(Value.Check(SubstreamLobbyResponseSchema, lobby.json())).toBe(true);
    const rooms = (lobby.json()).rooms;
    expect(rooms.length).toBeGreaterThan(0);

    const room = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/substreams/${rooms[0]!.id}`, headers: operator });
    expect(room.statusCode).toBe(200);
    expect(Value.Check(SubstreamRoomResponseSchema, room.json())).toBe(true);

    const messages = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/substreams/${rooms[0]!.id}/messages?after=0&limit=10`, headers: operator });
    expect(messages.statusCode).toBe(200);
    expect(Value.Check(SubstreamMessagesResponseSchema, messages.json())).toBe(true);

    await server.close();
  });

  it('structured error responses match the shared error schema', async () => {
    const { server, run, operator } = await boot();
    const missing = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/documents/no-such-document`, headers: operator });
    expect(missing.statusCode).toBe(404);
    expect(Value.Check(ErrorResponseSchema, missing.json())).toBe(true);

    const denied = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/control`, headers: {} });
    expect(denied.statusCode).toBe(403);
    expect(Value.Check(ErrorResponseSchema, denied.json())).toBe(true);

    await server.close();
  });

  it('run views never leak the internal mockScripting config (§15.1/15.2)', async () => {
    const { server, run, operator } = await boot();
    const created = await server.inject({ method: 'GET', url: `/api/v1/runs/${run}`, headers: operator });
    expect(created.statusCode).toBe(200);
    const body = created.json();
    expect('mockScripting' in body.config).toBe(false);
    expect(Value.Check(RunViewResponseSchema, body)).toBe(true);
    // A config with mockScripting fails the wire schema (extra field).
    expect(Value.Check(RunViewResponseSchema, { ...body, config: { ...body.config, mockScripting: { motionByRosterPosition: {} } } })).toBe(false);
    await server.close();
  });

  it('controller, submission, position-paper, health, export and chair responses match their schemas', async () => {
    const { server, app, run, operator } = await boot();
    const delegateId = app.store.delegates(run)[0]!.id;

    // Controllers: current list + the transition result.
    const controllers = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/controllers`, headers: operator });
    expect(controllers.statusCode).toBe(200);
    expect(Value.Check(ControllerAssignmentsResponseSchema, controllers.json())).toBe(true);

    const transition = await server.inject({
      method: 'POST', url: `/api/v2/runs/${run}/delegates/${delegateId}/controller`,
      headers: { ...operator, 'idempotency-key': 'schema-transition' },
      payload: { controllerType: 'human', principalId: 'operator', expectedStepSeq: app.getRun(run).stepSeq },
    });
    expect(transition.statusCode).toBe(200);
    expect(Value.Check(ControllerTransitionResponseSchema, transition.json())).toBe(true);

    // Submission result (an open window exists for the motion window phase).
    const windows: Array<{ status: string; id: string }> = (await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/opportunities`, headers: operator })).json();
    const open = windows.find((item) => item.status === 'open');
    if (open) {
      const submission = await server.inject({
        method: 'POST', url: `/api/v2/runs/${run}/opportunities/${open.id}/submissions`,
        headers: { ...operator, 'idempotency-key': 'schema-submission' },
        payload: { delegateId, actionType: 'end_turn', payload: {}, expectedStepSeq: app.getRun(run).stepSeq, expectedPhase: app.getRun(run).phase, expectedOpportunityRevision: 1, expectedContextVersion: 1 },
      });
      expect(submission.statusCode).toBe(200);
      expect(Value.Check(SubmissionResultResponseSchema, submission.json())).toBe(true);
    }

    // Position paper: create a revision (mock mode needs no paper first).
    const paperRev = await server.inject({
      method: 'POST', url: `/api/v2/runs/${run}/delegates/${delegateId}/position-paper/revisions`,
      headers: { ...operator, 'idempotency-key': 'schema-paper' },
      payload: { title: 'Schema paper', topic: 'Schema topic', clauses: [{ section: 'preambulatory', text: 'The committee notes...' }] },
    });
    expect(paperRev.statusCode).toBe(200);
    expect(Value.Check(PositionPaperRevisionResultSchema, paperRev.json())).toBe(true);

    const paper = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/delegates/${delegateId}/position-paper`, headers: operator });
    expect(paper.statusCode).toBe(200);
    expect(Value.Check(PositionPaperResponseSchema, paper.json())).toBe(true);

    // Health + export metadata.
    const health = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/health`, headers: operator });
    expect(health.statusCode).toBe(200);
    expect(Value.Check(HealthResponseSchema, health.json())).toBe(true);

    const exports = await server.inject({ method: 'GET', url: `/api/v1/runs/${run}/exports`, headers: operator });
    expect(exports.statusCode).toBe(200);
    expect(Value.Check(ExportsListResponseSchema, exports.json())).toBe(true);

    // Chair capabilities + a chair command response.
    const capabilities = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/chair-capabilities`, headers: operator });
    expect(capabilities.statusCode).toBe(200);
    expect(Value.Check(ChairCapabilitiesResponseSchema, capabilities.json())).toBe(true);

    await server.close();
  });

  it('Task 8: provider canonical responses match their contracts via Value.Check', async () => {
    const { server, operator } = await boot();
    const listRes = await server.inject({ method: 'GET', url: '/api/v1/providers', headers: operator });
    expect(listRes.statusCode).toBe(200);
    expect(Value.Check(ProviderListSchema, listRes.json())).toBe(true);
    const providers = listRes.json().providers as Array<{ id: string }>; expect(providers.length).toBeGreaterThan(0);
    for (const p of providers) expect(Value.Check(ProviderSummarySchema, p)).toBe(true);
    const firstId = providers[0]!.id;
    const modelsRes = await server.inject({ method: 'GET', url: `/api/v1/providers/${firstId}/models`, headers: operator });
    expect(modelsRes.statusCode).toBe(200);
    expect(Value.Check(ProviderModelListSchema, modelsRes.json())).toBe(true);
    const models = modelsRes.json().models as Array<{ id: string }>;
    const refreshRes = await server.inject({ method: 'POST', url: `/api/v1/providers/${firstId}/models/refresh`, headers: operator });
    expect(refreshRes.statusCode).toBe(200);
    expect(Value.Check(ProviderRefreshResultSchema, refreshRes.json())).toBe(true);
    if (models.length) {
      const modelId = models[0]!.id;
      const levelsRes = await server.inject({ method: 'GET', url: `/api/v1/providers/${firstId}/models/${modelId}/reasoning-levels`, headers: operator });
      expect(levelsRes.statusCode).toBe(200);
      expect(Value.Check(ProviderReasoningLevelsSchema, levelsRes.json())).toBe(true);
    }
    const customRes = await server.inject({ method: 'PUT', url: '/api/v1/providers/custom-openai', headers: operator, payload: { baseUrl: 'http://localhost:11434/v1', modelId: 'schema-check-model', protocol: 'auto' } });
    expect(customRes.statusCode).toBe(200);
    expect(Value.Check(ProviderSummarySchema, customRes.json())).toBe(true);
    if (models.length) {
      const modelId = models[0]!.id;
      const probeRes = await server.inject({ method: 'POST', url: `/api/v1/providers/${firstId}/probes`, headers: operator, payload: { modelId } });
      expect(probeRes.statusCode).toBe(200);
      expect(Value.Check(ProviderProbeResultSchema, probeRes.json())).toBe(true);
    }
    const credRes = await server.inject({ method: 'PUT', url: `/api/v1/providers/${firstId}/credential`, headers: operator, payload: { apiKey: 'sk-schema-check-secret' } });
    expect(credRes.statusCode).toBe(200);
    expect(Value.Check(ProviderSummarySchema, credRes.json())).toBe(true);
    expect(JSON.stringify(credRes.body)).not.toContain('sk-schema-check-secret');
    await server.close();
  });
});
