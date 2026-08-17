// server.js — production Express server with admin UI.

require('dotenv').config();

if (process.env.SENTRY_DSN) {
  require('@sentry/node').init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    tracesSampleRate: 0.1
  });
}

const express = require('express');
const path = require('path');
const pinoHttp = require('pino-http');
const logger = require('./lib/logger');
const db = require('./db');
const ai = require('./ai');
const settings = require('./settings');
const slack = require('./lib/slack');
const { sendSms, verifySignature: verifyTwilio, isInternationalNumber } = require('./lib/twilio-client');
const { runOnce, startInProcessCron } = require('./scheduler');
const { clerkMiddleware } = require('@clerk/express');

const app = express();

app.set('trust proxy', true);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'ui', 'views'));

// Capture the raw body for both parsers so Slack signature verification can
// HMAC the exact bytes Slack sent. Slack interactivity comes as form-urlencoded
// (`payload=<json>`), Slack events come as JSON.
app.use(express.urlencoded({
  extended: false,
  verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); }
}));
app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); }
}));

app.use(pinoHttp({
  logger,
  customLogLevel: (req, res, err) => {
    if (err || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  autoLogging: { ignore: req => req.url === '/healthz' || req.url === '/' },
  // Trim the request log to the essentials. The default serializer dumps every
  // header, which floods the terminal with cookies and session JWTs.
  serializers: {
    req: req => ({
      id: req.id,
      method: req.method,
      url: req.url,
      remoteAddress: req.socket?.remoteAddress
    }),
    res: res => ({ statusCode: res.statusCode })
  }
}));

function asUpperSet(list) {
  return new Set((list || []).map(w => String(w).toUpperCase()));
}

function fullName(contact) {
  const parts = [contact.first_name, contact.last_name].filter(Boolean).map(s => String(s).trim()).filter(Boolean);
  return parts.join(' ') || null;
}

// Topic-based Slack mention routing. Each route is the string "keyword|UID";
// when the keyword appears (case-insensitively) anywhere in the inbound text,
// the AI's escalation reason, or the AI's stripped reply, that user gets
// @mentioned at the top of the escalation post. Empty/blank routes are
// ignored. Matches are deduped so the same user isn't pinged twice.
function matchedMentions(routes, inboundBody, reason, aiReply) {
  if (!Array.isArray(routes) || routes.length === 0) return [];
  const haystack = `${inboundBody || ''} ${reason || ''} ${aiReply || ''}`.toLowerCase();
  const mentions = new Set();
  for (const raw of routes) {
    const [keyword, uid] = String(raw || '').split('|').map(s => s.trim());
    if (!keyword || !uid) continue;
    if (haystack.includes(keyword.toLowerCase())) mentions.add(uid);
  }
  return Array.from(mentions);
}

// Run the {{var}} substitution that the AI prompts use, but for the
// escalation fallback. Operators expect to write "Got it, {{first_name}} ..."
// and have it work the same way the system prompt does.
function renderFallback(template, contact) {
  if (!template) return template;
  return settings.render(template, {
    first_name: contact.first_name || '',
    last_name:  contact.last_name  || '',
    full_name:  fullName(contact) || (contact.first_name || '')
  });
}

// Block Kit layout for escalation messages — mirrors the plain text in `text`
// (which Slack uses for notifications/fallback) and adds an action row of
// buttons that route through /webhooks/slack/interactivity.
// action_id format: "contact:<verb>" — verb is parsed in the handler.
// `value` carries the contact id (Slack limits this to 2000 chars; ours is short).
function buildEscalationBlocks({ contact, text }) {
  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text } },
    {
      type: 'actions',
      block_id: `contact_actions:${contact.id}`,
      elements: [
        { type: 'button', action_id: 'contact:resolve',  text: { type: 'plain_text', text: '✓ Resolved' }, style: 'primary', value: contact.id, confirm: {
            title: { type: 'plain_text', text: 'Mark resolved?' },
            text:  { type: 'plain_text', text: 'AI resumes coaching from this point with a fresh slate (prior messages hidden from the AI). Use this once you have handled the situation.' },
            confirm: { type: 'plain_text', text: 'Resolve' },
            deny:    { type: 'plain_text', text: 'Cancel' }
          } },
        { type: 'button', action_id: 'contact:pause',    text: { type: 'plain_text', text: 'Pause' }, value: contact.id },
        { type: 'button', action_id: 'contact:opt_out',  text: { type: 'plain_text', text: 'Opt out' }, style: 'danger', value: contact.id, confirm: {
            title: { type: 'plain_text', text: 'Opt this person out?' },
            text:  { type: 'plain_text', text: 'They will be marked opted_out. They can text START to re-enroll.' },
            confirm: { type: 'plain_text', text: 'Opt out' },
            deny:    { type: 'plain_text', text: 'Cancel' }
          } }
      ]
    }
  ];
  return blocks;
}

