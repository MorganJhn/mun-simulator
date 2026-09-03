import type { BUNDLED_EMBEDDING_MODEL } from './model.js';

export type EmbeddingModelSummary = {
  id: typeof BUNDLED_EMBEDDING_MODEL.id;
  label: typeof BUNDLED_EMBEDDING_MODEL.label;
  fingerprint: typeof BUNDLED_EMBEDDING_MODEL.fingerprint;
  dimensions: typeof BUNDLED_EMBEDDING_MODEL.dimensions;
};

export type IndexableSource = {
  id: string;
  hash: string;
  text: string;
  chunks: Array<{ index: number; startOffset: number; endOffset: number }>;
};

export type EmbeddedSource = {
  sourceHash: string;
  segments: Array<{
    sourceChunkIndex: number;
    segmentIndex: number;
    startOffset: number;
    endOffset: number;
    text: string;
    vector: Float32Array;
  }>;
};

export type SourceSegment = Omit<EmbeddedSource['segments'][number], 'vector'>;
export type EmbeddingVectorLookup = (inputHashes: string[]) => Map<string, Float32Array>;

export interface EmbeddingRuntime {
  readonly model: typeof BUNDLED_EMBEDDING_MODEL;
  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array>;
  embedSource(source: IndexableSource, signal?: AbortSignal, lookupVectors?: EmbeddingVectorLookup): Promise<EmbeddedSource>;
  close(): Promise<void>;
}
