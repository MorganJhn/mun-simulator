-- Version 51: operator-configured provider credential (Settings page).
--
-- The row is a server-held secret equivalent to the OPENCODE_GO_API_KEY
-- environment variable. Invariants:
--   * never returned by any API response (settings only reports whether a
--     credential exists and its source/updated-at);
--   * never exported: the audit-export registry is a whitelist and this
--     table is not part of it;
--   * only ever sent to origins approved by the provider origin policy
--     (SEC-01) — the stored credential resolves through the same
--     resolveProviderProfile path as the environment credential.
CREATE TABLE IF NOT EXISTS provider_credentials (
  provider_id TEXT PRIMARY KEY,
  api_key TEXT NOT NULL CHECK (length(api_key) BETWEEN 1 AND 4096),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
