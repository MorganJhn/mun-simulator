import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteDocumentRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';

/**
 * §8: the explicit staged execution state — sequential semantics inside one
 * provider batch. Mutation services validate against the effective state
 * (committed + earlier successful staged mutations in this attempt); a
 * failed mutation never advances it; conflicting siblings fail with a
 * targeted error while their successful siblings still stage. The roster
 * runs all delegates in PARALLEL against one shared attempt, so every
 * query/apply is per-delegate.
 */

const research = `# Preparation\n\nResearch on preventing an arms race in outer space: the Outer Space Treaty requires transparency and verification measures for satellites and orbital activities. New weaponization risks demand confidence-building measures, cooperative monitoring of space debris, and notification protocols between member states.`;
const notes = `Speaking notes: advocate for binding transparency measures, verification of satellite capabilities, and debris mitigation to prevent an arms race in outer space with cooperative monitoring protocols.`;
const paperArguments = (title: string) => ({
  title,
  topic: 'Verification and transparency measures for peaceful outer space activities.',
  preambulatory_clauses: ['Recalling the Outer Space Treaty and the importance of transparency and confidence-building measures to prevent an arms race in outer space.'],
  operative_clauses: [
    'Calls upon member states to adopt binding transparency measures for satellites and orbital activities, including notification and verification protocols.',
    'Requests the establishment of a cooperative verification mechanism to monitor space debris and satellite capabilities under international oversight.',
  ],
  expected_revision: 0,
});

const call = (id: string, name: string, args: Record<string, unknown>): NonNullable<ProviderCallResult['toolCalls']>[number] => ({ id, name, arguments: args });

async function prepare(provider: ProviderAdapter, beforeAdvance?: (store: HarnessDatabase, advanceIndex: number, runId: string, delegateId: string) => void): Promise<{ store: HarnessDatabase; runId: string; delegateId: string; inputs: ProviderCallInput[] }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-staged-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros' });
  const delegateId = store.delegates(run.id)[0]!.id;
  const inputs: ProviderCallInput[] = [];
  const wrapper: ProviderAdapter = {
    id: provider.id,
    async countTokens(input) { return provider.countTokens(input); },
    async probe() { return provider.probe(); },
    async complete(input) { inputs.push(input); return provider.complete(input); },
  };
  // §prep rounds: each round is one fenced advance; keep advancing until
  // every delegate is prepared (the research-terminal round and the
  // revision rounds each consume one).
  const engine = new SimulationEngine(store, wrapper);
  const delegateCount = store.delegates(run.id).length;
  for (let index = 0; index < 12; index += 1) {
    beforeAdvance?.(store, index, run.id, delegateId);
    await leasedAdvance(store, engine, run.id);
    const prepared = (store.state(run.id) as { prepared: string[] }).prepared.length;
    if (prepared >= delegateCount) break;
  }
  return { store, runId: run.id, delegateId, inputs };
}

function toolResult(store: HarnessDatabase, runId: string, providerCallId: string): Record<string, unknown> {
  const row = store.db.prepare('SELECT result_json FROM tool_calls WHERE run_id=? AND provider_call_id=?').get(runId, providerCallId) as { result_json: string } | undefined;
  if (!row) throw new Error(`missing tool_calls row for ${providerCallId}`);
  return JSON.parse(row.result_json) as Record<string, unknown>;
}