// Notify Slack about a participant event. Prefers the bot API (so we can
// thread replies); falls back to the webhook for one-way notifications.
// When we use the bot API we persist the resulting thread_ts so operator
// replies in that Slack thread can be routed back to the participant via SMS.
async function notifySlack({ contact, kind, inboundBody, aiReply, reason }) {
  const s = await settings.getAll();

  // Topic → user routing. Scan inbound/reason/aiReply for any escalation_routes
  // keywords; collect the matched Slack user IDs and @mention them at the top
  // so the right person gets a push notification, not just the channel.
  const mentionUids = matchedMentions(s.escalation_routes, inboundBody, reason, aiReply);
  const mentionLine = mentionUids.length
    ? mentionUids.map(uid => `<@${uid}>`).join(' ')
    : null;

  const lines = [];
  if (mentionLine) lines.push(mentionLine);
  lines.push(`*${kind}* — ${fullName(contact) || '(no name)'} (${contact.phone})`);
  if (contact.program) lines.push(`Program: \`${contact.program}\``);
  if (contact.email)   lines.push(`📧 ${contact.email}`);
  if (inboundBody)     lines.push(`> ${inboundBody.replace(/\n/g, ' ')}`);
  if (reason)          lines.push(`_Reason:_ ${reason}`);
  if (aiReply)         lines.push(`_AI wanted to say:_ ${aiReply}`);
  lines.push('_Reply in this thread to text them back._');
  const text = lines.join('\n');

  const blocks = buildEscalationBlocks({ contact, text });

  // Bot API path — supports threaded two-way conversation
  if (s.slack_bot_token && s.slack_channel_id) {
    try {
      const result = await slack.postMessage({
        token: s.slack_bot_token,
        channel: s.slack_channel_id,
        text,
        blocks
      });
      if (result.ts) {
        await db.saveSlackThread({
          thread_ts: result.ts,
          contact_id: contact.id,
          channel: result.channel || s.slack_channel_id
        });
      }
      return;
    } catch (err) {
      logger.warn({ err: { msg: err.message }, contactId: contact.id, kind }, '[slack] bot post failed, will try webhook fallback');
    }
  }

  // Webhook fallback — one-way notifications only
  if (s.slack_webhook_url) {
    const ok = await slack.notifyViaWebhook({ webhookUrl: s.slack_webhook_url, text });
    if (!ok) logger.error({ contactId: contact.id, kind }, '[slack] webhook fallback also failed — no notification delivered');
    return;
  }

  logger.error({
    contactId: contact.id,
    kind,
    hasBotToken: !!s.slack_bot_token,
    hasChannelId: !!s.slack_channel_id,
    hasWebhook: !!s.slack_webhook_url
  }, '[slack] escalation NOT delivered — no Slack target configured. Set bot token + channel ID, or webhook URL, in /app/settings.');
}

// Post an inbound SMS into the participant's existing Slack thread so the
// operator sees the full conversation without leaving Slack.
async function mirrorInboundToSlack(contact, body) {
  const s = await settings.getAll();
  if (!s.slack_bot_token || !s.slack_channel_id) return;

  const thread = await db.getLatestSlackThreadForContact(contact.id);
  if (!thread) return; // never escalated — no thread to mirror into

  try {
    await slack.postMessage({
      token: s.slack_bot_token,
      channel: thread.channel || s.slack_channel_id,
      thread_ts: thread.thread_ts,
      text: `📩 *${fullName(contact) || contact.phone}:* ${body}`
    });
  } catch (err) {
    logger.warn({ err: { msg: err.message }, contactId: contact.id }, '[slack] mirror inbound failed');
  }
}

// Does an inbound message contain any escalation keyword?
function matchesEscalationKeyword(body, keywords) {
  if (!body || !Array.isArray(keywords)) return null;
  const lower = body.toLowerCase();
  for (const kw of keywords) {
    const k = String(kw || '').trim().toLowerCase();
    if (k && lower.includes(k)) return kw;
  }
  return null;
}

function normalizePhone(p) {
  if (!p) return p;
  const digits = String(p).replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  if (String(p).startsWith('+')) return '+' + digits;
  return '+' + digits;
}

