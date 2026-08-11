import type { ProviderAdapter, ProviderCallInput, ProviderCallResult, TokenCountMethod } from './types.js';

/** Routes each delegate to its snapshotted delegation-type provider profile. */
export class DelegationRoutingAdapter implements ProviderAdapter {
  readonly id: string;

  constructor(private readonly fallback: ProviderAdapter, private readonly routes: ReadonlyMap<string, ProviderAdapter>) {
    this.id = routes.size ? `delegation-router:${fallback.id}` : fallback.id;
  }

  complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    return (this.routes.get(input.delegateId) ?? this.fallback).complete(input);
  }

  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> {
    return this.fallback.countTokens(input);
  }

  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> {
    return this.fallback.probe(input);
  }
}
