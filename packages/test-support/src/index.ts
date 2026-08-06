export class FixedClock {
  constructor(private value = new Date('2024-01-01T00:00:00.000Z')) {}
  now(): Date { return new Date(this.value); }
  advance(milliseconds: number): void { this.value = new Date(this.value.getTime() + milliseconds); }
}
export class FaultInjector {
  private readonly boundaries = new Set<string>();
  failAt(boundary: string): void { this.boundaries.add(boundary); }
  check(boundary: string): void { if (this.boundaries.delete(boundary)) throw new Error(`Injected fault at ${boundary}`); }
}
export { leasedAdvance } from './leased-advance.js';
