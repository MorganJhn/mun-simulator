-- §audit BENCH-03: token telemetry must record HOW the count was produced.
-- Both adapters currently estimate from UTF-8 byte length; marking the
-- method keeps heuristic values from presenting as exact token counts.
-- Values: 'actual' | 'provider_reported' | 'tokenizer_estimated' | 'byte_estimated'
ALTER TABLE context_telemetry ADD COLUMN count_method TEXT NOT NULL DEFAULT 'byte_estimated';
