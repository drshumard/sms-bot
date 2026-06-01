-- Migration 005: parameterized "due today" function.
-- The previous version hard-coded the 9/7/180 schedule. We now pass the
-- schedule from the app so /app/settings can change it without a redeploy.

CREATE OR REPLACE FUNCTION get_contacts_due(
  p_first_day     INT DEFAULT 9,
  p_interval_days INT DEFAULT 7,
  p_total_days    INT DEFAULT 180
)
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
    (((CURRENT_DATE - c.start_date)::int - (p_first_day - 1)) / GREATEST(p_interval_days, 1) + 1)::int AS week_number
  FROM contacts c
  WHERE c.status = 'active'
    AND (CURRENT_DATE - c.start_date)::int >= (p_first_day - 1)
    AND (CURRENT_DATE - c.start_date)::int <= p_total_days
    AND ((CURRENT_DATE - c.start_date)::int - (p_first_day - 1)) % GREATEST(p_interval_days, 1) = 0;
$$;
