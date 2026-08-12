-- Version 53: generic settings store — the first-class storage for
-- operator-facing configuration (Settings page).
--
-- Every registered setting (extension SettingManifest) is a row here
-- unless its id is bound to a specialized backend (the model-provider
-- credential stays in provider_credentials, migration 051). Invariants:
--   * secret values are never returned by any API response (the settings
--     view reports presence/source/updated-at only);
--   * never exported: the audit-export registry is a whitelist and this
--     table is not part of it;
--   * values are only ever read by the application layer and handed to
--     tool-provider factories through the factory context.
CREATE TABLE IF NOT EXISTS settings_store (
  setting_id TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 4096),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
