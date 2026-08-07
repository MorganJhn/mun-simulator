/**
 * §audit API-04: serialization compatibility of the major v2 query
 * responses. Every endpoint is exercised over a real HTTP server (inject)
 * with the operator token; the live JSON must satisfy its authoritative
 * response schema — the same rigor the request bodies already get.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import {
  StreamSnapshotResponseSchema,
  StreamUpdatesResponseSchema,
  RunControlViewSchema,
  RunListResponseSchema,
  MotionsListResponseSchema,
  DocumentsListResponseSchema,
  ParticipationWindowsResponseSchema,
  SubstreamLobbyResponseSchema,
  SubstreamRoomResponseSchema,
  SubstreamMessagesResponseSchema,
  ErrorResponseSchema,
} from '../../packages/contracts/src/index.js';

const OPERATOR_TOKEN = 'api-response-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

describe('API response schemas (§API-04)', () => {
  async function boot() {
    const root = mkdtempSync(join(tmpdir(), 'mun-api-schema-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const server = await buildServer(app);
    const created = await server.inject({
      method: 'POST', url: '/api/v1/runs',
      headers: { 'idempotency-key': 'api-schema-create' },
      payload: { scenarioId: 'smoke-paros', mode: 'mock' },
    });
    const run = created.json() as { id: string };
    await app.executeCommand(run.id, 'api-schema-step', 'advance_one_step');
    const operator = { 'authorization': `Bearer ${OPERATOR_TOKEN}`, 'x-mun-view': 'omniscient' };
    return { server, app, run: run.id, operator, root, store };
  }

  it('stream snapshot, stream-updates and control responses match their schemas', async () => {
    const { server, run, operator } = await boot();
    const snapshot = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/stream?after=0&limit=50`, headers: operator });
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
    const { server, app, run, operator } = await boot();
    const runs = await server.inject({ method: 'GET', url: '/api/v1/runs', headers: operator });
    expect(runs.statusCode).toBe(200);
    expect(Value.Check(RunListResponseSchema, runs.json())).toBe(true);

    const motions = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/motions`, headers: operator });
    expect(motions.statusCode).toBe(200);
    expect(Value.Check(MotionsListResponseSchema, motions.json())).toBe(true);

    const documents = await server.inject({ method: 'GET', url: `/api/v2/runs/${run}/documents`, headers: operator });
    expect(documents.statusCode).toBe(200);
    expect(Value.Check(DocumentsListResponseSchema, documents.json())).toBe(true);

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
    const rooms = (lobby.json() as { rooms: Array<{ id: string }> }).rooms;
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
});
