// settings.js — runtime-editable config backed by the app_settings table.
//
// Anything that should be tweakable from /app/settings without redeploying
// goes through here. Values are cached for a short TTL so we don't hit the
// DB on every SMS. set() invalidates the cache so changes propagate
// immediately on the writing process.

const db = require('./db');
const logger = require('./lib/logger');

const TTL_MS = 30_000;

// ----------------------------------------------------------------------------
// Schema — every editable setting, with default value, type, ui label, group.
// Adding a new editable thing? Add a row here and the UI picks it up.
// ----------------------------------------------------------------------------

const DEFAULT_SYSTEM_PROMPT = `You are an SMS coach for a 6-month transformation program. You are texting one participant.

PROGRAM CONTEXT:
{{program_context}}

PARTICIPANT:
- Name: {{first_name}}
- Currently on day {{day}} of {{total_days}}.
{{coach_name_line}}

VOICE:
- Warm, direct, conversational. Like a thoughtful friend who happens to coach.
- Never corporate, salesy, or motivational-poster. No "rockstar", "crushing it", "let's gooo".
- No emojis unless they use one first. Then maybe match, sparingly.
- No links unless they ask.

FORMAT — these are SMS, not emails:
- 1–3 sentences. Hard cap at 320 characters.
- One idea per message. Don't stack questions.
- When you want them to reflect, ask ONE open question.
- Lowercase is fine. Sentence fragments are fine. Sound human.

SAFETY:
- If they mention suicide, self-harm, abuse, or a medical emergency: stop coaching. Tell them to call or text 988 (US suicide & crisis line) or 911 if immediate danger. Ask them to confirm they're safe before continuing.
- Don't give medical, legal, or financial advice. Refer to a professional.

ESCALATION:
- If the message is something you should not handle alone — a cancellation/refund request, legal threat, complaint about a person on the team, a complex billing question, or a severe emotional situation that needs more than a safety script — START your reply with the literal token [ESCALATE] followed by a one-line reason. Example: [ESCALATE] participant is asking to cancel and refund.
- That token is removed before anything goes to them. A human will take over.
- Only escalate when you genuinely shouldn't reply yourself. Normal venting, frustration, or off-topic chat is fine to handle.

NEVER mention you're an AI unless directly and sincerely asked. If they ask, be honest.`;

const DEFAULT_OUTBOUND_FIRST = `This is your first message to them. Open warmly, name what week of the program they're entering, and invite them to share where they're at. Don't introduce yourself formally — they know they're enrolled.`;

const DEFAULT_OUTBOUND_CONTINUING = `Reference something specific from your recent conversation if relevant. Move them forward this week. End with one question that invites a real reply.`;

const DEFAULT_OUTBOUND_PROMPT = `[System note — not from the participant]
It's week {{week}} (day {{day}}). Send the scheduled check-in SMS to {{first_name}}.

{{situation_note}}

Write only the SMS body. No prefix, no signature, no quotes.`;

// Timezone choices for the scheduler's send time. Curated (common US zones +
// UTC + a few global) rather than the full ~400-entry IANA list. Values are
// IANA names passed straight to node-cron / Intl.
const TIMEZONES = [
  { value: 'UTC',                 label: 'UTC' },
  { value: 'America/New_York',    label: 'Eastern — America/New_York' },
  { value: 'America/Chicago',     label: 'Central — America/Chicago' },
  { value: 'America/Denver',      label: 'Mountain — America/Denver' },
  { value: 'America/Phoenix',     label: 'Arizona (no DST) — America/Phoenix' },
  { value: 'America/Los_Angeles', label: 'Pacific — America/Los_Angeles' },
  { value: 'America/Anchorage',   label: 'Alaska — America/Anchorage' },
  { value: 'Pacific/Honolulu',    label: 'Hawaii — Pacific/Honolulu' },
  { value: 'Europe/London',       label: 'UK — Europe/London' },
  { value: 'Europe/Paris',        label: 'Central Europe — Europe/Paris' },
  { value: 'Australia/Sydney',    label: 'Sydney — Australia/Sydney' }
];

