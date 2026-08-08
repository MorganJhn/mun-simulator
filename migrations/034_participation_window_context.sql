-- §corrective S5: the durable participation window gains its terminal-tool
-- opportunity identity and the authoritative execution context.
--
-- tool_opportunity_id — the opportunity_id the terminal tool call (and the
-- provider/agent path) uses; distinct from the durable window id.
-- context_version — bumps when the window's context changes (a stale client
-- submission carrying an old version is rejected).
-- context_json — the authoritative typed ParticipationWindowContext
-- (discriminated union). Never exported publicly (§7.4) and never included
-- in public event payloads; operator-only.
ALTER TABLE participation_windows ADD COLUMN tool_opportunity_id TEXT;
ALTER TABLE participation_windows ADD COLUMN context_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE participation_windows ADD COLUMN context_json TEXT NOT NULL DEFAULT '{}';
