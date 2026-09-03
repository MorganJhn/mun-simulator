/**
 * Step 4A §9-§14: the Phase 4 deliberation-room substrate rides inside the
 * existing audit export.
 *
 * A scripted substream-2024 run (12 delegates, unmoderated caucus motion on
 * every roster position) completes deterministically; the export must carry:
 *
 * - every Phase 4 record type (deliberation_room, deliberation_room_message,
 *   deliberation_room_membership, delegate_room_presence,
 *   deliberation_room_cycle_budget, room_participant_runtime,
 *   room_scheduler_decision, room_wake, document_workspace_link,
 *   delegate_action_opportunity);
 * - runtime_event rows with the §12 scope columns (scope/scope_id/room_seq)
 *   intact, room_seq monotonic within one room;
 * - room message rows with record_state 'committed' (committed = the
 *   authoritative §14 rule);
 * - a transcript that never carries room message text.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

const PHASE4_RECORD_TYPES = [
  'deliberation_room',
  'deliberation_room_message',
  'deliberation_room_membership',
  'delegate_room_presence',
  'deliberation_room_cycle_budget',
  'room_participant_runtime',
  'room_scheduler_decision',
  'room_wake',
  'document_workspace_link',
  'delegate_action_opportunity',
] as const;

async function scriptedSubstreamRun(): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-substream-export-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const script = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      index + 1,
      { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 },
    ]),
  );
  const run = await app.createRun({ scenarioId: 'substream-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'substream-e2e', mockScripting: { motionByRosterPosition: script } });
  let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  let guard = 0;
  while (done.status !== 'completed') {
    done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    if (++guard > 900) throw new Error('run did not complete');
  }
  return { store, app, runId: run.id };
}

interface ExportRecord { record_type: string; data: Record<string, unknown> }

function exportRecords(app: HarnessApplication, runId: string): { directory: string; records: ExportRecord[] } {
  const output = app.createExports(runId);
  const records = readFileSync(join(output.directory, 'trace.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ExportRecord);
  return { directory: output.directory, records };
}

describe('substream audit export (Step 4A §9-§14)', () => {
  it('exports every Phase 4 record type with committed room messages and scope-bearing runtime events', async () => {
    const { store, app, runId } = await scriptedSubstreamRun();
    const { directory, records } = exportRecords(app, runId);
    const byType = (type: string) => records.filter((record) => record.record_type === type);

    // §9: every Phase 4 table is present with a non-empty row set.
    for (const type of PHASE4_RECORD_TYPES) {
      expect(byType(type).length).toBeGreaterThan(0);
    }

    // §14: committed = authoritative. Room message rows are written only
    // inside a committed step, so every exported message is committed.
    for (const record of byType('deliberation_room_message')) {
      expect(record.data.record_state).toBe('committed');
      expect(record.data.authoritative).toBe(true);
    }

    // §12: runtime_event rows carry the scope columns; room_seq is monotonic
    // within one room (stream_seq stays globally monotonic).
    const substreamEvents = records.filter((record) => record.record_type === 'runtime_event' && record.data.scope === 'substream');
    expect(substreamEvents.length).toBeGreaterThan(0);
    const roomSeqs = new Map<string, number>();
    for (const record of substreamEvents) {
      expect(typeof record.data.scope_id).toBe('string');
      expect(String(record.data.scope_id).length).toBeGreaterThan(0);
      if (record.data.event_type === 'substream.message_committed') {
        const roomSeq = Number(record.data.room_seq);
        expect(Number.isInteger(roomSeq)).toBe(true);
        const previous = roomSeqs.get(String(record.data.scope_id)) ?? 0;
        expect(roomSeq).toBeGreaterThan(previous);
        roomSeqs.set(String(record.data.scope_id), roomSeq);
      }
    }

    // The persisted message count matches the exported one (same snapshot
    // discipline — one read transaction covers every table).
    const persistedMessages = store.roomMessages(runId).length;
    expect(byType('deliberation_room_message').length).toBe(persistedMessages);

    // §15/§17: the public transcript never carries room message text.
    const transcript = readFileSync(join(directory, 'transcript.md'), 'utf8');
    const messageTexts = byType('deliberation_room_message').map((record) => String(record.data.text)).filter((text) => text.length > 0);
    expect(messageTexts.length).toBeGreaterThan(0);
    for (const text of messageTexts) {
      expect(transcript).not.toContain(text);
    }
    store.close();
  }, 240_000);
});