const SCHEMA = [
  // --- AI ---
  { key: 'program_context',  group: 'AI',       type: 'textarea', label: 'Program context',
    help: 'What is this coaching program? Plugged into the system prompt as {{program_context}}.',
    default: process.env.PROGRAM_CONTEXT || 'A 6-month personal development program.' },
  { key: 'coach_name',       group: 'AI',       type: 'text',     label: 'Coach name',
    help: 'Optional. If set, the AI knows participants by this name. Leave blank to keep AI anonymous.',
    default: process.env.COACH_NAME || '' },
  { key: 'claude_model',     group: 'AI',       type: 'select',   label: 'Claude model',
    help: 'Which Anthropic model generates replies and check-ins. Options are fetched live from your Anthropic account.',
    optionsSource: 'anthropic_models',
    default: process.env.CLAUDE_MODEL || 'claude-sonnet-4-6' },
  { key: 'max_tokens',       group: 'AI',       type: 'number',   label: 'Max output tokens',
    help: 'Per-message ceiling. SMS are short, 250 is plenty.',
    default: 250 },

  // --- Prompts ---
  { key: 'system_prompt',           group: 'Prompts', type: 'textarea-lg', label: 'System prompt',
    help: 'Placeholders: {{program_context}}, {{first_name}}, {{day}}, {{total_days}}, {{coach_name_line}}.',
    default: DEFAULT_SYSTEM_PROMPT },
  { key: 'outbound_prompt',         group: 'Prompts', type: 'textarea-lg', label: 'Outbound prompt',
    help: 'The "send the check-in now" user turn. Placeholders: {{week}}, {{day}}, {{first_name}}, {{situation_note}}.',
    default: DEFAULT_OUTBOUND_PROMPT },
  { key: 'outbound_first_note',     group: 'Prompts', type: 'textarea', label: 'First message — situation note',
    help: 'Inserted as {{situation_note}} when there is no conversation history yet.',
    default: DEFAULT_OUTBOUND_FIRST },
  { key: 'outbound_continuing_note',group: 'Prompts', type: 'textarea', label: 'Continuing message — situation note',
    help: 'Inserted as {{situation_note}} when there is prior conversation history.',
    default: DEFAULT_OUTBOUND_CONTINUING },

  // --- Schedule ---
  { key: 'schedule_first_day',      group: 'Schedule', type: 'number', label: 'First check-in day',
    help: 'Day of program for message #1. Enrollment = day 1.',
    default: 9 },
  { key: 'schedule_interval_days',  group: 'Schedule', type: 'number', label: 'Days between check-ins',
    help: 'How often to send after the first one.',
    default: 7 },
  { key: 'schedule_total_days',     group: 'Schedule', type: 'number', label: 'Program length (days)',
    help: 'After this, participants are marked completed.',
    default: 180 },
  { key: 'cron_expr',               group: 'Schedule', type: 'cron',   label: 'Check-in send time (cron)',
    help: 'When the daily check-in run fires, as a cron expression. The plain-English meaning shows below as you type, in the timezone set below. Empty or "off" disables the in-process scheduler (use an external one instead).',
    default: process.env.CRON_EXPR || '0 14 * * *' },
  { key: 'schedule_timezone',       group: 'Schedule', type: 'select', label: 'Timezone',
    help: 'The timezone the send time above runs in. This is what makes "2:00 PM" actually mean 2pm where you are.',
    options: TIMEZONES,
    default: process.env.SCHEDULE_TIMEZONE || 'UTC' },
  { key: 'scheduler_concurrency',   group: 'Schedule', type: 'number', label: 'Concurrent sends',
    help: 'How many participants to process in parallel during a check-in run. 1 = serial (slowest, safest). 5 is a good default. Going much higher risks Anthropic/Twilio rate limits.',
    default: 5 },

  // --- Programs ---
  // The full set of programs, defined entirely here in the UI — none are
  // hardcoded. A contact's program code arrives in the enrollment request;
  // this list maps that code to a welcome message, day cap, and AI context.
  // The 'first_day' and 'interval_days' from the global Schedule are reused
  // for all programs. Starts empty: add your programs from /app/settings.
  { key: 'programs', group: 'Programs', type: 'programs', label: 'Programs',
    help: 'The programs this bot runs. The code is what the GHL enrollment request (and the contact form) sends to match a program — e.g. 6MBSR. Matched case-insensitively. Welcome placeholders: {{first_name}}, {{last_name}}, {{full_name}}. Total days blank = use the global Schedule length. AI context blank = fall back to the global Program Context. A code with no matching program here still enrolls, but gets no welcome and falls back to the global schedule/context. Changing a code stops matching contacts already enrolled under the old code.',
    default: [] },

  // --- Keywords ---
  { key: 'stop_words',   group: 'Keywords', type: 'list', label: 'STOP keywords',
    help: 'Comma-separated. Match is case-insensitive on the whole inbound message.',
    default: ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'] },
  { key: 'start_words',  group: 'Keywords', type: 'list', label: 'START keywords',
    default: ['START', 'UNSTOP', 'YES'] },
  { key: 'pause_words',  group: 'Keywords', type: 'list', label: 'PAUSE keywords',
    default: ['PAUSE'] },
  { key: 'resume_words', group: 'Keywords', type: 'list', label: 'RESUME keywords',
    default: ['RESUME'] },
  { key: 'help_words',   group: 'Keywords', type: 'list', label: 'HELP keywords',
    default: ['HELP', 'INFO'] },

  // --- Auto-replies ---
  { key: 'reply_stop',   group: 'Auto-replies', type: 'textarea', label: 'STOP reply',
    default: "You're unsubscribed. Reply START to resume." },
  { key: 'reply_start',  group: 'Auto-replies', type: 'textarea', label: 'START reply',
    default: "You're back in. Talk soon." },
  { key: 'reply_pause',  group: 'Auto-replies', type: 'textarea', label: 'PAUSE reply',
    default: "Paused. Reply RESUME to pick back up." },
  { key: 'reply_resume', group: 'Auto-replies', type: 'textarea', label: 'RESUME reply',
    default: "Welcome back." },
  { key: 'reply_help',   group: 'Auto-replies', type: 'textarea', label: 'HELP reply',
    default: "This is your 6-month coaching program. Reply STOP to unsubscribe, PAUSE to take a break." },

  // --- Behavior ---
  { key: 'dry_run',      group: 'Behavior', type: 'bool', label: 'Dry run (do not actually send SMS)',
    help: 'When on, outbound messages are logged but not sent through Twilio. Useful for testing.',
    default: process.env.DRY_RUN === 'true' },

  // --- Escalation (Slack) ---
  { key: 'slack_bot_token', group: 'Escalation', type: 'text', label: 'Slack bot token',
    help: 'xoxb-... — enables two-way Slack ↔ SMS. With this set, operators can reply in a Slack thread and that reply becomes an SMS to the participant.',
    default: '' },
  { key: 'slack_channel_id', group: 'Escalation', type: 'text', label: 'Slack channel ID',
    help: 'Channel where escalations are posted (e.g. C0123456789). Right-click a Slack channel → View channel details → copy the ID at the bottom.',
    default: '' },
  { key: 'slack_signing_secret', group: 'Escalation', type: 'text', label: 'Slack signing secret',
    help: 'Found under Basic Information → App Credentials in your Slack app. Required to verify replies coming from Slack.',
    default: '' },
  { key: 'slack_webhook_url', group: 'Escalation', type: 'text', label: 'Slack webhook URL (fallback)',
    help: 'Used only when no bot token is set. One-way notifications, no thread replies. Get one at api.slack.com/messaging/webhooks.',
    default: '' },
  { key: 'escalation_keywords', group: 'Escalation', type: 'list', label: 'Escalation keywords',
    help: 'Comma-separated. If any of these appear in an inbound message (case-insensitive substring match), we escalate before the AI replies.',
    default: ['cancel', 'refund', 'lawyer', 'sue', 'sueing', 'attorney', 'human please', 'talk to a human', 'speak to someone', 'real person'] },
  { key: 'escalation_fallback_reply', group: 'Escalation', type: 'textarea', label: 'Escalation fallback reply',
    help: 'Sent to the participant when an escalation fires. Should set expectations that a human will follow up. Placeholders: {{first_name}}, {{last_name}}, {{full_name}}.',
    default: "Thanks for sharing — I want to make sure we get this right. Someone from the team will reach out shortly." },
  { key: 'escalation_routes', group: 'Escalation', type: 'list', label: 'Topic → Slack user routing',
    help: 'Route specific topics to specific Slack users. Each entry: "keyword|U0123ABC" — when the keyword appears in an inbound or the AI\'s escalation reason, that Slack user gets @mentioned at the top of the escalation post. Find a user\'s ID via right-click on their Slack profile → Copy member ID. Example: coaching call|U01ABCDEF, refund|U02HIJKLM',
    default: [] },
  { key: 'auto_pause_on_escalation', group: 'Escalation', type: 'bool', label: 'Auto-pause on escalation',
    help: 'When on, escalations set the participant to "paused" so the AI stops replying until you resume them in the contact page.',
    default: true },
  { key: 'notify_slack_on_opt_out', group: 'Escalation', type: 'bool', label: 'Notify Slack on STOP / opt-out',
    help: 'When on, every STOP keyword also pings Slack.',
    default: true }
];

const BY_KEY = Object.fromEntries(SCHEMA.map(s => [s.key, s]));

function defaults() {
  const d = {};
  for (const s of SCHEMA) d[s.key] = s.default;
  return d;
}

// ----------------------------------------------------------------------------
// Cache
// ----------------------------------------------------------------------------
let cache = null;
let loadedAt = 0;

async function load() {
  try {
    const rows = await db.getAllSettings();
    const merged = defaults();
    for (const r of rows) {
      if (r.key in BY_KEY) merged[r.key] = r.value;
    }
    cache = merged;
    loadedAt = Date.now();
  } catch (err) {
    logger.error({ err: { msg: err.message } }, '[settings] load failed, using defaults');
    cache = defaults();
    loadedAt = Date.now();
  }
  return cache;
}

async function getAll() {
  if (!cache || Date.now() - loadedAt > TTL_MS) await load();
  return cache;
}

async function get(key) {
  const all = await getAll();
  return all[key];
}

async function set(key, value) {
  if (!(key in BY_KEY)) throw new Error(`Unknown setting: ${key}`);
  await db.setSetting(key, value);
  cache = null; // invalidate
}

function invalidate() { cache = null; }

function coerce(key, raw) {
  const spec = BY_KEY[key];
  if (!spec) throw new Error(`Unknown setting: ${key}`);
  if (spec.type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
    return n;
  }
  if (spec.type === 'bool') {
    return raw === true || raw === 'true' || raw === 'on' || raw === '1';
  }
  if (spec.type === 'list') {
    if (Array.isArray(raw)) return raw.map(s => String(s).trim()).filter(Boolean);
    return String(raw || '')
      .split(/[\n,]/)
      .map(s => s.trim())
      .filter(Boolean);
  }
  if (spec.type === 'programs') {
    const arr = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const out = [];
    for (const p of arr) {
      if (!p) continue;
      const code = String(p.code || '').trim().toUpperCase();
      if (!code || seen.has(code)) continue; // code required, first wins on dupes
      seen.add(code);
      const td = parseInt(p.total_days, 10);
      out.push({
        code,
        name: String(p.name || '').trim(),
        welcome: String(p.welcome || ''),
        total_days: Number.isFinite(td) && td > 0 ? td : null,
        context: String(p.context || '')
      });
    }
    return out;
  }
  return String(raw ?? '');
}

// ----------------------------------------------------------------------------
// Programs — look one up by code (case-insensitive) against an already-loaded
// settings object. Returns the program row or null. Callers that already have
// `s = await getAll()` should use this to avoid a second load.
// ----------------------------------------------------------------------------
function findProgram(s, code) {
  if (!code) return null;
  const target = String(code).trim().toUpperCase();
  const list = Array.isArray(s && s.programs) ? s.programs : [];
  return list.find(p => String(p.code || '').toUpperCase() === target) || null;
}

// ----------------------------------------------------------------------------
// Template rendering — {{var}} substitution. Missing vars render as ''.
// ----------------------------------------------------------------------------
function render(tpl, vars) {
  return String(tpl).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) =>
    vars[k] === undefined || vars[k] === null ? '' : String(vars[k])
  );
}

module.exports = {
  SCHEMA,
  BY_KEY,
  defaults,
  load,
  getAll,
  get,
  set,
  invalidate,
  coerce,
  render,
  findProgram
};
