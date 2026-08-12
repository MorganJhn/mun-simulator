/**
 * §corrective post-9afd2cc §15/§16: stream-viewer equivalence regression.
 *
 * The connected-browser contract: a viewer that applies every published
 * live event (the SSE route's applyForSse) must observe EXACTLY the same
 * stream projection as an unattended server whose projector is healed by
 * the polling publisher. The original flake dropped whole moment kinds
 * (e.g. question_exchange 0 vs 4) when the live path was open; this suite
 * pins the equivalence across a full scripted run — including a
 * presentation session with bounded question exchanges — and stresses
 * applyForSse's replay branches with deterministic out-of-order delivery.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  HarnessDatabase,
  SqliteWorkerLeaseRepository,
  decodeMomentCursor,
  type CommitEffects,
} from '../../packages/persistence/src/index.js';
import { HarnessApplication, type StreamSnapshotPage } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import type { ProposedDocumentCommit } from '../../packages/application/src/document-service.js';
import type { ProjectionAudience } from '../../packages/application/src/visibility.js';
import type { LiveUpdateEnvelope, StreamMoment } from '../../apps/web/src/types.js';
import type { FastifyInstance } from 'fastify';

const PROJECTOR = 'committee-stream-v1';
const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');
const SEED = 'viewer-equivalence-2026';

// §Phase A: the live SSE edge is operator-guarded (no anonymous stream).
process.env.MUN_OPERATOR_TOKEN = 'viewer-equivalence-operator-token';

const now = (): string => new Date().toISOString();

/** Commit a document-service proposal directly through a fenced attempt
 * (the Phase-3 test seam — a committed step requires its owning attempt). */
function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: ProposedDocumentCommit['events'], effects: CommitEffects): void {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: now() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, type, 'running', owner, acquired.epoch, 0, null, now(), null, null);
  store.setActiveAttempt(runId, attemptId, owner);
  store.commitStep(runId, type, summary, { phase: run.phase, state: store.state(runId), events, effects, attempt: { id: attemptId } });
  leases.release(runId, owner, acquired.epoch);
}

async function seedApprovedDraftResolution(store: HarnessDatabase, app: HarnessApplication, runId: string): Promise<string> {
  const chair = store.delegates(runId)[0]!;
  const created = app.documents.createDocument({ runId, delegateId: chair.id, documentType: 'draft_resolution', title: 'Transparency and verification measures', topic: 'Transparency and verification measures', context: 'preparation' });
  commitDirect(store, runId, 'document.created', 'document.created', created.events, created.effects);
  const documentId = created.effects.documentCreates![0]!.id;
  for (const sponsor of [store.delegates(runId)[0]!, store.delegates(runId)[1]!]) {
    const role = app.documents.setRoles({ runId, documentId, delegateId: sponsor.id, role: 'sponsor', action: 'add' });
    commitDirect(store, runId, 'document.role_changed', 'document.role_changed', role.events, role.effects);
  }
  const revision = app.documents.listRevisions(runId, documentId).find((item) => item.revision === 0)!;
  const submitted = app.documents.submitDocument({ runId, documentId, delegateId: chair.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
  commitDirect(store, runId, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
  const approved = app.documents.reviewDraftResolution({ runId, delegateId: chair.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/1' });
  commitDirect(store, runId, 'document.approved', 'document.approved', approved.events, approved.effects);
  return documentId;
}

/**
 * Run the presentation scenario to completion with a scripted engine.
 * `viewer` selects the live-path arm:
 *  - 'none': the projection is healed only by the polling publisher.
 *  - 'live': every fanned event is ALSO applied via applyForSse (the SSE
 *    route's path) as it arrives.
 *  - 'reordered': live application is delayed and flushed in deterministic
 *    REVERSE chunks, forcing applyForSse's replay/repair branches.
 * The final drain replays the FULL durable range (SSE Last-Event-ID
 * semantics) so both arms end at the durable tail deterministically.
 */
async function runScenario(viewer: 'none' | 'live' | 'reordered'): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-viewer-equiv-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'presentation-2024', seed: SEED, mode: 'mock', mockProfile: 'happy_path' });
  const runId = run.id;

  type LiveEvent = Parameters<Parameters<typeof app.spine.subscribe>[0]>[0];
  const buffered: LiveEvent[] = [];
  const flushReversed = (): void => {
    const chunk = buffered.splice(0, buffered.length);
    for (const event of chunk.reverse()) app.projector.applyForSse(event);
  };
  const listener = (event: LiveEvent): void => {
    if (event.runId !== runId) return;
    if (viewer === 'none') return;
    if (viewer === 'reordered') {
      buffered.push(event);
      if (buffered.length >= 25) flushReversed();
      return;
    }
    app.projector.applyForSse(event);
  };
  app.spine.subscribe(listener);

  const documentId = await seedApprovedDraftResolution(store, app, runId);

  const { leasedAdvance } = await import('../../packages/test-support/src/index.js');
  const provider = new DeterministicMockAdapter('happy_path', {
    motionByRosterPosition: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [index + 1, { motionType: 'present_draft_resolution' as const, draftResolutionId: documentId }])),
  });
  const engine = new SimulationEngine(store, provider);
  store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(runId);
  let runv = app.getRun(runId);
  let guard = 0;
  while (runv.status !== 'completed' && guard < 900) {
    await leasedAdvance(store, engine, runId);
    runv = app.getRun(runId);
    guard += 1;
  }
  if (runv.status !== 'completed') throw new Error(`The scripted run did not complete within 900 steps (phase ${runv.phase}).`);
  if (viewer === 'reordered') flushReversed();

  // Deterministic final drain: replay the ENTIRE durable range through the
  // live publisher (SSE Last-Event-ID semantics). The polling publisher
  // heals the projection before fanout; the viewer listener applies each
  // replayed event through applyForSse.
  app.spine.publishStoredRange(runId, 0, app.spine.latestSeq(runId));

  return { store, app, runId };
}

