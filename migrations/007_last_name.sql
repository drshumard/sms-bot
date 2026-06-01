-- Migration 007: add last_name to contacts so the UI can disambiguate
-- people who share a first name. Also exposed via the "due today" SQL
-- functions used by the scheduler/dashboard.

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS last_name TEXT;

-- Refresh both schedule functions to include last_name in their output.
-- Postgres won't let CREATE OR REPLACE change a function's return type,
-- so we drop the old signatures first.
DROP FUNCTION IF EXISTS get_contacts_due_today();
DROP FUNCTION IF EXISTS get_contacts_due(INT, INT, INT);

CREATE OR REPLACE FUNCTION get_contacts_due_today()
RETURNS TABLE (
  id               TEXT,
  phone            TEXT,
  first_name       TEXT,
  last_name        TEXT,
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
    c.last_name,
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

CREATE OR REPLACE FUNCTION get_contacts_due(
  p_first_day     INT DEFAULT 9,
  p_interval_days INT DEFAULT 7,
  p_total_days    INT DEFAULT 180
)
RETURNS TABLE (
  id               TEXT,
  phone            TEXT,
  first_name       TEXT,
  last_name        TEXT,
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
    c.last_name,
    c.start_date,
    c.status,
    (CURRENT_DATE - c.start_date)::int AS days_since_start,
    (((CURRENT_DATE - c.start_date)::int - (p_first_day - 1)) / GREATEST(p_interval_days, 1) + 1)::int AS week_number
  FROM contacts c
  WHERE c.status = 'active'
    AND (CURRENT_DATE - c.start_date)::int >= (p_first_day - 1)
    AND (CURRENT_DATE - c.start_date)::int <= p_total_days
    AND ((CURRENT_DATE - c.start_date)::int - (p_first_day - 1)) % GREATEST(p_interval_days, 1) = 0;
$$;