function twiml(body) {
  return body
    ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(body)}</Message></Response>`
    : `<?xml version="1.0" encoding="UTF-8"?><Response/>`;
}

function escapeXml(s) {
  return String(s).replace(/[<>&'"]/g, c => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;'
  }[c]));
}

function requireAdminKey(req, res, next) {
  if (req.header('x-admin-key') !== process.env.ADMIN_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

function requireGhlSecret(req, res, next) {
  if (!process.env.GHL_WEBHOOK_SECRET) return next();
  if (req.header('x-ghl-secret') !== process.env.GHL_WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// ============================================================
// Health & redirects
// ============================================================
app.get('/', (req, res) => res.redirect('/app'));

app.get('/healthz', async (req, res) => {
  const checks = { service: 'ok' };
  let status = 200;
  try { await db.ping(); checks.db = 'ok'; }
  catch (err) { checks.db = 'fail'; checks.dbError = err.message; status = 503; }
  res.status(status).json(checks);
});

// ============================================================
// Admin UI
// ============================================================
// clerkMiddleware attaches auth context (req.auth) from the session cookie /
// Authorization header. Scoped to /app only — webhooks and /jobs keep their own
// header-secret guards and must not depend on Clerk being reachable.
app.use('/app', clerkMiddleware(), require('./ui/routes'));

// ============================================================
// GHL enrollment webhook
// ============================================================
app.post('/webhooks/ghl/enroll', requireGhlSecret, async (req, res) => {
  try {
    const { id, phone, first_name, last_name, email, program, firstName, lastName } = req.body;
    let { start_date } = req.body;
    if (!id || !phone) return res.status(400).json({ error: 'id and phone are required' });

    start_date = start_date ? String(start_date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const programNorm = program ? String(program).trim().toUpperCase() : null;

    // Detect first-time enrollment vs update so we only send the welcome once.
    const existing = await db.getContactById(String(id));
    const isNew = !existing;

    const contact = await db.upsertContact({
      id: String(id),
      phone: normalizePhone(phone),
      first_name: first_name || firstName || null,
      last_name: last_name || lastName || null,
      email: email ? String(email).trim() : null,
      program: programNorm,
      start_date
    });

    let welcomeSent = false;
    if (isNew) {
      try {
        const s = await settings.getAll();
        const program = settings.findProgram(s, contact.program);
        if (program) {
          welcomeSent = await sendWelcomeIfConfigured(contact);
        } else {
          // New enrollee whose code matches no configured program (or no code
          // at all): no welcome goes out and they fall back to global defaults.
          // Flag it in Slack so the team can add the program or fix the code.
          notifyUnknownProgram(contact, programNorm, s).catch(err =>
            req.log.warn({ err: { msg: err.message }, contactId: contact.id }, '[enroll] unknown-program notify failed'));
        }
      } catch (err) {
        req.log.warn({ err: { msg: err.message }, contactId: contact.id }, '[enroll] post-enroll handling failed');
      }
    }

    req.log.info({ id, phone, program: programNorm, isNew, welcomeSent, start_date }, '[enroll] success');
    res.json({ ok: true, id, start_date, program: programNorm, welcomeSent });
  } catch (err) {
    req.log.error({ err }, '[enroll] failed');
    res.status(500).json({ error: err.message });
  }
});

// Send the program-specific welcome message if one is configured. Returns
// true if a message was actually sent, false if the welcome template is
// empty / no program / dry-run skip.
async function sendWelcomeIfConfigured(contact) {
  if (!contact.program) return false;
  const s = await settings.getAll();
  const program = settings.findProgram(s, contact.program);
  const template = program && program.welcome;
  if (!template || !String(template).trim()) {
    logger.info({ contactId: contact.id, program: contact.program, matched: !!program }, '[welcome] no template configured, skipping');
    return false;
  }
  const body = settings.render(template, {
    first_name: contact.first_name || '',
    last_name:  contact.last_name  || '',
    full_name:  fullName(contact) || (contact.first_name || '')
  });
  const sent = await sendSms({ to: contact.phone, body, contactId: contact.id });
  await db.recordMessage({
    contact_id: contact.id,
    direction: 'out',
    body,
    twilio_sid: sent.sid,
    metadata: { welcome: true, program: contact.program }
  });
  logger.info({ contactId: contact.id, program: contact.program }, '[welcome] sent');
  return true;
}

// Slack a heads-up when a new enrollee's program code matches nothing in
// Settings → Programs (or no code was sent at all). They're enrolled fine, but
// get no welcome and use the global schedule/context. No-op (just logs) if
// Slack isn't configured, so this stays quiet until escalation is set up.
async function notifyUnknownProgram(contact, programNorm, s) {
  const slackConfigured = (s.slack_bot_token && s.slack_channel_id) || s.slack_webhook_url;
  if (!slackConfigured) {
    logger.info({ contactId: contact.id, program: programNorm }, '[enroll] no matching program; Slack not configured, skipping alert');
    return;
  }
  const reason = programNorm
    ? `Program code \`${programNorm}\` doesn't match any program in Settings → Programs. They were enrolled but got no welcome and will use the global schedule & AI context.`
    : `No program code was sent with this enrollment. They were enrolled but got no welcome and will use the global schedule & AI context.`;
  await notifySlack({ contact, kind: 'No matching program', reason });
}