/** cont 0 → the four-call batch; later continuations → end_preparation. */
function singleBatchProvider(scriptRound: (input: ProviderCallInput) => NonNullable<ProviderCallResult['toolCalls']>): ProviderAdapter {
  return {
    id: 'staged-script',
    async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
    async probe() { return {}; },
    async complete(input) {
      if (input.continuation === 0) return { content: '', toolCalls: scriptRound(input), rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      return { content: '', toolCalls: [call(`finish-${input.delegateId}`, 'end_preparation', { outcome: 'complete' })], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

describe('§8 staged execution state', () => {
  it('a position-paper create followed by another paper write in one batch: the first stages, only the second fails', async () => {
    const provider = singleBatchProvider((input) => {
      const d = input.delegateId;
      return [
        call(`research-1-${d}`, 'write_research_bank', { content: research, expected_revision: 0 }),
        call(`notes-1-${d}`, 'write_conference_notes', { content: notes, expected_revision: 0 }),
        call(`paper-1-${d}`, 'write_position_paper', paperArguments('Preventing an Arms Race in Outer Space')),
        call(`paper-2-${d}`, 'write_position_paper', paperArguments('Duplicate Paper Proposal')),
      ];
    });
    const { store, runId, delegateId, inputs } = await prepare(provider);
    expect(toolResult(store, runId, `paper-1-${delegateId}`)).toMatchObject({ ok: true, data: { staged: true } });
    expect(toolResult(store, runId, `paper-2-${delegateId}`)).toMatchObject({ ok: false, error: { code: 'duplicate_mutation' } });
    // exactly ONE position paper was committed (the staged view prevented the collision).
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM committee_documents WHERE run_id=? AND document_type='position_paper' AND owner_delegate_id=?").get(runId, delegateId)).toMatchObject({ n: 1 });
    // §transcript invariant: the 4-call batch produced exactly 4 tool messages.
    const targetInputs = inputs.filter((input) => input.delegateId === delegateId);
    const batchInput = targetInputs.find((input) => input.continuation === 1) ?? targetInputs[0]!;
    expect((batchInput.messages ?? []).filter((message) => message.role === 'tool')).toHaveLength(4);
    // every call got exactly one result row.
    for (const id of [`research-1-${delegateId}`, `notes-1-${delegateId}`, `paper-1-${delegateId}`, `paper-2-${delegateId}`]) {
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=? AND provider_call_id=?').get(runId, id)).toMatchObject({ n: 1 });
    }
    store.close();
  });

  it('a position-paper revision followed by a second revision in one batch: only the second fails', async () => {
    const provider: ProviderAdapter = {
      id: 'staged-paper-revisions',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input) {
        const d = input.delegateId;
        if (input.continuation === 0) {
          return { content: '', toolCalls: [
            call(`research-1-${d}`, 'write_research_bank', { content: research, expected_revision: 0 }),
            call(`notes-1-${d}`, 'write_conference_notes', { content: notes, expected_revision: 0 }),
            call(`paper-1-${d}`, 'write_position_paper', paperArguments('Preventing an Arms Race in Outer Space')),
          ], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        }
        if (input.continuation === 1) {
          return { content: '', toolCalls: [
            call(`paper-r1-${d}`, 'write_position_paper', { ...paperArguments('Preventing an Arms Race in Outer Space'), topic: 'Enhanced verification and transparency measures for peaceful outer space activities.' }),
            call(`paper-r2-${d}`, 'write_position_paper', { ...paperArguments('Preventing an Arms Race in Outer Space'), title: 'Second Revision Proposal' }),
          ], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        }
        return { content: '', toolCalls: [call(`finish-${d}`, 'end_preparation', { outcome: 'complete' })], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const { store, runId, delegateId } = await prepare(provider);
    expect(toolResult(store, runId, `paper-r1-${delegateId}`)).toMatchObject({ ok: true, data: { staged: true } });
    expect(toolResult(store, runId, `paper-r2-${delegateId}`)).toMatchObject({ ok: false, error: { code: 'duplicate_mutation' } });
    // create + one revision committed.
    const paper = store.db.prepare("SELECT id FROM committee_documents WHERE run_id=? AND document_type='position_paper' AND owner_delegate_id=?").get(runId, delegateId) as { id: string };
    const revisions = store.db.prepare('SELECT COUNT(*) AS n FROM committee_document_revisions WHERE document_id=?').get(paper.id) as { n: number };
    expect(revisions.n).toBe(2);
    store.close();
  });

  it('reports the durable document revision after an abandoned-history reservation gap', async () => {
    const provider: ProviderAdapter = {
      id: 'staged-paper-revision-gap',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input) {
        const d = input.delegateId;
        if (input.continuation === 0) {
          return { content: '', toolCalls: [
            call(`research-gap-${d}`, 'write_research_bank', { content: research, expected_revision: 0 }),
            call(`notes-gap-${d}`, 'write_conference_notes', { content: notes, expected_revision: 0 }),
            call(`paper-gap-${d}`, 'write_position_paper', paperArguments('Preventing an Arms Race in Outer Space')),
          ], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        }
        if (input.continuation === 1) {
          return { content: '', toolCalls: [call(`paper-gap-r1-${d}`, 'write_position_paper', { ...paperArguments('Preventing an Arms Race in Outer Space'), topic: 'A revised verification framework for peaceful outer space activities.' })], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        }
        return { content: '', toolCalls: [call(`finish-gap-${d}`, 'end_preparation', { outcome: 'complete' })], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const { store, runId, delegateId } = await prepare(provider, (database, advanceIndex, activeRunId, activeDelegateId) => {
      if (advanceIndex !== 1) return;
      const paper = database.db.prepare("SELECT id FROM committee_documents WHERE run_id=? AND document_type='position_paper' AND owner_delegate_id=?").get(activeRunId, activeDelegateId) as { id: string };
      expect(new SqliteDocumentRepository(database.db).reserveDocumentRevision(paper.id)).toBe(1);
    });

    expect(toolResult(store, runId, `paper-gap-r1-${delegateId}`)).toMatchObject({ ok: true, data: { staged: true, revision: 2 } });
    store.close();
  });

  it('a failed first mutation does not advance the staged revision; a successful sibling still stages', async () => {
    const provider: ProviderAdapter = {
      id: 'staged-failed-first',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input) {
        const d = input.delegateId;
        if (input.continuation === 0) {
          return { content: '', toolCalls: [
            // research first — wrong revision (the bank is at 0): fails.
            call(`research-bad-${d}`, 'write_research_bank', { content: research, expected_revision: 5 }),
            call(`notes-1-${d}`, 'write_conference_notes', { content: notes, expected_revision: 0 }),
            call(`paper-1-${d}`, 'write_position_paper', paperArguments('Preventing an Arms Race in Outer Space')),
          ], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        }
        if (input.continuation === 1) {
          // the retry write must still target revision 0 — the failed write
          // did not advance the staged research revision.
          return { content: '', toolCalls: [call(`research-ok-${d}`, 'write_research_bank', { content: research, expected_revision: 0 })], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        }
        return { content: '', toolCalls: [call(`finish-${d}`, 'end_preparation', { outcome: 'complete' })], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const { store, runId, delegateId } = await prepare(provider);
    expect(toolResult(store, runId, `research-bad-${delegateId}`)).toMatchObject({ ok: false, error: { code: 'revision_conflict' } });
    // the successful notes sibling still staged (revision 1 = its first commit).
    expect(toolResult(store, runId, `notes-1-${delegateId}`)).toMatchObject({ ok: true, data: { revision: 1 } });
    // the retry write proves the failed mutation advanced nothing.
    expect(toolResult(store, runId, `research-ok-${delegateId}`)).toMatchObject({ ok: true, data: { revision: 1 } });
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM committee_documents WHERE run_id=? AND document_type='position_paper' AND owner_delegate_id=?").get(runId, delegateId)).toMatchObject({ n: 1 });
    store.close();
  });

  it('staged state resets between attempts: a second round does not see the first round’s staged paper', async () => {
    const provider: ProviderAdapter = {
      id: 'staged-reset',
      async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
      async probe() { return {}; },
      async complete(input) {
        const d = input.delegateId;
        if (input.continuation === 0) {
          // Round 1: research + notes + paper — ALL succeed; the research
          // terminal ends the round, so round 2 starts a fresh attempt.
          return { content: '', toolCalls: [
            call(`research-1-${d}`, 'write_research_bank', { content: research, expected_revision: 0 }),
            call(`notes-1-${d}`, 'write_conference_notes', { content: notes, expected_revision: 0 }),
            call(`paper-1-${d}`, 'write_position_paper', paperArguments('Preventing an Arms Race in Outer Space')),
          ], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        }
        if (input.continuation === 1) {
          // Round 2: a revision of the committed paper — the fresh staged
          // state holds no create and no revision, so it is allowed.
          return { content: '', toolCalls: [
            call(`paper-r1-${d}`, 'write_position_paper', { ...paperArguments('Preventing an Arms Race in Outer Space'), topic: 'Fresh revision topic for the second round.' }),
          ], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
        }
        return { content: '', toolCalls: [call(`finish-${d}`, 'end_preparation', { outcome: 'complete' })], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const { store, runId, delegateId } = await prepare(provider);
    expect(toolResult(store, runId, `paper-r1-${delegateId}`)).toMatchObject({ ok: true, data: { staged: true } });
    const paper = store.db.prepare("SELECT id FROM committee_documents WHERE run_id=? AND document_type='position_paper' AND owner_delegate_id=?").get(runId, delegateId) as { id: string };
    const revisions = store.db.prepare('SELECT COUNT(*) AS n FROM committee_document_revisions WHERE document_id=?').get(paper.id) as { n: number };
    expect(revisions.n).toBe(2);
    store.close();
  });
});
