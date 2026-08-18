import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../packages/persistence/src/index.js';
import { HarnessApplication } from '../packages/application/src/index.js';
import { SimulationEngine } from '../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../packages/providers/src/index.js';
import { leasedAdvance } from '../packages/test-support/src/leased-advance.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../packages/providers/src/types.js';

function blockingAdapter(blockedDelegate: string): ProviderAdapter {
  const mock = new DeterministicMockAdapter('happy_path');
  let calls = 0;
  return {
    id: 'blocking-mock',
    countTokens: (input) => mock.countTokens(input),
    probe: (input) => mock.probe(input),
    async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
      if (input.delegateId !== blockedDelegate) return mock.complete(input);
      calls += 1;
      await new Promise<void>((resolveHang) => {
        const timer = setTimeout(resolveHang, 60_000);
        input.signal.addEventListener('abort', () => { clearTimeout(timer); resolveHang(); }, { once: true });
      });
      throw Object.assign(new Error('cancelled by the durable pause'), { kind: 'cancelled' });
    },
    blockCalls() { return calls; },
  } as ProviderAdapter & { blockCalls(): number };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'mun-pause5-dbg-'));
  const store = new HarnessDatabase(join(root, 'run.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'pause-5' });
  const delegateA = store.delegates(run.id)[0]!;
  console.log('delegates', store.delegates(run.id).map((d) => d.id));
  console.log('A id', delegateA.id);
  const adapter = blockingAdapter(delegateA.id);
  const engine = new SimulationEngine(store, adapter);
  const advancing = leasedAdvance(store, engine, run.id);
  let waited = 0;
  while ((adapter as any).blockCalls() < 1) {
    await new Promise((r) => setTimeout(r, 50));
    if (++waited > 200) { console.log('TIMEOUT waiting for block call; status', app.getRun(run.id).status); process.exit(1); }
  }
  console.log('A call in flight; blockCalls', (adapter as any).blockCalls());
  const v = app.getRun(run.id);
  console.log('run', v.status, v.phase, v.stepSeq);
  const result = app.preparationCommand(run.id, { commandId: 'pause-A', action: 'pause', delegateIds: [delegateA.id], expectedStepSeq: v.stepSeq, expectedPhase: v.phase });
  console.log('paused statuses', result.delegates.map((d) => `${d.delegateId}:${d.status}`).join(', '));
  const r1 = await Promise.race([
    advancing.then((r) => ({ r }), (e) => ({ e: e.message })),
    new Promise((res) => setTimeout(() => res({ timeout: true }), 8000)),
  ]);
  console.log('round1', JSON.stringify(r1));
  store.close();
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
