// db.js — Supabase-backed persistence.

const { createClient } = require('@supabase/supabase-js');
const logger = require('./lib/logger');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false }, db: { schema: 'public' } }
);

async function upsertContact({ id, phone, first_name, last_name, email, program, start_date, program_data }) {
  const row = {
    id, phone,
    first_name: first_name || null,
    last_name: last_name || null,
    email: email || null,
    program: program || null,
    start_date,
    program_data: program_data || null
  };
  const { data, error } = await supabase
    .from('contacts')
    .upsert(row, { onConflict: 'id', ignoreDuplicates: false })
    .select().single();
  if (error) {
    // Older schemas may be missing newer columns. Drop them and retry.
    if (error.code === '42703' || error.code === 'PGRST204') {
      logger.warn({ msg: error.message }, '[db] contacts column missing — falling back. Run pending migrations (007, 009, 011).');
      const fallback = { ...row };
      delete fallback.last_name;
      delete fallback.email;
      delete fallback.program;
      const retry = await supabase
        .from('contacts')
        .upsert(fallback, { onConflict: 'id', ignoreDuplicates: false })
        .select().single();
      if (retry.error) throw retry.error;
      return retry.data;
    }
    throw error;
  }
  return data;
}

async function getContactByPhone(phone) {
  const { data, error } = await supabase
    .from('contacts').select('*').eq('phone', phone).maybeSingle();
  if (error) throw error;
  return data;
}

async function getContactById(id) {
  const { data, error } = await supabase
    .from('contacts').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  return data;
}

async function getContactByEmail(email) {
  if (!email) return null;
  const { data, error } = await supabase
    .from('contacts').select('*')
    .ilike('email', String(email).trim())
    .maybeSingle();
  if (error) {
    // Older schemas without the email column — surface as "not found" so the
    // cancellations endpoint reports it as such instead of 500ing.
    if (error.code === '42703' || error.code === 'PGRST204' || error.code === 'PGRST205') return null;
    throw error;
  }
  return data;
}

async function getActiveContactsDueToday({ firstDay, intervalDays, totalDays } = {}) {
  // Prefer the new parameterized function. Fall back to the legacy one if
  // migration 005 hasn't been applied yet.
  if (firstDay != null) {
    const { data, error } = await supabase.rpc('get_contacts_due', {
      p_first_day: firstDay,
      p_interval_days: intervalDays,
      p_total_days: totalDays
    });
    if (!error) return data || [];
    if (error.code !== '42883' && error.code !== 'PGRST202') {
      // 42883 = function not found, PGRST202 = no matching function
      throw error;
    }
    logger.warn('[db] get_contacts_due() missing — falling back to legacy. Run migration 005 to enable dynamic schedule.');
  }
  const { data, error } = await supabase.rpc('get_contacts_due_today');
  if (error) throw error;
  return data || [];
}

async function recordMessage({ contact_id, direction, body, week_number = null, twilio_sid = null, manual = false, metadata = null }) {
  const row = { contact_id, direction, body, week_number, twilio_sid };
  if (metadata) row.metadata = metadata;
  else if (manual) row.metadata = { manual: true };

  const { data, error } = await supabase
    .from('messages').insert(row).select().single();

  if (error) {
    if (error.code === '23505') {
      logger.warn({ contact_id, week_number }, '[db] duplicate scheduled message, ignoring');
      return null;
    }
    // metadata column may not exist on older schemas — retry without
    if (error.code === '42703' && row.metadata) {
      delete row.metadata;
      const retry = await supabase.from('messages').insert(row).select().single();
      if (retry.error) throw retry.error;
      return retry.data;
    }
    throw error;
  }
  return data;
}

async function hasScheduledMessageBeenSent(contactId, weekNumber) {
  const { data, error } = await supabase
    .from('messages').select('id')
    .eq('contact_id', contactId).eq('direction', 'out').eq('week_number', weekNumber)
    .limit(1).maybeSingle();
  if (error) throw error;
  return !!data;
}

async function getRecentMessages(contactId, limit = 30) {
  const { data, error } = await supabase
    .from('messages')
    .select('id, direction, body, week_number, sent_at, metadata')
    .eq('contact_id', contactId)
    .order('sent_at', { ascending: false })
    .limit(limit);
  if (error) {
    if (error.code === '42703') {
      const retry = await supabase.from('messages')
        .select('id, direction, body, week_number, sent_at')
        .eq('contact_id', contactId)
        .order('sent_at', { ascending: false })
        .limit(limit);
      if (retry.error) throw retry.error;
      return (retry.data || []).reverse();
    }
    throw error;
  }
  return (data || []).reverse().map(m => ({
    ...m,
    manual: m.metadata?.manual === true,
    boundary: m.metadata?.boundary || null,
    simulated_week: m.metadata?.simulated ? m.metadata?.simulated_week || null : null
  }));
}

