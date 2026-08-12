-- §13: settings_store is the ONE settings storage.
--
-- The dedicated credential tables (provider_credentials, migration 051;
-- web_search_credentials, migration 052) are retired after a safe 1:1
-- migration into their canonical settings_store ids. No key is discarded;
-- the generic settings resolver (migration 053) is the only backend from
-- here on, and the dedicated credential routes/methods are removed with
-- the tables.

PRAGMA foreign_keys = OFF;

INSERT OR IGNORE INTO settings_store(setting_id,value,created_at,updated_at)
SELECT 'provider.opencode-go-v1.api-key', api_key, created_at, updated_at FROM provider_credentials;

INSERT OR IGNORE INTO settings_store(setting_id,value,created_at,updated_at)
SELECT 'websearch.' || provider_id || '.api-key', api_key, created_at, updated_at FROM web_search_credentials;

DROP TABLE provider_credentials;
DROP TABLE web_search_credentials;
