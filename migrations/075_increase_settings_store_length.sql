-- Version 75: increase settings_store value length for model.catalog
-- The catalog stores JSON per provider (up to 65536 chars); the original
-- 4096 limit rejects providers with many models (e.g., OpenAI 38 models).
PRAGMA foreign_keys=OFF;
CREATE TABLE settings_store_new (
  setting_id TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 65536),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO settings_store_new SELECT * FROM settings_store;
DROP TABLE settings_store;
ALTER TABLE settings_store_new RENAME TO settings_store;
