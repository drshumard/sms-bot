// ui/routes.js — Express router for all UI pages and HTMX endpoints.

const express = require('express');
const { getAuth, clerkClient } = require('@clerk/express');
const db = require('../db');
const ai = require('../ai');
const settings = require('../settings');
const scheduler = require('../scheduler');
const { sendSms, isInternationalNumber } = require('../lib/twilio-client');
const logger = require('../lib/logger');

const router = express.Router();

// Views render an International pill for contacts that can never be texted.
router.use((req, res, next) => { res.locals.isIntl = isInternationalNumber; next(); });

// Optional defense-in-depth allowlist. Even with Clerk sign-ups locked down in
// the dashboard, this guarantees only these emails reach the UI. Comma-separated.
const ALLOWED_EMAILS = (process.env.CLERK_ALLOWED_EMAILS || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// ============================================================
// Clerk auth — every /app route requires a signed-in user
// ============================================================
// Unauthenticated browsers are redirected to Clerk's hosted sign-in page
// (Account Portal) and bounced back here afterwards. HTMX requests can't follow
// a normal 3xx (it would swap the login page into a fragment), so we answer
// those with `HX-Redirect`, which triggers a full-page navigation instead.
router.use(async (req, res, next) => {
  if (!process.env.CLERK_SECRET_KEY) {
    return res.status(500).send('CLERK_SECRET_KEY not set — admin UI disabled.');
  }

  const { userId } = getAuth(req);

  if (!userId) {
    const signInUrl = process.env.CLERK_SIGN_IN_URL;
    if (!signInUrl) {
      return res.status(500).send('CLERK_SIGN_IN_URL not set — cannot route to sign-in.');
    }
    // Absolute URL of the page being requested, built from the request itself
    // (trust proxy is on, so protocol/host survive nginx). A relative path here
    // would make Clerk's Account Portal resolve it against its own domain.
    const returnTo = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
    const target = `${signInUrl}?redirect_url=${encodeURIComponent(returnTo)}`;
    if (req.headers['hx-request']) {
      res.set('HX-Redirect', target);
      return res.status(401).end();
    }
    return res.redirect(target);
  }

  try {
    const user = await clerkClient.users.getUser(userId);
    const email = user.primaryEmailAddress?.emailAddress?.toLowerCase() || '';

    if (ALLOWED_EMAILS.length && !ALLOWED_EMAILS.includes(email)) {
      logger.warn({ userId, email }, 'admin UI: user not in CLERK_ALLOWED_EMAILS');
      return res.status(403).send('Your account is not authorized for this app.');
    }

    // Expose identity to views (header shows it + a sign-out link).
    res.locals.user = {
      email,
      name: [user.firstName, user.lastName].filter(Boolean).join(' ') || email
    };
    return next();
  } catch (err) {
    logger.error({ err, userId }, 'admin UI: failed to load Clerk user');
    return res.status(500).send('Auth check failed.');
  }
});

// Sign out: revoke the Clerk session server-side, then send the browser to the
// hosted sign-in page. Linked from the header.
router.get('/sign-out', async (req, res) => {
  try {
    const { sessionId } = getAuth(req);
    if (sessionId) await clerkClient.sessions.revokeSession(sessionId);
  } catch (err) {
    logger.warn({ err }, 'sign-out: revokeSession failed (continuing)');
  }
  return res.redirect(process.env.CLERK_SIGN_IN_URL || '/app');
});

// ============================================================
// Helpers
// ============================================================
function relativeTime(dateStr) {
  const d = new Date(dateStr);
  const s = Math.floor((Date.now() - d.getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function shortDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function todayLabel() {
  return new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

// Reassemble the programs editor's parallel field arrays (one per column,
// aligned by row index) into objects. A single row arrives as a string, many
// rows as an array — normalize both to an array first. settings.coerce()
// drops codeless rows and dedupes, so we don't filter here.
function programsFromBody(body) {
  const col = name => [].concat(body[name] == null ? [] : body[name]);
  const codes = col('prog_code');
  const names = col('prog_name');
  const days = col('prog_total_days');
  const welcomes = col('prog_welcome');
  const contexts = col('prog_context');
  return codes.map((code, i) => ({
    code,
    name: names[i],
    total_days: days[i],
    welcome: welcomes[i],
    context: contexts[i]
  }));
}

// ============================================================
// Dashboard — /app
// ============================================================
router.get('/', async (req, res, next) => {
  try {
    const s = await settings.getAll();
    const schedule = {
      firstDay: s.schedule_first_day,
      intervalDays: s.schedule_interval_days,
      totalDays: s.schedule_total_days
    };
    const [stats, due, recent] = await Promise.all([
      db.getDashboardStats(schedule),
      db.getActiveContactsDueToday(schedule),
      db.getRecentInbound(24, 10)
    ]);
    res.render('dashboard', {
      stats,
      dueToday: due,
      recentInbound: recent.map(m => ({ ...m, relative: relativeTime(m.sent_at) })),
      todayLabel: todayLabel()
    });
  } catch (err) { next(err); }
});

// ============================================================
// Contacts list — /app/contacts
// ============================================================
router.get('/contacts', async (req, res, next) => {
  try {
    const { q = '', status = 'all' } = req.query;
    const contacts = await db.searchContacts({ q, status });
    res.render('contacts', {
      contacts: contacts.map(c => ({
        ...c,
        last_activity: c.last_message_at ? relativeTime(c.last_message_at) : null
      })),
      q,
      status
    });
  } catch (err) { next(err); }
});

// ============================================================
// Contact detail — /app/contacts/:id
// ============================================================
router.get('/contacts/:id', async (req, res, next) => {
  try {
    const contact = await db.getContactById(req.params.id);
    if (!contact) return next();
    const [messages, s] = await Promise.all([
      db.getRecentMessages(contact.id, 200),
      settings.getAll()
    ]);
    const day = Math.max(1, Math.floor((Date.now() - new Date(contact.start_date)) / 86400000) + 1);
    const lastWeek = Math.max(1, Math.floor((s.schedule_total_days - (s.schedule_first_day - 1)) / Math.max(s.schedule_interval_days, 1)) + 1);
    res.render('contact', {
      contact: { ...contact, day_in_program: day, created_at_short: shortDate(contact.created_at) },
      messages,
      messageCount: messages.length,
      programs: Array.isArray(s.programs) ? s.programs : [],
      schedule: {
        firstDay: s.schedule_first_day,
        intervalDays: s.schedule_interval_days,
        totalDays: s.schedule_total_days,
        lastWeek
      }
    });
  } catch (err) { next(err); }
});

// Conversation fragment (HTMX poll every 5s)
router.get('/contacts/:id/messages', async (req, res, next) => {
  try {
    const messages = await db.getRecentMessages(req.params.id, 200);
    res.render('fragments/conversation', { messages });
  } catch (err) { next(err); }
});

// ============================================================
// Send manual message (HTMX)
// ============================================================
router.post('/contacts/:id/messages', async (req, res, next) => {
  try {
    const { body } = req.body;
    if (!body || !body.trim()) {
      return res.status(400).send('Empty message');
    }
    const contact = await db.getContactById(req.params.id);
    if (!contact) return res.status(404).send('Contact not found');

    // Defensive strip: [ESCALATE] is a control token the AI uses internally
    // and must never reach the participant verbatim. If a body somehow still
    // contains it (legacy preview, copy-paste, etc.), strip it before send.
    let cleaned = body.trim();
    const escMatch = cleaned.match(/^\s*\[ESCALATE\][^\n]*\n*/i);
    if (escMatch) cleaned = cleaned.slice(escMatch[0].length).trim();

    if (!cleaned) {
      return res.status(400).send('Message is empty after removing the [ESCALATE] control token. Use the escalation flow instead of sending this manually.');
    }

    const sent = await sendSms({ to: contact.phone, body: cleaned, contactId: contact.id });

    await db.recordMessage({
      contact_id: contact.id,
      direction: 'out',
      body: cleaned,
      twilio_sid: sent.sid,
      manual: true
    });

    const messages = await db.getRecentMessages(contact.id, 200);
    res.render('fragments/conversation', { messages });
  } catch (err) {
    logger.error({ err }, '[ui] manual send failed');
    res.status(500).send(`Send failed: ${err.message}`);
  }
});

// ============================================================
// Preview what AI would say (HTMX) — generates draft without sending
// ============================================================
router.post('/contacts/:id/preview', async (req, res, next) => {
  try {
    const contact = await db.getContactById(req.params.id);
    if (!contact) return res.status(404).send('Contact not found');
    const history = await db.getRecentMessages(contact.id, 30);
    const aiHistory = db.trimHistoryForAi(history);
    const raw = await ai.generateReply(contact, aiHistory);

    // The AI uses [ESCALATE] as a control token — it must NEVER reach the
    // participant verbatim. Strip it for display and flag the preview so the
    // operator knows the AI wanted to escalate rather than reply.
    const escMatch = raw.match(/^\s*\[ESCALATE\]\s*(.*)$/is);
    const draft = escMatch ? (escMatch[1] || '').trim() : raw;
    const escalated = !!escMatch;
    const escalationReason = escalated ? (escMatch[1] || '').split('\n')[0].trim() : null;

    res.render('fragments/preview', { draft, escalated, escalationReason, contactId: contact.id });
  } catch (err) {
    logger.error({ err }, '[ui] preview failed');
    res.render('fragments/preview', { error: err.message, contactId: req.params.id });
  }
});

// ============================================================
// Simulate a scheduled check-in for an arbitrary week.
// Out-of-band: doesn't write a week_number, so the cron's idempotency
// check won't see it as "already sent" and the real week N still goes
// out on its scheduled day. Useful for inspection and testing.
// ============================================================
function parseWeek(raw, settings) {
  const week = parseInt(raw, 10);
  const max = Math.max(1, Math.floor((settings.schedule_total_days - (settings.schedule_first_day - 1)) / Math.max(settings.schedule_interval_days, 1)) + 1);
  if (!Number.isInteger(week) || week < 1 || week > max) {
    const err = new Error(`Week must be an integer between 1 and ${max}`);
    err.status = 400;
    throw err;
  }
  return week;
}

router.post('/contacts/:id/simulate-checkin/preview', async (req, res) => {
  try {
    const contact = await db.getContactById(req.params.id);
    if (!contact) return res.status(404).send('Contact not found');
    const s = await settings.getAll();
    const week = parseWeek(req.body.week, s);

    const history = await db.getRecentMessages(contact.id, 30);
    const aiHistory = db.trimHistoryForAi(history);
    const draft = await ai.generateOutbound(contact, week, aiHistory);

    res.render('fragments/preview', { draft, contactId: contact.id, simulatedWeek: week });
  } catch (err) {
    logger.error({ err, contactId: req.params.id }, '[ui] simulate preview failed');
    res.render('fragments/preview', { error: err.message, contactId: req.params.id });
  }
});

router.post('/contacts/:id/simulate-checkin/send', async (req, res) => {
  try {
    const contact = await db.getContactById(req.params.id);
    if (!contact) return res.status(404).send('Contact not found');
    const s = await settings.getAll();
    const week = parseWeek(req.body.week, s);

    const history = await db.getRecentMessages(contact.id, 30);
    const aiHistory = db.trimHistoryForAi(history);
    const body = await ai.generateOutbound(contact, week, aiHistory);

    const sent = await sendSms({ to: contact.phone, body, contactId: contact.id });
    await db.recordMessage({
      contact_id: contact.id,
      direction: 'out',
      body,
      twilio_sid: sent.sid,
      // week_number left null on purpose — keeps this out of the cron's
      // dedupe window so the real check-in still fires on its scheduled day.
      metadata: { manual: true, simulated: true, simulated_week: week }
    });

    const messages = await db.getRecentMessages(contact.id, 200);
    res.render('fragments/conversation', { messages });
  } catch (err) {
    logger.error({ err, contactId: req.params.id }, '[ui] simulate send failed');
    res.status(err.status || 500).send(`Simulate send failed: ${err.message}`);
  }
});

// ============================================================
// Update status (HTMX)
// ============================================================
router.post('/contacts/:id/status', async (req, res, next) => {
  try {
    const { status } = req.body;
    if (!['active', 'paused', 'opted_out', 'completed'].includes(status)) {
      return res.status(400).send('Invalid status');
    }
    await db.setStatus(req.params.id, status);
    res.status(204).end();
  } catch (err) { next(err); }
});

// ============================================================
// Mark resolved — operator handled the escalation out-of-band.
// Inserts a boundary row (so AI history is cleared from this point)
// and flips the contact back to active. Surfaces in the conversation
// view as a divider, and optionally posts a note into the Slack thread.
// ============================================================
router.post('/contacts/:id/resolve', async (req, res, next) => {
  try {
    const contact = await db.getContactById(req.params.id);
    if (!contact) return res.status(404).send('Contact not found');

    await db.insertBoundary(contact.id, { kind: 'resolved', actor: 'operator' });
    await db.setStatus(contact.id, 'active');

    // Best-effort: post a closing note in the current Slack thread (if any),
    // then mark every thread for this contact as closed so future inbounds
    // don't mirror back into it. The next escalation will create a fresh
    // thread of its own. Errors here are non-fatal — DB state is the truth.
    try {
      const s = await settings.getAll();
      const thread = await db.getLatestSlackThreadForContact(contact.id);
      if (thread && s.slack_bot_token) {
        const slack = require('../lib/slack');
        await slack.postMessage({
          token: s.slack_bot_token,
          channel: thread.channel,
          thread_ts: thread.thread_ts,
          text: '✓ resolved out-of-band — AI is resuming normal coaching. This thread is closed; further messages from the participant will start a new escalation thread if needed.'
        });
      }
    } catch (err) {
      logger.warn({ err: { msg: err.message }, contactId: contact.id }, '[resolve] slack thread note failed');
    }

    await db.closeSlackThreadsForContact(contact.id);

    res.status(204).end();
  } catch (err) {
    logger.error({ err, contactId: req.params.id }, '[resolve] failed');
    res.status(500).send(err.message);
  }
});

// ============================================================
// Edit name / start_date (HTMX)
// ============================================================
router.post('/contacts/:id/edit', async (req, res, next) => {
  try {
    const { first_name, last_name, email, program, start_date } = req.body;
    await db.updateContactFields(req.params.id, {
      first_name: first_name || null,
      last_name: last_name || null,
      email: email ? email.trim() : null,
      program: program ? String(program).trim().toUpperCase() : null,
      start_date: start_date || undefined
    });
    res.status(204).end();
  } catch (err) { next(err); }
});

// ============================================================
// Settings — /app/settings
// View + edit every runtime-tunable knob (prompts, schedule, keywords, etc.)
// ============================================================
router.get('/settings', async (req, res, next) => {
  try {
    const values = await settings.getAll();

    // Resolve any dynamic option sources (e.g. fetch live Anthropic model list).
    // Done once per page load, then merged into a copy of each spec so the
    // schema itself stays declarative.
    const dynamicOptions = {
      anthropic_models: await ai.listModels()
    };

    const groups = {};
    for (const spec of settings.SCHEMA) {
      const merged = spec.optionsSource
        ? { ...spec, options: dynamicOptions[spec.optionsSource] || [] }
        : spec;
      (groups[spec.group] ||= []).push(merged);
    }

    // Make sure the currently-saved value is selectable even if the live API
    // doesn't list it (e.g. you saved a custom model, or Anthropic deprecated
    // it). We append it as an extra option so the dropdown shows it.
    const modelOpts = groups['AI']?.find(s => s.key === 'claude_model')?.options;
    if (modelOpts && values.claude_model && !modelOpts.some(o => o.value === values.claude_model)) {
      modelOpts.unshift({ value: values.claude_model, label: `${values.claude_model} (saved)` });
    }

    res.render('settings', {
      groups,
      values,
      saved: req.query.saved === '1',
      error: req.query.error || null
    });
  } catch (err) { next(err); }
});

router.post('/settings', async (req, res, next) => {
  try {
    let cronChanged = false;
    for (const spec of settings.SCHEMA) {
      let coerced;
      if (spec.type === 'programs') {
        // The editor submits one parallel array per field, aligned by row.
        coerced = settings.coerce(spec.key, programsFromBody(req.body));
      } else {
        const raw = spec.type === 'bool'
          ? (req.body[spec.key] === 'on' || req.body[spec.key] === 'true')
          : req.body[spec.key];
        // Skip keys not in the form (shouldn't happen, but be safe)
        if (spec.type !== 'bool' && raw === undefined) continue;
        coerced = settings.coerce(spec.key, raw);
      }
      const current = await settings.get(spec.key);
      if (JSON.stringify(current) !== JSON.stringify(coerced)) {
        await settings.set(spec.key, coerced);
        if (spec.key === 'cron_expr' || spec.key === 'schedule_timezone') cronChanged = true;
      }
    }
    if (cronChanged) {
      try { await scheduler.restartCron(); }
      catch (err) { logger.error({ err }, '[settings] cron restart failed'); }
    }
    res.redirect('/app/settings?saved=1');
  } catch (err) {
    logger.error({ err }, '[settings] save failed');
    res.redirect('/app/settings?error=' + encodeURIComponent(err.message));
  }
});

// Reset one setting back to its built-in default
router.post('/settings/:key/reset', async (req, res, next) => {
  try {
    const spec = settings.BY_KEY[req.params.key];
    if (!spec) return res.status(404).send('Unknown setting');
    await settings.set(req.params.key, spec.default);
    if (req.params.key === 'cron_expr' || req.params.key === 'schedule_timezone') {
      try { await scheduler.restartCron(); } catch (_) {}
    }
    res.redirect('/app/settings?saved=1');
  } catch (err) { next(err); }
});

// ============================================================
// Error handler — renders error.ejs
// ============================================================
router.use((req, res) => {
  res.status(404).render('error', { status: 404, title: 'Not found', message: "That page doesn't exist." });
});

router.use((err, req, res, next) => {
  logger.error({ err }, '[ui] error');
  res.status(500).render('error', {
    status: 500,
    title: 'Something broke',
    message: err.message || 'Unknown error'
  });
});

module.exports = router;
