import { randomUUID } from 'node:crypto';
import { SqliteWorkerLeaseRepository, type HarnessDatabase } from '../../../packages/persistence/src/index.js';
import type { SimulationEngine } from '../../../packages/application/src/simulation-engine.js';

/**
 * Phase 0 §B2: the production `'engine'` fencing bypass no longer exists —
 * every execution must be fenced by a real worker lease. Direct engine
 * advances in tests acquire an ephemeral run_control lease (exactly like the
 * sanctioned test helper in the remediation gate) and release it afterwards.
 */
export async function leasedAdvance(store: HarnessDatabase, engine: SimulationEngine, runId: string, opts?: { signal?: AbortSignal; controlGate?: boolean }): Promise<{ outcome: string }> {
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const owner = `test-${randomUUID()}`;
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    return (await engine.advance(runId, { workerOwner: owner, workerEpoch: acquired.epoch, ...(opts?.signal === undefined ? {} : { signal: opts.signal }), ...(opts?.controlGate === undefined ? {} : { controlGate: opts.controlGate }) }));
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}
