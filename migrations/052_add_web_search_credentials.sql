-- Version 52: operator-configured web-search provider credential (Settings
-- page → Web search section).
--
-- Each row is a server-held secret equivalent to the matching environment
-- variable (EXA_API_KEY, TAVILY_API_KEY, BRAVE_API_KEY, SERPER_API_KEY,
-- FIRECRAWL_API_KEY). Invariants (same as provider_credentials, migration
-- 051):
--   * never returned by any API response (settings only reports whether a
--     credential exists per provider);
--   * never exported: the audit-export registry is a whitelist and this
--     table is not part of it;
--   * only ever sent to the web-search provider endpoint the operator
--     selected for the scenario (exa → api.exa.ai, etc.).
CREATE TABLE IF NOT EXISTS web_search_credentials (
  provider_id TEXT PRIMARY KEY CHECK (provider_id IN ('exa','tavily','brave','serper','firecrawl')),
  api_key TEXT NOT NULL CHECK (length(api_key) BETWEEN 1 AND 4096),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
