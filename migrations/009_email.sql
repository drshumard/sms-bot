-- Migration 009: add email to contacts. Used to identify the participant
-- in the EHR. Stored as plain text (no normalisation) since GHL is the
-- source of truth — we just store what they send us.

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS email TEXT;

CREATE INDEX IF NOT EXISTS idx_contacts_email
  ON contacts(email)
  WHERE email IS NOT NULL;
