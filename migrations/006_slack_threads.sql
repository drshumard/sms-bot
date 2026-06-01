-- Migration 006: Slack thread bridge.
-- Maps a Slack message timestamp (the parent of a thread) to a contact, so
-- that when an operator replies in that thread we know which participant's
-- phone to text.

CREATE TABLE IF NOT EXISTS slack_threads (
  thread_ts  TEXT PRIMARY KEY,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_slack_threads_contact_created
  ON slack_threads(contact_id, created_at DESC);
