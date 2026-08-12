/**
 * Remediation addendum §9: persisted trace fidelity.
 *
 * §9.1 the persisted hierarchy is nested (never flattened into root
 * siblings); §9.2 no synthetic reasoning node is persisted and the frontend
 * shows an honest absence message; §9.3 node types/labels are accurate;
 * §9.4 every node reaches a terminal state; §9.5 tool nodes are validated
 * only after validateToolBatch succeeds.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/index.js';
import { abortReasonError } from '../../packages/domain/src/cancellation.js';
import { buildV2TraceTree } from '../../apps/web/src/traceTree.v2.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';

type TraceRow = { id: string; parent_node_id: string | null; node_type: string; status: string; label: string };

function traceRows(store: HarnessDatabase, runId: string): TraceRow[] {
  return store.db.prepare('SELECT id,parent_node_id,node_type,status,label FROM activity_trace_nodes WHERE run_id=? ORDER BY started_at,id').all(runId) as TraceRow[];
}

function scriptedProvider(): ProviderAdapter {
  let calls = 0;
  return {
    id: 'trace-script',
    async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
    async probe() { return {}; },
    async complete(_input: ProviderCallInput): Promise<ProviderCallResult> {
      calls += 1;
      if (calls === 1) return { content: '', toolCalls: [{ id: 'read-1', name: 'read_research_bank', arguments: { revision: 'latest' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

describe('persisted trace fidelity (§9)', () => {
  it('a successful activity has a properly nested trace', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-trace-nest-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'trace' });
    await leasedAdvance(store, new SimulationEngine(store, scriptedProvider()), run.id);
    const rows = traceRows(store, run.id);
    const rootNode = rows.find((row) => row.node_type === 'activity_root');
    expect(rootNode).toBeTruthy();
    const children = rows.filter((row) => row.parent_node_id === rootNode!.id);
    expect(children.some((row) => row.node_type === 'trigger')).toBe(true);
    const invocation = children.find((row) => row.node_type === 'provider_invocation');
    expect(invocation).toBeTruthy();
    // Tool and context nodes are NESTED under the invocation, never root siblings.
    const invocationChildren = rows.filter((row) => row.parent_node_id === invocation!.id);
    expect(invocationChildren.some((row) => row.node_type === 'context_delivery')).toBe(true);
    const toolNode = invocationChildren.find((row) => row.node_type === 'tool_call');
    expect(toolNode).toBeTruthy();
    // §9.5: the tool node has validation + execution children, all terminal.
    const toolChildren = rows.filter((row) => row.parent_node_id === toolNode!.id);
    expect(toolChildren.some((row) => row.node_type === 'tool_result' && row.status === 'completed')).toBe(true);
    expect(toolChildren.some((row) => row.node_type === 'artifact_read' && row.status === 'completed')).toBe(true);
    // §9.4: every node is terminal.
    expect(rows.every((row) => ['completed', 'failed', 'cancelled', 'abandoned'].includes(row.status))).toBe(true);
    store.close();
  });

  it('a failed provider call marks the relevant nodes failed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-trace-fail-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'trace-fail' });
    const provider: ProviderAdapter = {
      id: 'trace-fail',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(): Promise<ProviderCallResult> { throw new Error('provider exploded'); },
    };
    await expect(leasedAdvance(store, new SimulationEngine(store, provider), run.id)).rejects.toThrow();
    const rows = traceRows(store, run.id);
    expect(rows.some((row) => row.node_type === 'failure')).toBe(true);
    expect(rows.every((row) => ['completed', 'failed', 'cancelled', 'abandoned'].includes(row.status))).toBe(true);
    const invocation = rows.find((row) => row.node_type === 'provider_invocation');
    expect(invocation?.status).toBe('failed');
    store.close();
  });

  it('a cancelled attempt marks open nodes cancelled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-trace-cancel-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'trace-cancel' });
    const gateState: { release: (() => void) | null } = { release: null };
    const gate = new Promise<void>((resolveGate) => { gateState.release = () => resolveGate(); });
    const provider: ProviderAdapter = {
      id: 'trace-gated',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
        await new Promise<void>((resolveGate2, reject) => {
          const onAbort = () => reject(abortReasonError(input.signal.reason));
          if (input.signal.aborted) { onAbort(); return; }
          input.signal.addEventListener('abort', onAbort, { once: true });
          void gate.then(() => resolveGate2());
        });
        return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const controller = new AbortController();
    const advancing = leasedAdvance(store, new SimulationEngine(store, provider), run.id, { signal: controller.signal });
    for (let i = 0; i < 300; i += 1) {
      const started = store.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE run_id=? AND node_type='provider_invocation'").get(run.id) as { n: number };
      if (started.n > 0) break;
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
    controller.abort();
    gateState.release?.();
    await expect(advancing).resolves.toMatchObject({ outcome: 'cancelled' });
    const rows = traceRows(store, run.id);
    expect(rows.some((row) => row.status === 'cancelled')).toBe(true);
    expect(rows.every((row) => ['completed', 'failed', 'cancelled', 'abandoned'].includes(row.status))).toBe(true);
    store.close();
  });

  it('an abandoned recovery marks open nodes abandoned', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-trace-abandon-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'trace-abandon' });
    const gate = new Promise<void>(() => { /* the worker dies here and never resolves */ });
    const provider: ProviderAdapter = {
      id: 'trace-dead',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
        await new Promise<void>((resolveGate2, reject) => {
          const onAbort = () => reject(abortReasonError(input.signal.reason));
          if (input.signal.aborted) { onAbort(); return; }
          input.signal.addEventListener('abort', onAbort, { once: true });
          void gate.then(() => resolveGate2());
        });
        return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    // The worker is presumed dead: its advance hangs forever inside the
    // provider call, leaving an open attempt + running trace nodes.
    void leasedAdvance(store, new SimulationEngine(store, provider), run.id);
    for (let i = 0; i < 300; i += 1) {
      const started = store.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE run_id=? AND node_type='provider_invocation'").get(run.id) as { n: number };
      if (started.n > 0) break;
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
    const openBefore = store.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE run_id=? AND status IN ('pending','running')").get(run.id) as { n: number };
    expect(openBefore.n).toBeGreaterThan(0);
    // Recovery takes over: abandon the attempt, activities, trace nodes,
    // invocations, and records (§9.6.4).
    const attempt = store.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='running'").get(run.id) as { id: string };
    store.abandonAttempt(attempt.id, new Date().toISOString());
    store.abandonAttemptActivities(run.id, attempt.id);
    store.abandonAttemptTraceNodes(run.id, attempt.id);
    store.abandonAttemptInvocations(run.id, attempt.id);
    store.abandonAttemptRecords(run.id, attempt.id);
    store.db.prepare('UPDATE run_control SET active_attempt_id = NULL WHERE run_id = ?').run(run.id);
    const rows = traceRows(store, run.id);
    expect(rows.some((row) => row.status === 'abandoned')).toBe(true);
    expect(rows.every((row) => ['completed', 'failed', 'cancelled', 'abandoned'].includes(row.status))).toBe(true);
    store.close();
  });

  it('no synthetic reasoning node is persisted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-trace-reason-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'trace-reason' });
    await leasedAdvance(store, new SimulationEngine(store, scriptedProvider()), run.id);
    const rows = traceRows(store, run.id);
    expect(rows.some((row) => row.node_type === 'reasoning' && row.status === 'completed')).toBe(false);
    expect(rows.some((row) => /reasoning/i.test(row.label))).toBe(false);
    store.close();
  });

  it('no committed activity contains a running trace node', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-trace-terminal-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'trace-terminal' });
    const completed = await leasedAdvance(store, new SimulationEngine(store, scriptedProvider()), run.id);
    expect(completed).toMatchObject({ outcome: 'committed' });
    const open = store.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE run_id=? AND status IN ('running','pending')").get(run.id) as { n: number };
    expect(open.n).toBe(0);
    store.close();
  });

  it('the frontend renders the persisted hierarchy without flattening', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-trace-frontend-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'trace-frontend' });
    await leasedAdvance(store, new SimulationEngine(store, scriptedProvider()), run.id);
    const nodes = store.db.prepare('SELECT * FROM activity_trace_nodes WHERE run_id=? ORDER BY started_at,id').all(run.id) as Array<Record<string, unknown>>;
    const response: import('../../apps/web/src/types.js').ActivityTraceResponse = {
      runId: run.id,
      activityId: nodes[0]!.activity_id as string,
      nodes: nodes.map((node) => ({
        id: node.id as string,
        runId: run.id,
        activityId: node.activity_id as string,
        parentNodeId: node.parent_node_id as string | null,
        ordinal: node.ordinal as number,
        revision: node.revision as number,
        nodeType: node.node_type as string,
        status: node.status as string,
        label: node.label as string,
        summary: (node.summary as string | null) ?? null,
        inputRef: node.input_ref ?? null,
        outputRef: node.output_ref ?? null,
        metadata: (JSON.parse(node.metadata_json as string) ?? {}) as Record<string, unknown>,
        startedAt: (node.started_at as string | null) ?? null,
        completedAt: (node.completed_at as string | null) ?? null,
      })),
      refs: {},
    };
    const tree = buildV2TraceTree(response);
    expect(tree).toBeTruthy();
    const treeRoot = tree!.root;
    const context = treeRoot.children.find((child) => child.kind === 'context');
    expect(context).toBeTruthy();
    // §9.6.7: tool rows stay nested under the invocation, not root siblings.
    expect(context!.children.some((child) => child.kind === 'tool')).toBe(true);
    expect(treeRoot.children.some((child) => child.kind === 'tool')).toBe(false);
    // §9.2: the reasoning row is an honest absence message, not a success.
    const reasoning = context!.children.find((child) => child.kind === 'reasoning');
    expect(reasoning?.label).toBe('No structured reasoning was provided by the model.');
    expect(reasoning?.status).not.toBe('success');
    store.close();
  });
});
