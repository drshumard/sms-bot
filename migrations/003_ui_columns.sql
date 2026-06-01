-- Migration 003: UI support.
-- Adds a metadata column on messages so the admin UI can tag manual sends.
-- Optional — the app falls back gracefully if this isn't applied.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS metadata JSONB;

CREATE INDEX IF NOT EXISTS idx_messages_metadata
  ON messages USING gin (metadata);