// ============================================================
// Cancellations webhook — pause contacts by email
// External system POSTs the email(s) of people who cancelled, we look them
// up by email and flip status to `paused`. Idempotent. Auth via x-admin-key.
//
// Body: { "email": "x@y.com" }   OR   { "emails": ["a@b.com", "c@d.com"] }
//
// Response: {
//   counts: { paused: N, already_paused: N, not_found: N, error: N },
//   results: [{ email, status, contact_id?, error? }]
// }
// ============================================================
app.post('/webhooks/cancellations', requireAdminKey, async (req, res) => {
  try {
    const raw = Array.isArray(req.body.emails)
      ? req.body.emails
      : (req.body.email ? [req.body.email] : []);
    const emails = raw.map(e => String(e || '').trim()).filter(Boolean);
    if (emails.length === 0) {
      return res.status(400).json({ error: 'Provide "email" (string) or "emails" (array of strings)' });
    }

    const results = [];
    for (const email of emails) {
      try {
        const contact = await db.getContactByEmail(email);
        if (!contact) {
          results.push({ email, status: 'not_found' });
          continue;
        }
        if (contact.status === 'paused') {
          results.push({ email, status: 'already_paused', contact_id: contact.id });
          continue;
        }
        await db.setStatus(contact.id, 'paused');
        results.push({ email, status: 'paused', contact_id: contact.id, prior_status: contact.status });
      } catch (err) {
        req.log.warn({ err: { msg: err.message }, email }, '[cancellations] per-email failure');
        results.push({ email, status: 'error', error: err.message });
      }
    }

    const counts = results.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {});
    req.log.info({ counts, total: results.length }, '[cancellations] processed batch');

    res.json({ counts, results });
  } catch (err) {
    req.log.error({ err }, '[cancellations] failed');
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// Twilio inbound SMS webhook
// ============================================================
app.post('/webhooks/twilio/sms', async (req, res) => {
  if (!verifyTwilio(req)) {
    req.log.warn('[sms in] invalid Twilio signature, rejecting');
    return res.status(403).type('text/xml').send(twiml());
  }

  const from = normalizePhone(req.body.From);
  const body = (req.body.Body || '').trim();
  const upper = body.toUpperCase();

  if (!from || !body) return res.type('text/xml').send(twiml());

  try {
    const contact = await db.getContactByPhone(from);
    if (!contact) {
      req.log.info({ from }, '[sms in] unknown number');
      return res.type('text/xml').send(twiml());
    }

    await db.recordMessage({ contact_id: contact.id, direction: 'in', body });

    // Best-effort: mirror inbound into the existing Slack thread (if any) so
    // operators see the participant's reply without leaving Slack.
    mirrorInboundToSlack(contact, body).catch(err =>
      logger.warn({ err: { msg: err.message }, contactId: contact.id }, '[slack] inbound mirror failed')
    );

    const s = await settings.getAll();
    const stopWords   = asUpperSet(s.stop_words);
    const startWords  = asUpperSet(s.start_words);
    const pauseWords  = asUpperSet(s.pause_words);
    const resumeWords = asUpperSet(s.resume_words);
    const helpWords   = asUpperSet(s.help_words);

    if (stopWords.has(upper)) {
      await db.setStatus(contact.id, 'opted_out');
      if (s.notify_slack_on_opt_out) {
        notifySlack({ contact, kind: 'Opt-out (STOP)', inboundBody: body })
          .catch(err => logger.warn({ err: { msg: err.message } }, '[slack] opt-out notify failed'));
      }
      return res.type('text/xml').send(twiml(s.reply_stop));
    }
    if (startWords.has(upper) && contact.status === 'opted_out') {
      await db.setStatus(contact.id, 'active');
      return res.type('text/xml').send(twiml(s.reply_start));
    }
    if (pauseWords.has(upper) && contact.status === 'active') {
      await db.setStatus(contact.id, 'paused');
      return res.type('text/xml').send(twiml(s.reply_pause));
    }
    if (resumeWords.has(upper) && contact.status === 'paused') {
      await db.setStatus(contact.id, 'active');
      return res.type('text/xml').send(twiml(s.reply_resume));
    }
    if (helpWords.has(upper)) {
      return res.type('text/xml').send(twiml(s.reply_help));
    }

    if (contact.status !== 'active') return res.type('text/xml').send(twiml());

    // Keyword-based escalation — fires before we spend money on Claude.
    const matchedKw = matchesEscalationKeyword(body, s.escalation_keywords);
    if (matchedKw) {
      const fallback = renderFallback(s.escalation_fallback_reply, contact);
      const fallbackLen = (fallback || '').trim().length;
      if (fallbackLen === 0) {
        req.log.error({
          contactId: contact.id,
          matchedKw
        }, '[escalation] keyword matched but escalation_fallback_reply setting is EMPTY — participant will receive NO SMS reply. Set this in /app/settings.');
      } else {
        req.log.info({
          contactId: contact.id,
          matchedKw,
          fallbackLen
        }, '[escalation] keyword matched, returning fallback via TwiML');
      }
      res.type('text/xml').send(twiml(fallback));
      setImmediate(() => handleEscalation({
        contact,
        inboundBody: body,
        reason: `matched keyword: "${matchedKw}"`,
        autoPause: s.auto_pause_on_escalation,
        fallbackReply: fallback,
        alreadyReplied: true
      }).catch(err => logger.error({ err: { msg: err.message }, contactId: contact.id }, '[escalation] keyword path failed')));
      return;
    }

    res.type('text/xml').send(twiml());

    scheduleAiReply(contact, from);
  } catch (err) {
    req.log.error({ err }, '[sms in] error');
    if (!res.headersSent) res.type('text/xml').send(twiml());
  }
});

// ============================================================
// Per-contact AI generation lock.
// When inbounds arrive faster than AI latency (~3-5s), a naive setImmediate
// fires two parallel ai.generateReply calls. Neither sees the other's output,
// so the participant gets two replies that don't acknowledge each other and
// both might independently self-escalate. Real users double-text constantly
// — this triggered easily in practice.
//
// Fix: a Map<contactId, {pending}>. While a worker is generating for a
// contact, additional inbounds just flip `pending=true` and return. When the
// worker finishes, it loops: re-fetches fresh contact + history (which now
// includes everything new) and generates ONE combined reply. Drains until
// pending is false, then releases the lock.
// ============================================================
const aiLocks = new Map();

function scheduleAiReply(initialContact, fromNumber) {
  const id = initialContact.id;
  const existing = aiLocks.get(id);
  if (existing) {
    existing.pending = true;
    logger.info({ contactId: id }, '[ai-lock] inbound queued — worker already running');
    return;
  }
  const entry = { pending: false };
  aiLocks.set(id, entry);

  (async () => {
    let contact = initialContact;
    try {
      do {
        entry.pending = false;
        if (contact.status !== 'active') {
          logger.info({ contactId: id, status: contact.status }, '[ai-lock] contact not active, dropping queued AI reply');
          break;
        }
        try {
          await processInboundReply(contact, fromNumber);
        } catch (err) {
          logger.error({ err: { msg: err.message }, contactId: id }, '[ai-lock] processInboundReply failed; dropping any queued inbounds');
          break;
        }
        // If more inbounds arrived during the generation, re-fetch the
        // contact (status may have changed via STOP/PAUSE keyword path or
        // an escalation auto-pause) before another round.
        if (entry.pending) {
          const refreshed = await db.getContactById(id);
          if (refreshed) contact = refreshed;
          logger.info({ contactId: id, status: contact.status }, '[ai-lock] draining queued inbound');
        }
      } while (entry.pending);
    } finally {
      aiLocks.delete(id);
    }
  })();
}

async function processInboundReply(contact, fromNumber) {
  // International numbers can text in, but we can never text back (Twilio
  // 21408) — don't generate a reply that could never be sent.
  if (isInternationalNumber(contact.phone)) {
    logger.info({ contactId: contact.id, phone: contact.phone }, '[ai] international number — not replying');
    return;
  }

  const history = await db.getRecentMessages(contact.id, 30);
  const aiHistory = db.trimHistoryForAi(history);
  const reply = await ai.generateReply(contact, aiHistory);

  // AI self-escalation: an [ESCALATE] token anywhere in the reply is a signal
  // that the model didn't want to handle this on its own (it's told to put it
  // first, but sometimes appends it). Never send the raw reply — send the
  // operator-defined fallback instead, and ping Slack with what Claude would
  // have said.
  const esc = ai.splitEscalation(reply);
  if (esc.escalated) {
    const s = await settings.getAll();
    await handleEscalation({
      contact,
      inboundBody: history.filter(m => m.direction === 'in').slice(-1)[0]?.body || '',
      aiReply: esc.visibleText,
      reason: `AI self-escalation: ${esc.reason}`,
      autoPause: s.auto_pause_on_escalation,
      fallbackReply: renderFallback(s.escalation_fallback_reply, contact),
      alreadyReplied: false,
      toNumber: fromNumber
    });
    return;
  }

  // Re-check status just before sending. A STOP / PAUSE keyword arriving
  // during AI generation could have flipped the contact out of `active`
  // (those paths bypass the AI lock by design — they respond inline via
  // TwiML). Without this guard, a stale AI reply would land after STOP.
  const fresh = await db.getContactById(contact.id);
  if (!fresh || fresh.status !== 'active') {
    logger.info({ contactId: contact.id, status: fresh?.status }, '[ai] dropping reply — contact no longer active');
    return;
  }

  const sent = await sendSms({ to: fromNumber, body: reply, contactId: contact.id });
  await db.recordMessage({
    contact_id: contact.id,
    direction: 'out',
    body: reply,
    twilio_sid: sent.sid
  });
}

// Shared escalation path. `alreadyReplied=true` means the TwiML response
// already carried the fallback reply (keyword path); otherwise we need to
// send it ourselves via Twilio (AI self-escalation path). Either way we
// record the fallback as an outbound message so the conversation view in
// the UI reflects what the participant actually received.
async function handleEscalation({ contact, inboundBody, aiReply, reason, autoPause, fallbackReply, alreadyReplied, toNumber }) {
  if (fallbackReply) {
    try {
      let twilio_sid = null;
      if (!alreadyReplied) {
        const sent = await sendSms({ to: toNumber || contact.phone, body: fallbackReply, contactId: contact.id });
        twilio_sid = sent.sid;
      }
      // alreadyReplied=true means TwiML carried it — Twilio assigns the SID
      // on its side and we never see it. Record the outbound row anyway so
      // the conversation log is complete.
      await db.recordMessage({
        contact_id: contact.id,
        direction: 'out',
        body: fallbackReply,
        twilio_sid,
        metadata: { manual: true, source: alreadyReplied ? 'twiml_fallback' : 'escalation_fallback' }
      });
    } catch (err) {
      logger.error({ err: { msg: err.message }, contactId: contact.id }, '[escalation] fallback send/record failed');
    }
  }

  if (autoPause) {
    try { await db.setStatus(contact.id, 'paused'); }
    catch (err) { logger.error({ err: { msg: err.message }, contactId: contact.id }, '[escalation] pause failed'); }
  }

  await notifySlack({
    contact,
    kind: 'Escalation',
    inboundBody,
    aiReply,
    reason: `${reason}${autoPause ? ' · participant paused' : ''}`
  });
}

// ============================================================
// Slack events webhook — operator replies in a thread become SMS
// ============================================================
// GET — diagnostic helper. Visiting the URL in a browser confirms reachability.
app.get('/webhooks/slack/events', (req, res) => {
  res.type('text/plain').send('Slack events endpoint is up. POST here from Slack.');
});

app.post('/webhooks/slack/events', async (req, res) => {
  const payload = req.body || {};
  req.log.info({ payloadType: payload.type, eventType: payload.event?.type }, '[slack events] received POST');

  // URL verification handshake — Slack sends this once when you set the URL.
  // Always respond with the challenge value verbatim; there is nothing to
  // protect here (the payload contains only a value Slack itself generated).
  if (payload.type === 'url_verification') {
    req.log.info({ challengeLen: (payload.challenge || '').length }, '[slack events] url_verification handshake');
    return res.type('text/plain').send(payload.challenge || '');
  }

  // Real events — must verify signature
  const s = await settings.getAll();
  const sig = req.header('x-slack-signature');
  const ts = req.header('x-slack-request-timestamp');

  if (!slack.verifySignature({
    signingSecret: s.slack_signing_secret,
    signature: sig,
    timestamp: ts,
    rawBody: req.rawBody
  })) {
    req.log.warn({ hasSecret: !!s.slack_signing_secret, hasSig: !!sig, hasTs: !!ts }, '[slack events] invalid signature, rejecting');
    return res.status(403).send('invalid signature');
  }

  // Acknowledge fast (Slack requires < 3s) and process asynchronously
  res.status(200).end();

  if (payload.type !== 'event_callback' || !payload.event) {
    req.log.info({ payloadType: payload.type }, '[slack events] not an event_callback, skipping');
    return;
  }
  const event = payload.event;

  // Diagnostic: log the shape so we can see what Slack is actually sending.
  req.log.info({
    type: event.type,
    subtype: event.subtype,
    hasThreadTs: !!event.thread_ts,
    isParent: event.thread_ts === event.ts,
    bot_id: event.bot_id,
    user: event.user,
    channel: event.channel,
    textLen: (event.text || '').length
  }, '[slack events] event details');

  // We only care about thread replies from real humans
  if (event.type !== 'message') return logger.info({ type: event.type }, '[slack events] skip: not message');
  if (!event.thread_ts) return logger.info('[slack events] skip: top-level message, not a thread reply');
  if (event.thread_ts === event.ts) return logger.info('[slack events] skip: this is the parent message');
  if (event.bot_id || event.subtype) return logger.info({ bot_id: event.bot_id, subtype: event.subtype }, '[slack events] skip: bot or subtype event');
  if (!event.text || !event.text.trim()) return logger.info('[slack events] skip: empty text');

  setImmediate(() => handleSlackThreadReply(event).catch(err =>
    logger.error({ err: { msg: err.message } }, '[slack events] handler failed')
  ));
});

// ============================================================
// Slack interactivity webhook — button clicks on escalation messages
// Slack POSTs application/x-www-form-urlencoded with a single `payload` field
// containing JSON. Configure the URL in your Slack app under
// "Interactivity & Shortcuts" → Request URL.
// ============================================================
app.post('/webhooks/slack/interactivity', async (req, res) => {
  const s = await settings.getAll();
  const sig = req.header('x-slack-signature');
  const ts = req.header('x-slack-request-timestamp');

  if (!slack.verifySignature({
    signingSecret: s.slack_signing_secret,
    signature: sig,
    timestamp: ts,
    rawBody: req.rawBody
  })) {
    req.log.warn({ hasSecret: !!s.slack_signing_secret, hasSig: !!sig, hasTs: !!ts }, '[slack interactivity] invalid signature, rejecting');
    return res.status(403).send('invalid signature');
  }

  let payload;
  try {
    payload = JSON.parse(req.body.payload || '{}');
  } catch (err) {
    req.log.warn({ err: { msg: err.message } }, '[slack interactivity] payload parse failed');
    return res.status(400).send('bad payload');
  }

  // Acknowledge fast (Slack requires < 3s) and process asynchronously
  res.status(200).end();

  setImmediate(() => handleSlackInteractivity(payload).catch(err =>
    logger.error({ err: { msg: err.message } }, '[slack interactivity] handler failed')
  ));
});

async function handleSlackInteractivity(payload) {
  if (payload.type !== 'block_actions' || !Array.isArray(payload.actions) || !payload.actions[0]) {
    logger.info({ type: payload.type }, '[slack interactivity] ignoring non-block_actions payload');
    return;
  }
  const action = payload.actions[0];
  const [namespace, verb] = String(action.action_id || '').split(':');
  if (namespace !== 'contact' || !verb) {
    logger.info({ action_id: action.action_id }, '[slack interactivity] ignoring unknown action');
    return;
  }
  const contactId = action.value;
  const operator = payload.user?.name || payload.user?.id || 'someone';
  const channel = payload.channel?.id;
  const messageTs = payload.message?.ts;
  const responseUrl = payload.response_url;
  const originalBlocks = Array.isArray(payload.message?.blocks) ? payload.message.blocks : [];

  const contact = await db.getContactById(contactId);
  if (!contact) {
    logger.warn({ contactId, verb }, '[slack interactivity] contact not found');
    return postOperatorNote({ channel, thread_ts: messageTs, text: `:warning: contact \`${contactId}\` not found` });
  }

  let confirmation;
  let footer; // shown in the original message in place of the action buttons
  switch (verb) {
    case 'resolve':
      await db.insertBoundary(contact.id, { kind: 'resolved', actor: operator });
      await db.setStatus(contact.id, 'active');
      await db.closeSlackThreadsForContact(contact.id);
      confirmation = `✓ ${fullName(contact) || contact.phone} marked *resolved* by ${operator} — AI resuming with fresh context. This thread is closed; further messages will start a new escalation thread if needed.`;
      footer = `✓ Resolved by *${operator}* · AI resuming with fresh slate · thread closed`;
      break;
    case 'active':
      await db.setStatus(contact.id, 'active');
      confirmation = `▶ ${fullName(contact) || contact.phone} marked *active* by ${operator} — AI resuming (full history kept).`;
      footer = `▶ Resumed by *${operator}* · full history kept`;
      break;
    case 'pause':
      await db.setStatus(contact.id, 'paused');
      confirmation = `⏸ ${fullName(contact) || contact.phone} *paused* by ${operator} — AI silent until resumed.`;
      footer = `⏸ Paused by *${operator}*`;
      break;
    case 'opt_out':
      await db.setStatus(contact.id, 'opted_out');
      confirmation = `✋ ${fullName(contact) || contact.phone} *opted out* by ${operator}.`;
      footer = `✋ Opted out by *${operator}*`;
      break;
    default:
      logger.info({ verb }, '[slack interactivity] unknown verb');
      return;
  }

  // Replace the actions block with a context block so the buttons disappear
  // and the message records who handled it + when. Slack Block Kit has no
  // "disabled" state for buttons — removing them is the standard pattern.
  await replaceActionsWithFooter({ responseUrl, originalBlocks, footer });

  await postOperatorNote({ channel, thread_ts: messageTs, text: confirmation });
}

async function replaceActionsWithFooter({ responseUrl, originalBlocks, footer }) {
  if (!responseUrl) return;
  const stamp = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const newBlocks = originalBlocks
    .filter(b => b.type !== 'actions')
    .concat([{
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `${footer} · ${stamp}` }]
    }]);
  // Include `text` alongside `blocks` — some Slack clients (especially mobile)
  // render block-only updates inconsistently without it. The text doubles as
  // the notification preview if the client falls back.
  const fallbackText = `${footer} · ${stamp}`.replace(/\*/g, '');
  try {
    const r = await fetch(responseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replace_original: true, text: fallbackText, blocks: newBlocks })
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      logger.warn({ status: r.status, body }, '[slack interactivity] response_url update returned non-2xx');
    } else {
      logger.info({ footer }, '[slack interactivity] message updated, buttons removed');
    }
  } catch (err) {
    logger.warn({ err: { msg: err.message } }, '[slack interactivity] response_url update failed');
  }
}

