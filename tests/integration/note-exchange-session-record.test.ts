/**
 * §note-exchange regression: the notes exchanged in a note_passing commit must
 * be recorded in EACH delegate's own conversation history (their active
 * conference session), not only in delegate_messages + transient prompt
 * blocks. The sender's session previously stored only the generic terminal
 * validation echo (no message id, no recipient) and the recipient's session
 * never contained the note at all — so the delegate conversation tabs had no
 * record of the exchange.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';

describe('§note-exchange: notes are recorded in each delegate conversation', () => {
  it('commits NOTE_SENT_TO/NOTE_RECEIVED_FROM session messages for sender and recipient and echoes the message id', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-note-exchange-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new DeterministicMockAdapter('happy_path');
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
      engineFactory: () => new SimulationEngine(store, provider),
    });
    // Default run defaults enable messaging (round_robin, interval 6), so the
    // conference reaches note_passing after 6 delegate turns.
    const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', mode: 'mock', mockProfile: 'happy_path', seed: 'note-exchange-recording' });

    let runv = app.getRun(run.id);
    let safety = 0;
    while (runv.phase !== 'note_passing' && runv.status !== 'completed' && runv.status !== 'failed' && safety < 200) {
      await app.advanceOneStep(run.id);
      runv = app.getRun(run.id);
      safety += 1;
    }
    expect(runv.status).not.toBe('failed');
    expect(runv.phase).toBe('note_passing');
    // One more step commits the note interval itself.
    await app.advanceOneStep(run.id);
    runv = app.getRun(run.id);

    const messages = store.db.prepare('SELECT id,sender_delegate_id,recipient_json,subject,text FROM delegate_messages WHERE run_id=?').all(run.id) as Array<{ id: string; sender_delegate_id: string; recipient_json: string; subject: string | null; text: string }>;
    expect(messages.length).toBeGreaterThan(0);
    const first = messages[0]!;
    const recipientId = (JSON.parse(first.recipient_json) as { delegateId: string }).delegateId;

    // Each side's active conference session contains the durable user-role
    // record of the exchange.
    const sessionNotes = store.db.prepare("SELECT id,delegate_id FROM agent_sessions WHERE run_id=? AND phase='conference' AND status='active'").all(run.id) as Array<{ id: string; delegate_id: string }>;
    expect(sessionNotes.length).toBe(3);
    const sessionByDelegate = new Map(sessionNotes.map((row) => [row.delegate_id, row.id]));

    const senderSession = sessionByDelegate.get(first.sender_delegate_id)!;
    const recipientSession = sessionByDelegate.get(recipientId)!;
    const sent = store.db.prepare("SELECT normalized_content FROM provider_messages WHERE session_id=? AND role='user' AND normalized_content LIKE 'NOTE_SENT_TO %' ORDER BY id").all(senderSession) as Array<{ normalized_content: string }>;
    const received = store.db.prepare("SELECT normalized_content FROM provider_messages WHERE session_id=? AND role='user' AND normalized_content LIKE 'NOTE_RECEIVED_FROM %' ORDER BY id").all(recipientSession) as Array<{ normalized_content: string }>;
    expect(sent.length).toBeGreaterThan(0);
    expect(received.length).toBeGreaterThan(0);
    expect(sent[0]!.normalized_content).toContain(first.id);
    expect(sent[0]!.normalized_content).toContain(first.text);
    expect(received[0]!.normalized_content).toContain(first.id);
    expect(received[0]!.normalized_content).toContain(first.text);
    // The recipient session must NOT contain the sender's copy.
    const wrongSide = store.db.prepare("SELECT COUNT(*) AS n FROM provider_messages WHERE session_id=? AND normalized_content LIKE 'NOTE_SENT_TO %'").get(recipientSession) as { n: number };
    expect(wrongSide.n).toBe(0);

    // The sender's conversation records a REAL tool result (message id +
    // recipient), not the generic validation echo.
    const senderToolResult = store.db.prepare("SELECT normalized_content FROM provider_messages WHERE session_id=? AND role='tool' AND normalized_content LIKE '%messageId%' ORDER BY id").get(senderSession) as { normalized_content: string } | undefined;
    expect(senderToolResult).toBeDefined();
    const parsed = JSON.parse(senderToolResult!.normalized_content) as { ok: boolean; data: { messageId: string; recipientDelegateId: string; staged: boolean } };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.messageId).toBe(first.id);
    expect(parsed.data.recipientDelegateId).toBe(recipientId);
    expect(parsed.data.staged).toBe(true);

    store.close();
  });
});
