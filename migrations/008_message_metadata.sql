-- Migration 008: ensure messages.metadata JSONB column exists.
-- Earlier code already attempts to write a metadata field and falls back
-- gracefully if the column is missing, but the new boundary/resolve flow
-- relies on it being there. Idempotent — safe to re-run.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS metadata JSONB;

-- Partial index makes the "latest boundary for contact X" lookup fast.
-- The AI history filter scans for the most recent row where metadata
-- contains a boundary marker, scoped to a contact.
CREATE INDEX IF NOT EXISTS idx_messages_boundary
  ON messages(contact_id, sent_at DESC)
  WHERE metadata ? 'boundary';