async function postOperatorNote({ channel, thread_ts, text }) {
  if (!channel) return;
  const s = await settings.getAll();
  if (!s.slack_bot_token) return;
  try {
    await slack.postMessage({ token: s.slack_bot_token, channel, thread_ts, text });
  } catch (err) {
    logger.warn({ err: { msg: err.message } }, '[slack] operator note post failed');
  }
}

async function handleSlackThreadReply(event) {
  const mapping = await db.getContactIdByThreadTs(event.thread_ts);
  if (!mapping) {
    logger.warn({ thread_ts: event.thread_ts }, '[slack events] no contact mapped to this thread');
    return;
  }
  const contact = await db.getContactById(mapping.contact_id);
  if (!contact) return;

  const body = stripSlackFormatting(event.text);
  if (!body) return;

  const sent = await sendSms({ to: contact.phone, body, contactId: contact.id });
  await db.recordMessage({
    contact_id: contact.id,
    direction: 'out',
    body,
    twilio_sid: sent.sid,
    manual: true
  });

  // Confirm back in the thread so operators see delivery
  const s = await settings.getAll();
  if (s.slack_bot_token) {
    try {
      await slack.postMessage({
        token: s.slack_bot_token,
        channel: mapping.channel,
        thread_ts: event.thread_ts,
        text: `✓ sent to ${fullName(contact) || contact.phone}`
      });
    } catch (err) {
      logger.warn({ err: { msg: err.message } }, '[slack] thread confirm failed');
    }
  }
}