/** Projection content WITHOUT run-hashed ids/titles: the connected viewer
 * and the unattended server must agree on every moment's shape and on its
 * durable stream position. */
function canonicalProjection(store: HarnessDatabase, runId: string): string[] {
  const rows = store.db.prepare(
    `SELECT kind,revision,status,visibility,hierarchy_level,first_stream_seq,last_stream_seq
     FROM stream_moments WHERE run_id=? AND projector_name=? ORDER BY first_stream_seq,last_stream_seq,id`,
  ).all(runId, PROJECTOR) as Array<{ kind: string; revision: number; status: string; visibility: string; hierarchy_level: string; first_stream_seq: number; last_stream_seq: number }>;
  return rows.map((row) => `${row.kind}|${row.revision}|${row.status}|${row.visibility}|${row.hierarchy_level}|${row.first_stream_seq}|${row.last_stream_seq}`);
}

/** Durable identity of a moment — the fields the HTTP envelope delta and
 * the projection rows both carry. */
function momentKey(m: StreamMoment): string {
  return `${m.kind}|${m.revision}|${m.status}|${m.visibility}|${m.firstStreamSeq}|${m.lastStreamSeq}`;
}

describe('stream-viewer live-path equivalence', () => {
  it('a connected viewer observes the identical projection as an unattended run', { timeout: 240_000 }, async () => {
    const unattended = await runScenario('none');
    const viewer = await runScenario('live');
    let server: FastifyInstance | undefined;
    try {
      const unattendedSeq = unattended.app.spine.latestSeq(unattended.runId);
      const viewerSeq = viewer.app.spine.latestSeq(viewer.runId);
      // Same scenario + seed + scripting ⇒ identical durable streams.
      expect(viewerSeq).toBe(unattendedSeq);
      expect(viewerSeq).toBeGreaterThan(0);

      const unattendedMoments = canonicalProjection(unattended.store, unattended.runId);
      const viewerMoments = canonicalProjection(viewer.store, viewer.runId);
      expect(viewerMoments).toHaveLength(unattendedMoments.length);
      expect(viewerMoments).toEqual(unattendedMoments);

      const kinds = new Set(unattendedMoments.map((line) => line.split('|')[0]!));
      // The original flake's missing kind must be present in a full run.
      expect(kinds.has('question_exchange')).toBe(true);
      expect(kinds.has('proceeding')).toBe(true);

      // §Phase A: the operator-audit HTTP stream and the app-level
      // committee public-record projection agree on the same timeline —
      // the operator stream carries the full projection, and the committee
      // record is its public/system subset in the same order.
      const { app, runId } = unattended;
      server = buildServer(app);
      await server.listen({ host: '127.0.0.1', port: 0 });
      const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
      const tail = app.spine.latestSeq(runId);
      const controller = new AbortController();
      // Real-clock guard: the frames arrive over a live fetch socket, so
      // deterministic time control cannot deliver them; the deadline only
      // bounds a stuck socket, never paces the assertions.
      const deadline = setTimeout(() => controller.abort(), 90_000);
      const response = await fetch(`${base}/api/v2/runs/${runId}/live?after=0`, { signal: controller.signal, headers: { authorization: `Bearer ${process.env.MUN_OPERATOR_TOKEN}` } });
      expect(response.ok).toBe(true);
      const reader = response.body!.getReader();
      const textDecoder = new TextDecoder();
      let buffer = '';
      let frames = 0;
      const streamMoments = new Map<string, string>();
      while (frames < tail) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += textDecoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const idLine = block.split('\n').find((line) => line.startsWith('id: '));
          const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
          if (idLine && dataLine) {
            frames += 1;
            const envelope = JSON.parse(dataLine.slice(6)) as LiveUpdateEnvelope;
            const moment = envelope.momentDelta?.moment;
            if (moment) streamMoments.set(moment.id, momentKey(moment));
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
      controller.abort();
      clearTimeout(deadline);
      expect(frames).toBe(tail);

      // The full operator-audit projection, walked page by page.
      const walkAll = (audience: ProjectionAudience): StreamMoment[] => {
        const all: StreamMoment[] = [];
        let cursor: string | null = null;
        for (let pageIndex = 0; ; pageIndex += 1) {
          const page: StreamSnapshotPage = pageIndex === 0
            ? app.streamSnapshot(runId, { limit: 200 }, audience)
            : app.streamSnapshot(runId, { limit: 200, before: decodeMomentCursor(cursor!) }, audience);
          all.push(...page.moments);
          if (page.olderCursor === null) break;
          cursor = page.olderCursor;
        }
        return all;
      };
      const fullMoments = walkAll('operator_audit');
      const recordMoments = walkAll('committee_public_record');
      // (a) The operator-audit HTTP stream carries exactly the operator-audit
      // projection — every moment, final revision, same durable positions.
      expect(fullMoments.length).toBeGreaterThan(0);
      expect(new Map(fullMoments.map((m) => [m.id, momentKey(m)]))).toEqual(streamMoments);
      // (b) The committee public-record projection is the public/system
      // subset of the operator timeline, in the same (first_stream_seq, id)
      // order.
      const sortKey = (m: StreamMoment): string => `${String(m.firstStreamSeq).padStart(10, '0')}|${m.id}`;
      const fullSorted = [...fullMoments].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
      const recordSorted = [...recordMoments].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
      expect(recordSorted.length).toBeGreaterThan(0);
      expect(recordSorted.map((m) => m.id)).toEqual(
        fullSorted.filter((m) => m.visibility === 'public' || m.visibility === 'system').map((m) => m.id),
      );
    } finally {
      await server?.close();
      viewer.app.close(); viewer.store.close();
      unattended.app.close(); unattended.store.close();
    }
  });

  it('out-of-order live delivery still converges to the unattended projection', { timeout: 240_000 }, async () => {
    const unattended = await runScenario('none');
    const reordered = await runScenario('reordered');
    try {
      expect(reordered.app.spine.latestSeq(reordered.runId)).toBe(unattended.app.spine.latestSeq(unattended.runId));
      expect(canonicalProjection(reordered.store, reordered.runId)).toEqual(canonicalProjection(unattended.store, unattended.runId));
    } finally {
      reordered.app.close(); reordered.store.close();
      unattended.app.close(); unattended.store.close();
    }
  });
});
