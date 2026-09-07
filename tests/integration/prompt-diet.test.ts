/**
 * §prompt-diet (plan B): the per-invocation prompt previously re-sent the
 * FULL note inbox (20 notes, full text) and FULL channel transcripts
 * (20 messages, full text) on every provider call — measured 44k + 33k
 * chars on run_426e1faa. Blocks are now bounded: 8 items, text clipped.
 * The long tail stays reachable via read_direct_notes / read_diplomatic_channels.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteDocumentRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { PromptContextBuilder } from '../../packages/application/src/execution/prompt-context.js';
import { ConferenceOperationsService } from '../../packages/application/src/conference-operations-service.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';

describe('§prompt-diet: inbox/channel prompt blocks are bounded', () => {
  it('clips PRIVATE_NOTE_INBOX to 8 notes with bounded text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-promptdiet-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new DeterministicMockAdapter('happy_path');
    const engine = new SimulationEngine(store, provider);
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
      engineFactory: () => engine,
    });
    const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', mode: 'mock', mockProfile: 'happy_path', seed: 'prompt-diet-notes' });
    const delegates = store.delegates(run.id).map((d) => ({ id: d.id }));
    // A committed step anchors notes — commit one first.
    await app.advanceOneStep(run.id);
    // 12 inbound notes to delegate[1] — more than the 8-note cap.
    const sender = delegates[0]!;
    const recipient = delegates[1]!;
    for (let i = 0; i < 12; i++) {
      app.sendDirectNote(run.id, { senderDelegateId: sender.id, recipientKind: 'delegate', recipientJson: JSON.stringify({ delegateId: recipient.id }), subject: `note ${i}`, text: 'x'.repeat(600) });
    }
    const rows = store.db.prepare('SELECT COUNT(*) n FROM delegate_messages WHERE run_id=?').get(run.id) as { n: number };
    expect(rows.n).toBe(12);

    const ctx = new PromptContextBuilder(store, new SqliteDocumentRepository(store.db), () => undefined as never);
    const runView = app.getRun(run.id);
    const delegateView = { id: recipient.id, country: 'Testland' } as never;
    const prompt = ctx.buildPrompt(runView, delegateView, 'note_passing', 'opp_test', undefined, ['read_direct_notes', 'send_direct_note', 'end_turn'] as never);
    const user = prompt.find((m) => m.role === 'user')!;
    expect(user.content).toContain('PRIVATE_NOTE_INBOX');
    const block = user.content.slice(user.content.indexOf('PRIVATE_NOTE_INBOX'));
    const parsed = JSON.parse(block.slice('PRIVATE_NOTE_INBOX '.length, block.indexOf('\n'))) as Array<{ text: string }>;
    expect(parsed.length).toBe(8);
    for (const note of parsed) expect(note.text.length).toBeLessThanOrEqual(400);
  });

  it('clips CHANNELS to 8 messages per channel with bounded text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-promptdiet-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new DeterministicMockAdapter('happy_path');
    const engine = new SimulationEngine(store, provider);
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
      engineFactory: () => engine,
    });
    const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', mode: 'mock', mockProfile: 'happy_path', seed: 'prompt-diet-channels' });
    const delegates = store.delegates(run.id).map((d) => ({ id: d.id }));
    // Create a channel with the three delegates and post 12 messages.
    const members = delegates.slice(0, 3).map((d) => d.id);
    // A committed step is required before channel messages — commit one first.
    await app.advanceOneStep(run.id);
    const operations = new ConferenceOperationsService(store);
    const channel = operations.createChannel(run.id, { title: 'Diet test', purpose: 'bounded transcript', memberDelegateIds: members });
    for (let i = 0; i < 12; i++) {
      operations.sendMessage(run.id, channel.id, { senderDelegateId: members[i % members.length]!, text: 'y'.repeat(600) }, { controllerType: 'operator', principalId: 'test', invocationId: null, commandId: null });
    }
    const ctx = new PromptContextBuilder(store, new SqliteDocumentRepository(store.db), () => undefined as never);
    const runView = app.getRun(run.id);
    const prompt = ctx.buildPrompt(runView, { id: members[0]!, country: 'Testland' } as never, 'backroom_diplomacy', 'opp_test', undefined, ['read_diplomatic_channels', 'send_channel_message', 'end_turn'] as never);
    const user = prompt.find((m) => m.role === 'user')!;
    expect(user.content).toContain('CHANNELS ');
    const block = user.content.slice(user.content.indexOf('CHANNELS '));
    const parsed = JSON.parse(block.slice('CHANNELS '.length, block.indexOf('\n'))) as Array<{ messages: Array<{ text: string }> }>;
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed[0]!.messages.length).toBe(8);
    for (const message of parsed[0]!.messages) expect(message.text.length).toBeLessThanOrEqual(400);
  });
});
