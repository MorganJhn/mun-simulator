-- Version 3: store the full normalized message payload for gateway-compatible replay.
-- The OpenAI-strict gateway requires assistant tool_calls metadata and tool_call_id
-- on tool messages. The payload column carries {role, content, toolCalls, toolCallId}
-- so session history replay preserves the tool-call shape.
ALTER TABLE provider_messages ADD COLUMN normalized_payload_json TEXT;
