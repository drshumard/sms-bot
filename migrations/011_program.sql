-- Migration 011: add program to contacts.
-- Identifies which program the participant is in. Used to dispatch the right
-- welcome message at enrollment, and (eventually) per-program schedules and
-- AI context. Free text so adding a new program is data-only, no migration.

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS program TEXT;

CREATE INDEX IF NOT EXISTS idx_contacts_program
  ON contacts(program)
  WHERE program IS NOT NULL;
