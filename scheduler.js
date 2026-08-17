// scheduler.js — finds contacts due for a weekly SMS and sends them.
// Can be triggered three ways:
//   1. HTTP POST /jobs/send-due (recommended in prod: pg_cron, Inngest, Vercel Cron, GitHub Actions)
//   2. In-process node-cron (fallback / dev)
//   3. Manually: `npm run trigger`

const cron = require('node-cron');
const db = require('./db');
const ai = require('./ai');
const settings = require('./settings');
const { sendSms, isInternationalNumber } = require('./lib/twilio-client');
const logger = require('./lib/logger');

// Per-program day cap: returns the override for this contact's program if
// one is set, otherwise the global schedule_total_days. Used to short-circuit
// participants whose program ends before the global window.
function totalDaysForProgram(contact, s) {
  const program = settings.findProgram(s, contact.program);
  const override = program && Number.isFinite(program.total_days) ? program.total_days : null;
  return override != null ? override : s.schedule_total_days;
}

// Process one contact end-to-end. Pure function (no shared state) so it's
// safe to run N of these in parallel.
async function processOne(contact, lastWeek, settingsCache) {
  // International numbers can never be texted (Twilio 21408) — skip before
  // paying for an AI generation the send would only throw away.
  if (isInternationalNumber(contact.phone)) {
    logger.info({ contactId: contact.id, phone: contact.phone }, '[scheduler] international number — skipped');
    return { outcome: 'skipped' };
  }

  // Per-program cap: e.g., 30DR participants stop receiving check-ins after
  // day 30 even though the global schedule_total_days is 180. The SQL
  // function already filters by global total_days; this is the per-program
  // refinement on top.
  const programCap = totalDaysForProgram(contact, settingsCache);
  if (contact.days_since_start != null && contact.days_since_start >= programCap) {
    await db.setStatus(contact.id, 'completed');
    return { outcome: 'skipped' };
  }

  if (await db.hasScheduledMessageBeenSent(contact.id, contact.week_number)) {
    return { outcome: 'skipped' };
  }

  const history = await db.getRecentMessages(contact.id, 30);
  const aiHistory = db.trimHistoryForAi(history);
  let body = await ai.generateOutbound(contact, contact.week_number, aiHistory);

  // The outbound prompt shares the system prompt with the reply path, so the
  // model can emit an [ESCALATE] token here too. The token must never reach a
  // participant: strip it, and skip the send entirely if nothing safe remains.
  const esc = ai.splitEscalation(body);
  if (esc.escalated) {
    logger.warn(
      { contactId: contact.id, week: contact.week_number, reason: esc.reason },
      '[scheduler] outbound contained [ESCALATE] — stripped before send; review this contact'
    );
    body = esc.visibleText;
    if (!body) return { outcome: 'skipped' };
  }

  const sent = await sendSms({
    to: contact.phone,
    body,
    contactId: contact.id
  });

  const recorded = await db.recordMessage({
    contact_id: contact.id,
    direction: 'out',
    body,
    week_number: contact.week_number,
    twilio_sid: sent.sid
  });

  // recordMessage returns null if the unique index caught a race (very rare)
  if (recorded === null) return { outcome: 'skipped' };

  if (contact.week_number >= lastWeek) {
    await db.setStatus(contact.id, 'completed');
  }
  return { outcome: 'sent' };
}

async function runOnce() {
  const startedAt = Date.now();
  const s = await settings.getAll();
  const due = await db.getActiveContactsDueToday({
    firstDay: s.schedule_first_day,
    intervalDays: s.schedule_interval_days,
    totalDays: s.schedule_total_days
  });
  const lastWeek = Math.max(1, Math.floor((s.schedule_total_days - (s.schedule_first_day - 1)) / Math.max(s.schedule_interval_days, 1)) + 1);
  const results = { checked: due.length, sent: 0, skipped: 0, errors: [], elapsedMs: 0 };

  // Concurrency: how many contacts to process in parallel. 1 = serial.
  // Clamped to a sane range so a typo in settings can't take down the run.
  const requested = parseInt(s.scheduler_concurrency, 10);
  const concurrency = Math.max(1, Math.min(20, Number.isFinite(requested) ? requested : 5));
  const workers = Math.min(concurrency, due.length);

  logger.info({ checked: due.length, concurrency }, '[scheduler] starting run');

  // Worker pool: N async workers share a cursor into the `due` array. Each
  // worker pulls the next index, processes it, then loops. JS is single-
  // threaded so the cursor increment is atomic — no lock needed.
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= due.length) return;
      const contact = due[idx];
      try {
        const { outcome } = await processOne(contact, lastWeek, s);
        if (outcome === 'sent') results.sent++;
        else if (outcome === 'skipped') results.skipped++;
      } catch (err) {
        logger.error(
          { err: { msg: err.message, code: err.code }, contactId: contact.id },
          '[scheduler] failed for contact'
        );
        results.errors.push({ contact_id: contact.id, error: err.message, code: err.code });
      }
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));

  results.elapsedMs = Date.now() - startedAt;
  logger.info(results, '[scheduler] run complete');
  return results;
}

// Track the active node-cron task so /app/settings can restart it after a
// cron_expr change.
let activeTask = null;
let activeExpr = null;

function isValidTimezone(tz) {
  if (!tz) return false;
  try { Intl.DateTimeFormat(undefined, { timeZone: tz }); return true; }
  catch (_) { return false; }
}

async function startInProcessCron() {
  const expr = (await settings.get('cron_expr') || '').trim();
  if (!expr || expr === 'off') {
    logger.info('[scheduler] in-process cron disabled (cron_expr empty or "off")');
    return;
  }
  if (!cron.validate(expr)) {
    logger.error({ expr }, '[scheduler] invalid cron_expr — not scheduling');
    return;
  }
  const tz = (await settings.get('schedule_timezone') || '').trim();
  const options = {};
  if (isValidTimezone(tz)) options.timezone = tz;
  else if (tz) logger.warn({ tz }, '[scheduler] invalid schedule_timezone — falling back to server local time');
  activeTask = cron.schedule(expr, async () => {
    try {
      await runOnce();
    } catch (err) {
      logger.error({ err }, '[scheduler] fatal');
    }
  }, options);
  activeExpr = expr;
  logger.info({ expr, timezone: options.timezone || '(server local)' }, '[scheduler] in-process cron registered');
}

async function restartCron() {
  if (activeTask) {
    try { activeTask.stop(); } catch (_) {}
    activeTask = null;
    activeExpr = null;
    logger.info('[scheduler] previous cron stopped');
  }
  await startInProcessCron();
}

module.exports = { runOnce, startInProcessCron, restartCron };
