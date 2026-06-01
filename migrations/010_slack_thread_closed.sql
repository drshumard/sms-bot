-- Migration 010: track which Slack threads are "closed" so subsequent inbounds
-- don't keep mirroring into a long-resolved escalation. When an operator
-- resolves a contact (UI or Slack button), we mark all of that contact's
-- existing threads as closed. Mirroring + getLatestSlackThreadForContact then
-- ignore closed rows, so a fresh escalation creates a fresh thread.

ALTER TABLE slack_threads
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;

-- Lookup helper: most recent OPEN thread for a contact.
CREATE INDEX IF NOT EXISTS idx_slack_threads_contact_open
  ON slack_threads(contact_id, created_at DESC)
  WHERE closed_at IS NULL;