// Trim history to only what the AI should consider for the next reply:
// everything strictly after the most recent boundary row. The boundary row
// itself is also dropped (it's a control marker, not part of the conversation).
function trimHistoryForAi(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages || [];
  let cutIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].boundary) { cutIdx = i; break; }
  }
  return cutIdx >= 0 ? messages.slice(cutIdx + 1) : messages;
}

// Insert a boundary row indicating the operator resolved the participant's
// situation out-of-band. The row exists in the DB so the UI can render it
// as a visual divider, but it's never sent over SMS and is filtered out of
// what the AI sees.
async function insertBoundary(contactId, { kind = 'resolved', actor = 'operator' } = {}) {
  const metadata = { boundary: kind, resolved_by: actor, resolved_at: new Date().toISOString() };
  const body = `[operator marked ${kind} out-of-band]`;
  const { data, error } = await supabase
    .from('messages')
    .insert({ contact_id: contactId, direction: 'out', body, metadata })
    .select().single();
  if (error) {
    if (error.code === '42703') {
      logger.warn('[db] messages.metadata missing — run migration 008 to enable resolve markers');
      return null;
    }
    throw error;
  }
  return data;
}

async function setStatus(contactId, status) {
  const { error } = await supabase.from('contacts').update({ status }).eq('id', contactId);
  if (error) throw error;
}

async function updateContactFields(contactId, fields) {
  const clean = {};
  if (fields.first_name !== undefined) clean.first_name = fields.first_name;
  if (fields.last_name !== undefined) clean.last_name = fields.last_name;
  if (fields.email !== undefined) clean.email = fields.email;
  if (fields.program !== undefined) clean.program = fields.program;
  if (fields.start_date !== undefined && fields.start_date) clean.start_date = fields.start_date;
  if (Object.keys(clean).length === 0) return;
  const { error } = await supabase.from('contacts').update(clean).eq('id', contactId);
  if (error) {
    if (error.code === '42703' || error.code === 'PGRST204') {
      logger.warn({ msg: error.message }, '[db] contacts column missing on update — retrying without newer fields. Run pending migrations.');
      delete clean.last_name;
      delete clean.email;
      delete clean.program;
      if (Object.keys(clean).length === 0) return;
      const retry = await supabase.from('contacts').update(clean).eq('id', contactId);
      if (retry.error) throw retry.error;
      return;
    }
    throw error;
  }
}

async function listContacts({ limit = 500 } = {}) {
  const { data, error } = await supabase
    .from('contacts').select('*')
    .order('created_at', { ascending: false }).limit(limit);
  if (error) throw error;
  return data || [];
}

// ============================================================
// UI-specific queries
// ============================================================