// Slack mangles plain text: <http://x|x>, <@U123>, &amp; etc. Convert to
// something SMS-safe.
function stripSlackFormatting(text) {
  return String(text || '')
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2 ($1)') // <url|label>
    .replace(/<(https?:\/\/[^>]+)>/g, '$1')                // <url>
    .replace(/<@[UW][A-Z0-9]+>/g, '')                       // <@USERID>
    .replace(/<#C[A-Z0-9]+\|([^>]+)>/g, '#$1')             // <#CID|name>
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

// ============================================================
// Scheduler trigger
// ============================================================
app.post('/jobs/send-due', requireAdminKey, async (req, res) => {
  try {
    res.json(await runOnce());
  } catch (err) {
    logger.error({ err }, '[jobs/send-due] failed');
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  logger.info({ port: PORT, env: process.env.NODE_ENV }, 'server listening');
  if (process.env.CLERK_SECRET_KEY) {
    logger.info(`admin UI: http://localhost:${PORT}/app (Clerk auth)`);
  } else {
    logger.warn('CLERK_SECRET_KEY not set — admin UI will refuse all requests');
  }
  try { await startInProcessCron(); }
  catch (err) { logger.error({ err }, '[startup] cron init failed'); }
});

function shutdown(sig) {
  logger.info({ sig }, 'shutting down');
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
