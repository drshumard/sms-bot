-- Migration 001: initial schema
-- Run this in Supabase SQL Editor (Dashboard → SQL Editor → New Query)

-- ============================================================
-- contacts
-- ============================================================
CREATE TABLE IF NOT EXISTS contacts (
  id           TEXT PRIMARY KEY,                          -- GHL contact id
  phone        TEXT NOT NULL UNIQUE,                      -- E.164, e.g. +15555551234
  first_name   TEXT,
  start_date   DATE NOT NULL,                             -- day 1 of the program
  program_data JSONB,
  status       TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'paused', 'opted_out', 'completed')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_contacts_phone
  ON contacts(phone);

CREATE INDEX IF NOT EXISTS idx_contacts_status_start
  ON contacts(status, start_date);

-- updated_at trigger
CREATE OR REPLACE FUNCTION touch_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_contacts_updated_at ON contacts;
CREATE TRIGGER trg_contacts_updated_at
  BEFORE UPDATE ON contacts
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ============================================================
-- messages (full conversation log, in + out)
-- ============================================================
CREATE TABLE IF NOT EXISTS messages (
  id          BIGSERIAL PRIMARY KEY,
  contact_id  TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  body        TEXT NOT NULL,
  week_number INT,                                          -- 1..25 for scheduled outbound; NULL for replies
  twilio_sid  TEXT,
  sent_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_contact_time
  ON messages(contact_id, sent_at DESC);

-- Idempotency: a scheduled outbound for (contact, week) can exist only once.
-- This is the safety net against double-sends if the scheduler runs twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_scheduled
  ON messages(contact_id, week_number)
  WHERE direction = 'out' AND week_number IS NOT NULL;

-- ============================================================
-- get_contacts_due_today()
-- Returns active contacts whose day-in-program is a scheduled SMS day.
-- Convention: enrollment day = day 1. First SMS at day 9 (8 days after start),
-- then every 7 days through day 180 (~6 months).
-- ============================================================
CREATE OR REPLACE FUNCTION get_contacts_due_today()
RETURNS TABLE (
  id               TEXT,
  phone            TEXT,
  first_name       TEXT,
  start_date       DATE,
  status           TEXT,
  days_since_start INT,
  week_number      INT
)
LANGUAGE sql STABLE
AS $$
  SELECT
    c.id,
    c.phone,
    c.first_name,
    c.start_date,
    c.status,
    (CURRENT_DATE - c.start_date)::int AS days_since_start,
    (((CURRENT_DATE - c.start_date)::int - 8) / 7 + 1)::int AS week_number
  FROM contacts c
  WHERE c.status = 'active'
    AND (CURRENT_DATE - c.start_date)::int >= 8
    AND (CURRENT_DATE - c.start_date)::int <= 180
    AND ((CURRENT_DATE - c.start_date)::int - 8) % 7 = 0;
$$;

-- ============================================================
-- OPTIONAL: schedule the daily send with pg_cron
-- Uncomment after enabling pg_cron in your Supabase project
-- (Dashboard → Database → Extensions → enable "pg_cron" and "pg_net")
-- ============================================================
-- SELECT cron.schedule(
--   'sms-send-due-daily',
--   '0 14 * * *',  -- 14:00 UTC; adjust for your audience
--   $$
--     SELECT net.http_post(
--       url := 'https://YOUR-HOST/jobs/send-due',
--       headers := jsonb_build_object('x-admin-key', 'YOUR-ADMIN-KEY')
--     );
--   $$
-- );