async function searchContacts({ q = '', status = 'all', limit = 500 } = {}) {
  let query = supabase
    .from('contacts')
    .select('*, messages(sent_at)')
    .order('created_at', { ascending: false })
    .limit(limit);

  if (status && status !== 'all') {
    query = query.eq('status', status);
  }
  if (q && q.trim()) {
    const term = q.trim().replace(/[%_]/g, ''); // strip wildcards
    query = query.or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,email.ilike.%${term}%,phone.ilike.%${term}%,id.ilike.%${term}%`);
  }

  const { data, error } = await query;
  if (error) throw error;

  return (data || []).map(c => {
    const day = Math.max(1, Math.floor((Date.now() - new Date(c.start_date)) / 86400000) + 1);
    const lastMsg = (c.messages || []).reduce(
      (acc, m) => !acc || m.sent_at > acc ? m.sent_at : acc,
      null
    );
    const { messages, ...rest } = c;
    return { ...rest, day_in_program: day, last_message_at: lastMsg };
  });
}

async function getDashboardStats(schedule) {
  const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);

  const [active, dueToday, sentToday, inbound24h] = await Promise.all([
    supabase.from('contacts').select('id', { count: 'exact', head: true }).eq('status', 'active'),
    getActiveContactsDueToday(schedule),
    supabase.from('messages').select('id', { count: 'exact', head: true })
      .eq('direction', 'out').gte('sent_at', todayStart.toISOString()),
    supabase.from('messages').select('id', { count: 'exact', head: true })
      .eq('direction', 'in').gte('sent_at', since24h)
  ]);

  if (active.error) throw active.error;
  if (sentToday.error) throw sentToday.error;
  if (inbound24h.error) throw inbound24h.error;

  return {
    active: active.count || 0,
    sending_today: (dueToday || []).length,
    sent_today: sentToday.count || 0,
    inbound_24h: inbound24h.count || 0
  };
}

async function getRecentInbound(hours = 24, limit = 10) {
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  const { data, error } = await supabase
    .from('messages')
    .select('id, contact_id, body, sent_at, contacts(first_name, last_name, phone)')
    .eq('direction', 'in')
    .gte('sent_at', since)
    .order('sent_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data || []).map(m => ({
    id: m.id,
    contact_id: m.contact_id,
    body: m.body,
    sent_at: m.sent_at,
    first_name: m.contacts?.first_name,
    last_name: m.contacts?.last_name,
    phone: m.contacts?.phone
  }));
}

// ============================================================
// Settings
// ============================================================
async function getAllSettings() {
  const { data, error } = await supabase
    .from('app_settings').select('key, value');
  if (error) {
    // table missing — surface as empty so the app falls back to defaults
    if (error.code === '42P01') {
      logger.warn('[db] app_settings table missing — run migration 004');
      return [];
    }
    throw error;
  }
  return data || [];
}

async function setSetting(key, value) {
  const { error } = await supabase
    .from('app_settings')
    .upsert({ key, value }, { onConflict: 'key' });
  if (error) throw error;
}

// ============================================================
// Slack thread bridge
// ============================================================
async function saveSlackThread({ thread_ts, contact_id, channel }) {
  const { error } = await supabase
    .from('slack_threads')
    .insert({ thread_ts, contact_id, channel });
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') {
      logger.warn('[db] slack_threads table missing — run migration 006');
      return;
    }
    if (error.code === '23505') return; // already exists, fine
    throw error;
  }
}

async function getContactIdByThreadTs(thread_ts) {
  const { data, error } = await supabase
    .from('slack_threads')
    .select('contact_id, channel')
    .eq('thread_ts', thread_ts)
    .maybeSingle();
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') return null;
    throw error;
  }
  return data || null;
}

async function getLatestSlackThreadForContact(contactId) {
  // Prefer the OPEN thread (closed_at IS NULL). Falls back to ignoring the
  // filter if the column doesn't exist yet (pre-migration 010).
  let { data, error } = await supabase
    .from('slack_threads')
    .select('thread_ts, channel, created_at')
    .eq('contact_id', contactId)
    .is('closed_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') return null;
    if (error.code === '42703' || error.code === 'PGRST204') {
      logger.warn('[db] slack_threads.closed_at missing — run migration 010. Falling back to "latest" semantics.');
      const retry = await supabase
        .from('slack_threads')
        .select('thread_ts, channel, created_at')
        .eq('contact_id', contactId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (retry.error) throw retry.error;
      return retry.data || null;
    }
    throw error;
  }
  return data || null;
}

// Mark every open thread for this contact as closed. Called when an operator
// resolves the contact so subsequent inbounds don't mirror into a stale
// thread. Idempotent — closed rows stay closed.
async function closeSlackThreadsForContact(contactId) {
  const { error } = await supabase
    .from('slack_threads')
    .update({ closed_at: new Date().toISOString() })
    .eq('contact_id', contactId)
    .is('closed_at', null);
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') return;
    if (error.code === '42703' || error.code === 'PGRST204') {
      logger.warn('[db] slack_threads.closed_at missing — run migration 010. Cannot close threads.');
      return;
    }
    throw error;
  }
}

async function ping() {
  const { error } = await supabase.from('contacts').select('id', { count: 'exact', head: true });
  if (error) throw error;
  return true;
}

module.exports = {
  supabase,
  upsertContact,
  getContactByPhone,
  getContactById,
  getContactByEmail,
  getActiveContactsDueToday,
  hasScheduledMessageBeenSent,
  recordMessage,
  getRecentMessages,
  trimHistoryForAi,
  insertBoundary,
  setStatus,
  updateContactFields,
  listContacts,
  searchContacts,
  getDashboardStats,
  getRecentInbound,
  getAllSettings,
  setSetting,
  saveSlackThread,
  getContactIdByThreadTs,
  getLatestSlackThreadForContact,
  closeSlackThreadsForContact,
  ping
};
