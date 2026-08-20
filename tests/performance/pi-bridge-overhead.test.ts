import { describe, it } from 'vitest';
import { toPiContext } from '../../packages/providers/src/pi/message-bridge.js';
import type { ProviderMessage } from '../../packages/providers/src/types.js';

/**
 * Pi bridge overhead benchmark — opt-in via RUN_PERF=1.
 * Converts a representative 100-message context 1,000 times and reports p50/p95.
 * Target: ≤10 ms p95 local bridge overhead (pure conversion, no network).
 */

function buildMessages(): ProviderMessage[] {
  const messages: ProviderMessage[] = [];
  messages.push({ role: 'system', content: 'You are the delegate for Kenya. Follow the protocol, be concise.' });
  for (let i = 0; i < 33; i++) {
    messages.push({ role: 'user', content: `User message ${i}: discuss topic ${i % 5} with background context.` });
    messages.push({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: `call-${i}`, name: 'read_notes', arguments: { revision: String(i) } }],
    });
    messages.push({ role: 'tool', toolCallId: `call-${i}`, content: JSON.stringify({ ok: true, index: i }) });
  }
  // pad to 100
  while (messages.length < 100) {
    messages.push({ role: 'user', content: `Pad message ${messages.length}` });
  }
  return messages.slice(0, 100);
}

const toolSchema = {
  type: 'function',
  function: {
    name: 'read_notes',
    description: 'Read delegate notes',
    strict: true,
    parameters: { type: 'object', properties: { revision: { type: 'string' } }, required: ['revision'] },
  },
};

const shouldRun = process.env.RUN_PERF === '1';
const describeOrSkip = shouldRun ? describe : describe.skip;

describeOrSkip('Pi bridge overhead (RUN_PERF=1)', () => {
  it('reports p50/p95 for 100-message × 1000 conversions', () => {
    const messages = buildMessages();
    const iterations = 1000;
    const durations: number[] = [];
    for (let i = 0; i < iterations; i++) {
      const start = performance.now();
      toPiContext(messages, [toolSchema]);
      durations.push(performance.now() - start);
    }
    durations.sort((a, b) => a - b);
    const p50 = durations[Math.floor(durations.length * 0.5)]!;
    const p95 = durations[Math.floor(durations.length * 0.95)]!;
    const avg = durations.reduce((a, b) => a + b, 0) / durations.length;
    console.log(`Pi bridge overhead: ${iterations} conversions of 100 messages`);
    // performance is global in Node 20+ and vitest; no import needed
    console.log(`  p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms avg=${avg.toFixed(3)}ms min=${durations[0]!.toFixed(3)}ms max=${durations[durations.length - 1]!.toFixed(3)}ms`);
    console.log(`  target p95 ≤10 ms: ${p95 <= 10 ? 'PASS' : 'EXCEEDS (investigate)'}`);
    // No assertion — opt-in benchmark only; CI must not flake on timing.
  });
});
