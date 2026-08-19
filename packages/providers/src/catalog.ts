/**
 * Provider model catalog — adapted from pi's @earendil-works/pi-ai
 * multi-provider system (see pi/packages/ai/src/providers).
 *
 * We import pi-ai's static opencode catalogs as a dependency instead of
 * re-implementing the 75+ provider list from scratch. Live models are
 * fetched from the provider endpoint (GET {baseUrl}/models) and merged
 * with the static catalog — the provider endpoint is the source of
 * truth, the static catalog provides per-model baseUrl/api/thinking
 * metadata when the live endpoint does not advertise it.
 *
 * This file is the single source for model dropdown + per-model endpoint
 * resolution, so opencode-go's per-model baseUrls (e.g. /v1 vs / for
 * anthropic) are handled correctly.
 */
import goData from "./data/opencode-go.json" with { type: "json" };
import zenData from "./data/opencode.json" with { type: "json" };

// Pi's catalog is grouped by api: { "openai-completions": { "model-id": {...} }, ... }
// Flatten it to model id → model.
export type PiModel = {
  id: string;
  name?: string;
  api: string;
  provider: string;
  baseUrl: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  compat?: Record<string, unknown>;
  contextWindow?: number;
};

function flatten(data: Record<string, Record<string, PiModel>>): Record<string, PiModel> {
  const out: Record<string, PiModel> = {};
  for (const byApi of Object.values(data)) {
    for (const [id, model] of Object.entries(byApi)) out[id] = model;
  }
  return out;
}
const GO_MODELS = flatten(goData as unknown as Record<string, Record<string, PiModel>>);
const ZEN_MODELS = flatten(zenData as unknown as Record<string, Record<string, PiModel>>);

// Unified lookup: model id → PiModel (prefer go, then zen)
const UNIFIED = new Map<string, PiModel>();
for (const m of Object.values(GO_MODELS)) UNIFIED.set(m.id, m);
for (const m of Object.values(ZEN_MODELS)) if (!UNIFIED.has(m.id)) UNIFIED.set(m.id, m);

export function getPiModel(modelId: string): PiModel | undefined {
  return UNIFIED.get(modelId);
}

export function listPiModels(providerId?: string): PiModel[] {
  if (providerId === "opencode-go-v1" || providerId === "opencode-go") {
    return Object.values(GO_MODELS);
  }
  if (providerId === "opencode") {
    return Object.values(ZEN_MODELS);
  }
  // Unknown provider (e.g. generic-openai) has no static catalog — live only
  return [];
}

export function getModelBaseUrl(modelId: string, fallbackBaseUrl: string): string {
  const m = getPiModel(modelId);
  if (m?.baseUrl) return m.baseUrl;
  return fallbackBaseUrl;
}

export function getModelApi(modelId: string): string | undefined {
  return getPiModel(modelId)?.api;
}

export function getModelThinkingLevels(modelId: string): string[] {
  const m = getPiModel(modelId);
  if (!m?.thinkingLevelMap) return [];
  return Object.entries(m.thinkingLevelMap)
    .filter(([, v]) => v !== null)
    .map(([k]) => k);
}

export function getModelReasoningEfforts(modelId: string): string[] {
  // Pi's thinkingLevelMap maps pi levels (off, minimal, low, medium, high, xhigh, max)
  // to provider values. We expose the pi levels that are supported.
  return getModelThinkingLevels(modelId);
}

/** Resolve the full chat/completions endpoint for a model.
 * ponytail: unified gateway — per-model baseUrl kept for catalog reasoning
 * only; all opencode gateway calls go through the configured endpoint's
 * /chat/completions (gateway translates anthropic/responses). Direct
 * per-model endpoints only when bypassing the gateway. */
export function resolveModelEndpoint(modelId: string, fallbackEndpoint: string): string {
  const base = fallbackEndpoint.replace(/\/+$/, "");
  // Respect a custom endpoint (localhost, proxy, test fake) — don't
  // override with the catalog's hardcoded opencode URL, otherwise
  // preparation with a custom/test endpoint sends to the wrong host
  // and stalls as blocked_provider.
  return `${base}/chat/completions`;
}

/** All models for a provider, merging static catalog + live ids (deduped). */
export function allModelsForProvider(providerId: string, liveIds: string[] = []): PiModel[] {
  const staticList = listPiModels(providerId);
  const staticIds = new Set(staticList.map((m) => m.id));
  const extra = liveIds
    .filter((id) => !staticIds.has(id))
    .map((id) => ({
      id,
      api: "openai-completions",
      provider: providerId,
      baseUrl: getModelBaseUrl(id, "https://opencode.ai/zen/go/v1"),
      reasoning: false,
    } as PiModel));
  return [...staticList, ...extra];
}
