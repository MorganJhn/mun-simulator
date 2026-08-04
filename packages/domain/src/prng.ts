import { createHash } from 'node:crypto';

export class Xoshiro128StarStar {
  private state: Uint32Array;
  constructor(seed: string) { const h = createHash('sha256').update(seed).digest(); this.state = new Uint32Array([h.readUInt32LE(0), h.readUInt32LE(4), h.readUInt32LE(8), h.readUInt32LE(12)]); }
  private rotl(x: number, k: number): number { return ((x << k) | (x >>> (32 - k))) >>> 0; }
  next(): number { const s = this.state; const result = Math.imul(this.rotl(Math.imul(s[1]!, 5), 7), 9) >>> 0; const t = (s[1]! << 9) >>> 0; s[2] = (s[2]! ^ s[0]!) >>> 0; s[3] = (s[3]! ^ s[1]!) >>> 0; s[1] = (s[1]! ^ s[2]!) >>> 0; s[0] = (s[0]! ^ s[3]!) >>> 0; s[2] = (s[2]! ^ t) >>> 0; s[3] = this.rotl(s[3]!, 11); return result / 0x100000000; }
}
export function derivedSeed(runSeed: string, purpose: string, stepSeq: number): string { return createHash('sha256').update(`${runSeed}:${purpose}:${stepSeq}`).digest('hex'); }
export function deterministicPick<T>(runSeed: string, purpose: string, stepSeq: number, candidates: T[]): { result: T; seed: string } { if (!candidates.length) throw new Error('Cannot select from an empty list'); const seed = derivedSeed(runSeed, purpose, stepSeq); return { result: candidates[Math.floor(new Xoshiro128StarStar(seed).next() * candidates.length)]!, seed }; }
