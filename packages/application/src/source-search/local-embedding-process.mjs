import { AutoTokenizer, env, pipeline } from '@huggingface/transformers';
import { setImmediate as yieldToMessages } from 'node:timers/promises';

if (!process.connected || !process.send) process.exit(0);
process.on('disconnect', () => process.exit(0));
const workerData = JSON.parse(process.argv[2]);

function send(message) {
  if (process.connected) process.send(message, (error) => { if (error) process.exit(1); });
}

env.allowLocalModels = true;
env.allowRemoteModels = false;
env.localModelPath = workerData.modelsRoot;
env.useFSCache = false;

let tokenizerPromise;
let extractorPromise;

const tokenizer = () => tokenizerPromise ??= AutoTokenizer.from_pretrained(workerData.repository, { local_files_only: true });
const extractor = () => extractorPromise ??= pipeline('feature-extraction', workerData.repository, { dtype: 'q8', local_files_only: true });

async function tokenCount(text) {
  const encoded = await (await tokenizer())(text, {
    add_special_tokens: false,
    truncation: false,
  });
  return encoded.input_ids.size;
}

async function largestTokenSafeEnd(text, start, targetTokens) {
  let low = start + 1;
  let high = text.length;
  let best = low;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if ((await tokenCount(text.slice(start, middle))) <= targetTokens) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

function containingChunk(chunks, startOffset, endOffset) {
  const midpoint = startOffset + Math.floor((endOffset - startOffset) / 2);
  return chunks.find((chunk) => chunk.startOffset <= midpoint && midpoint < chunk.endOffset)
    ?? chunks.find((chunk) => chunk.startOffset <= startOffset && startOffset < chunk.endOffset)
    ?? chunks[chunks.length - 1];
}

async function findNextStart(text, start, end, overlapTokens) {
  let low = start + 1;
  let high = end - 1;
  let best = end;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const cnt = await tokenCount(text.slice(middle, end));
    if (cnt <= overlapTokens) {
      best = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  if (best <= start) return start + 1;
  if (best >= end) return end;
  return best;
}

async function* segmentSource(source) {
  const text = source.text;
  const chunks = source.chunks;
  if (text.length === 0) {
    return;
  }
  let start = 0;
  let segmentIndex = 0;
  const targetTokens = workerData.targetTokens;
  const overlapTokens = workerData.overlapTokens;
  while (start < text.length) {
    let end = await largestTokenSafeEnd(text, start, targetTokens);
    if (end <= start) end = Math.min(start + 1, text.length);
    if (end > text.length) end = text.length;
    // Prefer whitespace boundary within last 20%
    const windowSize = Math.floor((end - start) * 0.2);
    if (windowSize > 0) {
      const searchStart = end - windowSize;
      let wsPos = -1;
      for (let i = end - 1; i >= searchStart; i--) {
        if (/\s/.test(text[i])) {
          wsPos = i + 1;
          break;
        }
      }
      if (wsPos !== -1 && wsPos > start && wsPos < end) {
        const cnt = await tokenCount(text.slice(start, wsPos));
        if (cnt <= targetTokens) {
          end = wsPos;
        }
      }
    }
    if (end <= start) end = Math.min(start + 1, text.length);
    const segText = text.slice(start, end);
    const chunk = containingChunk(chunks, start, end);
    yield {
      text: segText,
      startOffset: start,
      endOffset: end,
      sourceChunkIndex: chunk ? chunk.index : 0,
      segmentIndex: segmentIndex++,
    };
    if (end >= text.length) break;
    const nextStart = await findNextStart(text, start, end, overlapTokens);
    let adjusted = nextStart;
    if (adjusted <= start) adjusted = start + 1;
    if (adjusted > end) adjusted = end;
    if (adjusted <= start) adjusted = Math.min(start + 1, text.length);
    if (adjusted >= text.length) break;
    // Guarantee forward progress: if adjusted == start, force +1
    if (adjusted === start) adjusted = Math.min(start + 1, text.length);
    start = adjusted;
    // Safety: if start >= text.length break
    if (start >= text.length) break;
    // Prevent infinite loop: if segment is empty, advance by 1
    if (segmentIndex > 10000) break;
  }
}

function boundError(error) {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 300 ? raw.slice(0, 300) : raw;
}

// queues
const queryQueue = [];
const sourceQueue = [];
const cancelled = new Set();
let currentSource = null; // { id, source, segments, vectors, offset }
let busy = false;

process.on('message', (msg) => {
  if (!msg || typeof msg.id !== 'string' || typeof msg.kind !== 'string') return;
  if (msg.kind === 'cancel') {
    cancelled.add(msg.id);
    // remove from queues if pending
    for (let i = queryQueue.length - 1; i >= 0; i--) {
      if (queryQueue[i].id === msg.id) queryQueue.splice(i, 1);
    }
    for (let i = sourceQueue.length - 1; i >= 0; i--) {
      if (sourceQueue[i].id === msg.id) sourceQueue.splice(i, 1);
    }
    if (currentSource && currentSource.id === msg.id) {
      // will be checked before next batch; allow current extractor call to finish
    }
    return;
  }
  if (msg.kind === 'embed_query') {
    queryQueue.push({ id: msg.id, text: typeof msg.text === 'string' ? msg.text : '' });
  } else if (msg.kind === 'segment_source') {
    const src = msg.source;
    if (src && typeof src.id === 'string' && typeof src.hash === 'string' && typeof src.text === 'string' && Array.isArray(src.chunks)) {
      sourceQueue.push({ id: msg.id, source: src });
    } else {
      send({ id: msg.id, ok: false, error: boundError('invalid source') });
      return;
    }
  } else if (msg.kind === 'embed_segments' && typeof msg.sourceHash === 'string' && Array.isArray(msg.segments)) {
    sourceQueue.push({ id: msg.id, sourceHash: msg.sourceHash, segments: msg.segments });
  } else {
    return;
  }
  void pump();
});

async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queryQueue.length > 0 || sourceQueue.length > 0 || currentSource) {
      // prioritize queries
      if (queryQueue.length > 0) {
        const batch = queryQueue.splice(0, workerData.batchSize);
        const valid = batch.filter((j) => !cancelled.has(j.id));
        if (valid.length === 0) continue;
        try {
          const texts = valid.map((j) => j.text);
          const output = await (await extractor())(texts, { pooling: 'mean', normalize: true });
          for (let row = 0; row < valid.length; row += 1) {
            const entry = valid[row];
            if (cancelled.has(entry.id)) continue;
            const start = row * workerData.dimensions;
            const vec = new Float32Array(output.data.slice(start, start + workerData.dimensions));
            send({ id: entry.id, ok: true, kind: 'query', vector: vec });
          }
        } catch (err) {
          const msg = boundError(err);
          for (const entry of valid) {
            if (cancelled.has(entry.id)) continue;
            send({ id: entry.id, ok: false, error: msg });
          }
        }
        await yieldToMessages();
        continue;
      }

      // no queries, handle source
      if (!currentSource && sourceQueue.length > 0) {
        const next = sourceQueue.shift();
        if (!next || cancelled.has(next.id)) continue;
        if (next.source) {
          currentSource = { id: next.id, segmenter: segmentSource(next.source), segments: [] };
        } else {
          currentSource = { id: next.id, sourceHash: next.sourceHash, segments: next.segments, vectors: [], offset: 0 };
        }
      }

      if (currentSource) {
        if (cancelled.has(currentSource.id)) {
          currentSource = null;
          continue;
        }
        if (currentSource.segmenter) {
          try {
            const segment = await currentSource.segmenter.next();
            if (segment.done) {
              if (!cancelled.has(currentSource.id)) send({ id: currentSource.id, ok: true, kind: 'segments', segments: currentSource.segments });
              currentSource = null;
            } else {
              currentSource.segments.push(segment.value);
            }
          } catch (error) {
            if (!cancelled.has(currentSource.id)) send({ id: currentSource.id, ok: false, error: boundError(error) });
            currentSource = null;
          }
          // Admit IPC messages and prioritize queries between segmentation units,
          // not only between inference batches.
          await yieldToMessages();
          continue;
        }
        const remaining = currentSource.segments.length - currentSource.offset;
        if (remaining <= 0) {
          // finished
          const segs = currentSource.segments.map((s, idx) => ({
            sourceChunkIndex: s.sourceChunkIndex,
            segmentIndex: s.segmentIndex,
            startOffset: s.startOffset,
            endOffset: s.endOffset,
            text: s.text,
            vector: currentSource.vectors[idx],
          }));
          if (!cancelled.has(currentSource.id)) {
            send({ id: currentSource.id, ok: true, kind: 'source', sourceHash: currentSource.sourceHash, segments: segs });
          }
          currentSource = null;
          continue;
        }
        const batchSize = Math.min(workerData.batchSize, remaining);
        const batchSegs = currentSource.segments.slice(currentSource.offset, currentSource.offset + batchSize);
        const batchTexts = batchSegs.map((s) => s.text);
        try {
          const output = await (await extractor())(batchTexts, { pooling: 'mean', normalize: true });
          for (let row = 0; row < batchTexts.length; row += 1) {
            const start = row * workerData.dimensions;
            const vec = new Float32Array(output.data.slice(start, start + workerData.dimensions));
            currentSource.vectors.push(vec);
          }
          currentSource.offset += batchTexts.length;
        } catch (err) {
          const msg = boundError(err);
          if (!cancelled.has(currentSource.id)) {
            send({ id: currentSource.id, ok: false, error: msg });
          }
          currentSource = null;
        }
        // after each source batch, loop again to service queries
        await yieldToMessages();
        continue;
      }
    }
  } finally {
    busy = false;
  }
}
