import { describe, expect, it } from 'vitest';
import { HarnessDatabase, PreparationRepository } from '../../packages/persistence/src/index.js';

function fixture(): { store: HarnessDatabase; repository: PreparationRepository; runId: string } {
  const store = new HarnessDatabase(':memory:');
  const runId = 'run_prep_repository';
  const createdAt = '2026-08-11T00:00:00.000Z';
  store.db.prepare('INSERT INTO scenario_snapshots VALUES (?,?,?,?,?)').run('snap_prep', 'prep', '{}', 'x'.repeat(64), createdAt);
  store.db.prepare("INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES (?,?,?,?,?,?,0,'{}','{}',NULL,?,?)").run(runId, 'snap_prep', 'mock', 'seed', 'running', 'preparation', createdAt, createdAt);
  store.db.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position) VALUES(?,?,?,?)').run('del_fr', runId, 'France', 1);
  store.db.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position) VALUES(?,?,?,?)').run('del_ke', runId, 'Kenya', 2);
  store.db.prepare("INSERT INTO step_attempts(id,run_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,retry_ordinal,first_stream_seq,started_at) VALUES(?,?,1,'preparation','preparation','running','test-worker',1,1,1,?)").run('attempt_fixture', runId, createdAt);
  return { store, repository: new PreparationRepository(store.db), runId };
}

describe('PreparationRepository', () => {
  it('initializes durable delegate task state and presents a roster-ordered overview', () => {
    const { repository, runId } = fixture();
    repository.ensureRun(runId, 12_000);

    const overview = repository.overview(runId);
    expect(overview.delegates.map((delegate) => delegate.country)).toEqual(['France', 'Kenya']);
    expect(overview.delegates[0]).toMatchObject({
      status: 'not_started',
      generatedTokensUsed: 0,
      generatedTokenBudget: 12_000,
    });
    expect(overview.delegates[0]?.tasks.map((task) => task.task)).toEqual([
      'research_foundation',
      'position_paper',
      'conference_notes',
      'final_readiness',
    ]);
  });

  it('persists interventions, budget extensions, provider incidents, and cursor feeds', () => {
    const { repository, runId } = fixture();
    repository.ensureRun(runId, 10_000);

    repository.queueIntervention({ runId, delegateId: 'del_fr', kind: 'nudge', task: 'conference_notes', text: 'Build speaking notes.', commandId: 'cmd_1' });
    expect(repository.consumeNextIntervention(runId, 'del_fr', 'attempt_fixture')).toMatchObject({ kind: 'nudge', task: 'conference_notes' });

    repository.extendBudget(runId, 'del_fr', 2_000, 'cmd_2', 'Operator top-up');
    repository.appendSegment({ runId, delegateId: 'del_fr', invocationId: null, channel: 'operator', ordinal: 0, content: 'Continue with notes.', status: 'complete', relativeStartMs: 0, relativeEndMs: 0 });
    repository.recordProviderIncident({ runId, delegateId: 'del_fr', invocationId: null, failureKind: 'provider_unavailable', retryCount: 1, retryable: true, message: 'Unavailable' });

    expect(repository.overview(runId).delegates[0]?.generatedTokenBudget).toBe(12_000);
    expect(repository.recentInfrastructureFailures(runId, 60_000)).toHaveLength(1);
    const feed = repository.feed(runId, ['del_fr'], 0, 20);
    expect(feed.items).toHaveLength(1);
    expect(feed.items[0]).toMatchObject({ delegateId: 'del_fr', channel: 'operator', content: 'Continue with notes.' });
    expect(feed.nextAfter).toBeTypeOf('number');
  });

  it('requeues only the intervention consumed by the abandoned attempt', () => {
    const { store, repository, runId } = fixture();
    repository.ensureRun(runId, 10_000);
    const createdAt = '2026-08-11T00:00:00.000Z';
    store.db.prepare("INSERT INTO step_attempts(id,run_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,retry_ordinal,first_stream_seq,started_at) VALUES(?,?,?,'preparation','preparation','running','test-worker',?,1,1,?)")
      .run('attempt_committed', runId, 2, 2, createdAt);
    store.db.prepare("INSERT INTO step_attempts(id,run_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,retry_ordinal,first_stream_seq,started_at) VALUES(?,?,?,'preparation','preparation','running','test-worker',?,1,1,?)")
      .run('attempt_abandoned', runId, 3, 3, createdAt);
    const consume = (delegateId: string, attemptId: string) => repository.consumeNextIntervention(runId, delegateId, attemptId);

    repository.queueIntervention({ runId, delegateId: 'del_fr', kind: 'nudge', task: 'conference_notes', text: 'Keep the first draft.', commandId: 'cmd_committed' });
    expect(consume('del_fr', 'attempt_committed')).toMatchObject({ kind: 'nudge' });
    repository.queueIntervention({ runId, delegateId: 'del_fr', kind: 'nudge', task: 'conference_notes', text: 'Revise the speaking notes.', commandId: 'cmd_abandoned' });
    expect(consume('del_fr', 'attempt_abandoned')).toMatchObject({ kind: 'nudge' });
    repository.queueIntervention({ runId, delegateId: null, kind: 'continue', commandId: 'cmd_global_committed' });
    expect(repository.consumeGlobalIntervention(runId, 'attempt_committed')).toMatchObject({ kind: 'continue' });

    store.abandonAttemptRecords(runId, 'attempt_abandoned');

    const rows = store.db.prepare('SELECT command_id,status,consumed_attempt_id FROM preparation_interventions WHERE run_id=? ORDER BY command_id').all(runId) as Array<{ command_id: string; status: string; consumed_attempt_id: string | null }>;
    expect(rows).toEqual([
      { command_id: 'cmd_abandoned', status: 'queued', consumed_attempt_id: null },
      { command_id: 'cmd_committed', status: 'consumed', consumed_attempt_id: 'attempt_committed' },
      { command_id: 'cmd_global_committed', status: 'consumed', consumed_attempt_id: 'attempt_committed' },
    ]);
  });

  it('records deterministic preparation rounds and per-delegate outcomes', () => {
    const { repository, runId } = fixture();
    repository.ensureRun(runId, 10_000);
    const round = repository.beginRound(runId, ['del_fr', 'del_ke']);
    repository.completeRound(round.id, [
      { delegateId: 'del_fr', task: 'research_foundation', status: 'completed', generatedTokens: 200, summary: 'Research updated.' },
      { delegateId: 'del_ke', task: 'conference_notes', status: 'retry_scheduled', generatedTokens: 50, failureKind: 'provider_timeout', summary: 'Retry later.' },
    ]);
    expect(repository.rounds(runId)).toEqual([expect.objectContaining({ ordinal: 1, status: 'completed' })]);
  });
});
