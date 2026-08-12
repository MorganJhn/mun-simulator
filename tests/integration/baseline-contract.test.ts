/**
 * Phase 0 freeze: the committed fixture file is the frozen record of current
 * deterministic mock behavior. Any later phase that changes committed state,
 * the public record, or step sequencing must keep this test green (or update
 * the fixture only when the change is deliberate and reviewed).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import type { MockProfile } from '../../packages/contracts/src/index.js';

type BaselineProfile = {
  scenarioId: string;
  seed: string;
  finalStatus: string;
  finalPhase: string;
  finalStepSeq: number;
  steps: Array<{ stepSeq: number; type: string; status: string }>;
  events: Array<{ eventSeq: number; publicSeq: number | null; visibility: string; type: string; actorId: string | null; content: string }>;
  publicEvents: Array<{ publicSeq: number | null; type: string; actorId: string | null; content: string }>;
  stateHash: string | null;
};

async function completeBounded(app: HarnessApplication, runId: string): Promise<void> {
  // advanceOneStep ignores desired_state, so a created run reads 'paused'
  // and must still be advanced: only terminal statuses stop the loop.
  for (let index = 0; index < 200; index += 1) {
    const run = app.getRun(runId);
    if (run.status === 'completed' || run.status === 'failed') return;
    await app.advanceOneStep(runId);
  }
  throw new Error(`The mock run did not stop within 200 steps. Phase: ${app.getRun(runId).phase}.`);
}

function stateHashOfNormalized(store: HarnessDatabase, runId: string, runHash: string): string | null {
  const last = store.db
    .prepare(`SELECT state_json FROM (
        SELECT state_json, branch_step_seq AS seq, 0 AS priority FROM timeline_snapshots
        WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?)
        UNION ALL
        SELECT state_json, branch_step_seq AS seq, 1 AS priority FROM timeline_command_states
        WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?)
      ) ORDER BY priority DESC, seq DESC LIMIT 1`)
    .get(runId, runId, runId, runId) as { state_json: string } | undefined;
  return last ? createHash('sha256').update(JSON.stringify(JSON.parse(last.state_json)).split(runId).join('RUN_ID').split(runHash).join('RUN_HASH')).digest('hex') : null;
}

function stateHashOf(store: HarnessDatabase, runId: string): string | null {
  const last = store.db
    .prepare(`SELECT state_json FROM (
        SELECT state_json, branch_step_seq AS seq, 0 AS priority FROM timeline_snapshots
        WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?)
        UNION ALL
        SELECT state_json, branch_step_seq AS seq, 1 AS priority FROM timeline_command_states
        WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?)
      ) ORDER BY priority DESC, seq DESC LIMIT 1`)
    .get(runId, runId, runId, runId) as { state_json: string } | undefined;
  return last ? createHash('sha256').update(JSON.stringify(JSON.parse(last.state_json))).digest('hex') : null;
}


/** §Phase-1: the fixture is a canonical record modulo the run's own identity —
 * run-scoped ids (del_<runHash24>_…) differ per run, so both sides normalize
 * the run id and its 24-hex hash marker to placeholders before comparing. */
function normalizeRunIdentities(runId: string, ...values: Array<string | null>): Array<string | null> {
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  return values.map((value) => (value === null ? null : value.split(runId).join('RUN_ID').split(runHash).join('RUN_HASH')));
}

const fixtures = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/mock-baselines.json'), 'utf8'),
) as Record<string, BaselineProfile>;

describe('mock behavior freeze', () => {
  for (const profile of ['happy_path', 'no_action', 'fault_injection'] as MockProfile[]) {
    it(`reproduces the frozen ${profile} outcome`, async () => {
      const expected = fixtures[profile];
      if (!expected) throw new Error(`missing fixture for profile ${profile}; run pnpm exec tsx scripts/capture-baselines.ts`);
      const root = mkdtempSync(join(tmpdir(), 'mun-baseline-contract-'));
      const store = new HarnessDatabase(join(root, 'db.sqlite'));
      const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
      const run = await app.createRun({ scenarioId: expected.scenarioId, mode: 'mock', mockProfile: profile, seed: expected.seed });
      await completeBounded(app, run.id);
      const done = app.getRun(run.id);
      const steps = app.listSteps(run.id) as Array<{ stepSeq: number; type: string; status: string }>;
      const events = store.events(run.id);
      expect({ finalStatus: done.status, finalPhase: done.phase, finalStepSeq: done.stepSeq }).toEqual({
        finalStatus: expected.finalStatus,
        finalPhase: expected.finalPhase,
        finalStepSeq: expected.finalStepSeq,
      });
      expect(steps.map((step) => ({ stepSeq: step.stepSeq, type: step.type, status: step.status }))).toEqual(expected.steps);
      expect(
        events.map((item) => {
          const [actorId, content] = normalizeRunIdentities(run.id, item.actorId, item.content);
          return {
            eventSeq: item.eventSeq,
            publicSeq: item.publicSeq,
            visibility: item.visibility,
            type: item.type,
            actorId,
            content,
          };
        }),
      ).toEqual(expected.events);
      const runHash = createHash('sha256').update(run.id).digest('hex').slice(0, 24);
      const normalizedState = stateHashOf(store, run.id);
      expect(normalizedState ? stateHashOfNormalized(store, run.id, runHash) : normalizedState).toBe(expected.stateHash);
      store.close();
    });
  }
});
