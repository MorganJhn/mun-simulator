/**
 * Phase 0 freeze: capture canonical mock-profile outputs.
 *
 * Runs the deterministic mock on every profile with a fixed seed and writes
 * the final committed state + public record + step list to
 * tests/fixtures/mock-baselines.json. Later phases compare against this file
 * to prove procedural behavior did not change.
 *
 * Regenerate with: pnpm exec tsx scripts/capture-baselines.ts
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../packages/persistence/src/index.js';
import { HarnessApplication } from '../packages/application/src/index.js';
import type { MockProfile } from '../packages/contracts/src/index.js';

const root = mkdtempSync(join(tmpdir(), 'mun-baseline-'));
const store = new HarnessDatabase(join(root, 'baseline.sqlite'));
const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));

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


/** §Phase-1: the fixture is a canonical record modulo the run's own identity —
 * run-scoped ids (del_<runHash24>_…) differ per run, so both sides normalize
 * the run id and its 24-hex hash marker to placeholders before comparing. */
function normalizeRunIdentities(runId: string, ...values: Array<string | null>): Array<string | null> {
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  return values.map((value) => (value === null ? null : value.split(runId).join('RUN_ID').split(runHash).join('RUN_HASH')));
}

const profiles: MockProfile[] = ['happy_path', 'no_action', 'fault_injection'];
const baselines: Record<string, unknown> = {};

for (const profile of profiles) {
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: profile, seed: 'baseline' });
  await completeBounded(app, run.id);
  const done = app.getRun(run.id);
  const steps = app.listSteps(run.id) as Array<{ stepSeq: number; type: string; status: string; summary: string }>;
  const events = store.events(run.id).map((item) => {
    const [actorId, content] = normalizeRunIdentities(run.id, item.actorId, item.content);
    return { ...item, actorId, content };
  });
  // The contract test derives the state hash from the timeline
  // (snapshots + command states on the active branch) — procedural_snapshots
  // is legacy and never populated on current runs. Mirror the test exactly
  // so a regenerated fixture stays comparable.
  const lastState = store.db
    .prepare(`SELECT state_json FROM (
        SELECT state_json, branch_step_seq AS seq, 0 AS priority FROM timeline_snapshots
        WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?)
        UNION ALL
        SELECT state_json, branch_step_seq AS seq, 1 AS priority FROM timeline_command_states
        WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?)
      ) ORDER BY priority DESC, seq DESC LIMIT 1`)
    .get(run.id, run.id, run.id, run.id) as { state_json: string } | undefined;
  const stateHash = lastState
    ? createHash('sha256').update(JSON.stringify(JSON.parse(lastState.state_json)).split(run.id).join('RUN_ID').split(createHash('sha256').update(run.id).digest('hex').slice(0, 24)).join('RUN_HASH')).digest('hex')
    : null;
  baselines[profile] = {
    scenarioId: 'smoke-paros',
    seed: run.seed,
    finalStatus: done.status,
    finalPhase: done.phase,
    finalStepSeq: done.stepSeq,
    steps: steps.map((step) => ({ stepSeq: step.stepSeq, type: step.type, status: step.status })),
    events: events.map((item) => ({
      eventSeq: item.eventSeq,
      publicSeq: item.publicSeq,
      visibility: item.visibility,
      type: item.type,
      actorId: item.actorId,
      content: item.content,
    })),
    publicEvents: events
      .filter((item) => item.visibility === 'public')
      .map((item) => ({ publicSeq: item.publicSeq, type: item.type, actorId: item.actorId, content: item.content })),
    stateHash,
  };
}

writeFileSync(join(process.cwd(), 'tests/fixtures/mock-baselines.json'), `${JSON.stringify(baselines, null, 2)}\n`);
console.log(`Wrote tests/fixtures/mock-baselines.json (${profiles.length} profiles).`);
store.close();
