import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { ProviderConfigurationService } from './provider-configuration.js';
import type { ProviderModelSummary } from '../../contracts/src/providers.js';

/**
 * CatalogService — persists a JSON catalog of models per provider in
 * settings_store `model.catalog`. Logged immediately on authentication.
 */
export class CatalogService {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly providerConfig: ProviderConfigurationService,
  ) {}

  /** Persist models for a provider (replaces that provider's entry). */
  upsert(providerId: string, models: ProviderModelSummary[]): void {
    const raw = this.store.setting('model.catalog')?.value ?? '{}';
    let catalog: Record<string, ProviderModelSummary[]>;
    try {
      catalog = JSON.parse(raw) as Record<string, ProviderModelSummary[]>;
      if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) catalog = {};
    } catch {
      catalog = {};
    }
    catalog[providerId] = models;
    this.store.setSetting('model.catalog', JSON.stringify(catalog), new Date().toISOString());
  }

  /** Raw catalog (all providers, including unauthenticated). */
  list(): Record<string, ProviderModelSummary[]> {
    const raw = this.store.setting('model.catalog')?.value ?? '{}';
    try {
      const parsed = JSON.parse(raw) as Record<string, ProviderModelSummary[]>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed;
    } catch {
      return {};
    }
  }

  /** Only models from currently authenticated providers, grouped. */
  listAuthenticated(): Array<{ providerId: string; providerName: string; models: ProviderModelSummary[] }> {
    const catalog = this.list();
    const out: Array<{ providerId: string; providerName: string; models: ProviderModelSummary[] }> = [];
    for (const [providerId, models] of Object.entries(catalog)) {
      if (!models?.length) continue;
      if (!this.providerConfig.isAuthenticated(providerId)) continue;
      const providerName = this.providerConfig.getProviderName(providerId);
      out.push({ providerId, providerName, models });
    }
    return out;
  }
}
