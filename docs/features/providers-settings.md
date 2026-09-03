# Providers and settings

Model-provider wiring and simulation defaults. Env wins, server-held, never echoed; inference only via explicit probes.

## Sub-features

- providers: `GET /api/v1/providers` (readiness per provider), `GET /api/v1/models/catalog` (picker source of truth).
- credentials: `PUT|DELETE /api/v1/providers/:id/credential` (SQLite-held, restart-safe, env wins, never echoed — only `{configured, source, updatedAt}`).
- models: `GET .../:id/models`, `POST .../models/refresh` (never inference; failures keep last-known + stale flag), reasoning-levels get.
- probes: `POST .../:id/probes` (or `custom-openai/probes`, legacy `POST /api/v1/provider-probe`, CLI `provider probe`) — the ONLY inference-touching, possibly billable call; mock profile in mock mode. `GET /api/v1/providers/probes` lists probe history; legacy `GET .../:id/reasoning-efforts` aliases reasoning-levels; `GET .../:id/connection` reports auth readiness only (never infers).
- custom-openai: `PUT /api/v1/providers/custom-openai` (HTTPS-only except loopback, no query/fragment in baseUrl, `redirect: 'error'` origin lock).
- settings: `GET /api/v1/settings`, `PUT|DELETE /api/v1/settings/values/:id` (default provider/model/reasoning for NEW runs), monitor LLM defaults.
- web-search: provider keys (Exa/Tavily/Brave/Serper/Firecrawl/SearXNG) via env or Settings → Web search; enabled per scenario via `tool_policy`.

## How to get to it (user POV)

Operator opens Settings page (`#settings`): tabs Provider / Embeddings. Provider tab: 33-provider select + credential input (never prefilled; Authenticate disabled while empty) with key-readiness badges; custom-OpenAI form (baseUrl/model/protocol/key); invocation defaults (adapter, reasoning effort, timeouts); explicit Probe button with billable warning; Web-search key section (6 rows: Brave/Exa/Firecrawl/Serper/Tavily + SearXNG URL; Show value + Save/Remove; env wins). Embeddings tab: MiniLM-L6-v2 bundled radio (local, 384-dim); hosted/provider options disabled (Coming soon). Saved defaults apply to new runs only. The Runtime page (`#runtime`, RuntimePage): sections Models (delegate/chair/monitor selects + live readout), Monitor (mode/format/prompt/triggers + Apply LLM judge defaults), Web search (same 6 key rows), Simulation limits (continuations, token budget, source reads, memory limits, speech rate, note intervals), Runtime (read-only API address/adapter/credential/catalog deflist); dirty savebar ('Unsaved changes apply to future runs only' + Discard/Save). (Tabs + controls verified in live DOM and matched to source.)

## Driving it with API and CLI

```bash
curl -H "Authorization: Bearer $TOKEN" $BASE/api/v1/providers
curl -XPUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"apiKey":"<key>"}' $BASE/api/v1/providers/openai/credential
curl -XPOST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"modelId":"<m>"}' $BASE/api/v1/providers/openai/probes
```

- Provider-origin and pi-provider-runtime tests are the crucible: redirect/off-origin inference is blocked (`provider_origin_forbidden`).
- Listing/refresh/reasoning-levels never infer — assert no provider network on those paths.

## Gotchas

- Env key beats stored credential silently; a Settings save that "does nothing" usually means env is set.
- Probes cost money on provider runs; automation must use mock mode or explicit approval.
- Aliases: `opencode-go-v1` → `opencode-go`, `generic-openai` → `custom-openai` — old runs still read.
