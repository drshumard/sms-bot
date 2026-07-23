// ai.js — Claude integration.

const Anthropic = require('@anthropic-ai/sdk');
const logger = require('./lib/logger');
const settings = require('./settings');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

async function buildSystemPrompt(contact) {
  const s = await settings.getAll();
  const day = computeDayInProgram(contact);
  const coachLine = s.coach_name ? `- They know you as: ${s.coach_name}` : '';
  const fullName = [contact.first_name, contact.last_name].filter(Boolean).join(' ') || '(unknown)';

  // Pick the per-program context if one is set; otherwise the global default.
  // Lets each program tell the AI its specifics (coaching call cadence, what
  // is in scope vs needs to escalate, etc.) without forking the system prompt.
  const program = settings.findProgram(s, contact.program);
  const programSpecific = program && program.context && String(program.context).trim();
  const programContext = programSpecific ? program.context : s.program_context;

  return settings.render(s.system_prompt, {
    program_context:  programContext,
    first_name:       contact.first_name || '(unknown)',
    last_name:        contact.last_name || '',
    full_name:        fullName,
    day,
    total_days:       s.schedule_total_days,
    coach_name:       s.coach_name,
    coach_name_line:  coachLine,
    program:          contact.program || ''
  });
}

function computeDayInProgram(contact) {
  const start = new Date(contact.start_date);
  const now = new Date();
  return Math.max(1, Math.floor((now - start) / 86400000) + 1);
}

function historyToMessages(history) {
  return history
    .filter(m => m.body && m.body.trim())
    .map(m => ({
      role: m.direction === 'in' ? 'user' : 'assistant',
      content: m.body
    }));
}

async function generateOutbound(contact, weekNumber, history) {
  const s = await settings.getAll();
  const system = await buildSystemPrompt(contact);
  const day = s.schedule_first_day + (weekNumber - 1) * s.schedule_interval_days;
  const priorMessages = historyToMessages(history);

  const situationNote = priorMessages.length === 0
    ? s.outbound_first_note
    : s.outbound_continuing_note;

  const promptTurn = {
    role: 'user',
    content: settings.render(s.outbound_prompt, {
      week: weekNumber,
      day,
      first_name: contact.first_name || 'them',
      last_name: contact.last_name || '',
      full_name: [contact.first_name, contact.last_name].filter(Boolean).join(' ') || 'them',
      situation_note: situationNote
    })
  };

  const messages = priorMessages.length > 0
    ? [...priorMessages, promptTurn]
    : [promptTurn];

  if (messages[0].role !== 'user') {
    messages.unshift({ role: 'user', content: '(start of conversation)' });
  }

  const start = Date.now();
  const res = await client.messages.create({
    model: s.claude_model,
    max_tokens: s.max_tokens,
    system,
    messages
  });
  logger.info(
    { contactId: contact.id, weekNumber, latencyMs: Date.now() - start, inputTokens: res.usage?.input_tokens, outputTokens: res.usage?.output_tokens },
    '[ai] outbound generated'
  );

  return extractText(res);
}

async function generateReply(contact, history) {
  const s = await settings.getAll();
  const system = await buildSystemPrompt(contact);
  const messages = historyToMessages(history);

  if (messages.length === 0 || messages[messages.length - 1].role !== 'user') {
    messages.push({ role: 'user', content: '(participant sent something)' });
  }

  const start = Date.now();
  const res = await client.messages.create({
    model: s.claude_model,
    max_tokens: s.max_tokens,
    system,
    messages
  });
  logger.info(
    { contactId: contact.id, latencyMs: Date.now() - start, inputTokens: res.usage?.input_tokens, outputTokens: res.usage?.output_tokens },
    '[ai] reply generated'
  );

  return extractText(res);
}

function extractText(response) {
  const block = response.content.find(b => b.type === 'text');
  if (!block) throw new Error('No text content in Claude response');
  return block.text.trim().replace(/^["']|["']$/g, '');
}

// The system prompt tells the model to mark replies it shouldn't handle alone
// with an [ESCALATE] token at the START of the reply — but in practice the
// model sometimes writes a normal reply and puts the token mid- or end-of-text
// (real leaks: 2026-07-14, -17, -21). So treat the token ANYWHERE as an
// escalation. `visibleText` is the reply with every token line removed — the
// only part that may ever be shown to a participant.
function splitEscalation(text) {
  const m = (text || '').match(/\[ESCALATE\]\s*([^\n]*)/i);
  if (!m) return { escalated: false, reason: null, visibleText: text };
  const reason = (m[1] || '').trim() || 'AI flagged for human review';
  const visibleText = text
    .replace(/[ \t]*\[ESCALATE\][^\n]*/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { escalated: true, reason, visibleText };
}

// ---------------------------------------------------------------------------
// Available models — fetched live from Anthropic so the dropdown reflects
// whatever the account has access to. Cached for 10 minutes (model list
// changes rarely; we don't want to hit the API on every settings page load).
// Falls back to a static list if the API call fails (no API key, network
// down, etc.) so the settings page always renders.
// ---------------------------------------------------------------------------
const FALLBACK_MODELS = [
  { value: 'claude-opus-4-7',           label: 'Opus 4.7 — most capable' },
  { value: 'claude-sonnet-4-6',         label: 'Sonnet 4.6 — balanced' },
  { value: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5 — fastest, cheapest' }
];

let modelCache = null;
let modelCachedAt = 0;
const MODEL_TTL_MS = 10 * 60 * 1000;

async function listModels() {
  if (modelCache && Date.now() - modelCachedAt < MODEL_TTL_MS) return modelCache;
  try {
    // Hit the REST endpoint directly — the SDK version pinned in this project
    // (0.30.1) predates the `client.models.list()` helper. Going via fetch
    // avoids forcing an SDK upgrade that could break message generation.
    const res = await fetch('https://api.anthropic.com/v1/models?limit=100', {
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      }
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Anthropic /v1/models returned ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = await res.json();
    const items = (json.data || [])
      .filter(m => m.type === 'model' && /claude/i.test(m.id))
      .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
      .map(m => ({ value: m.id, label: m.display_name || m.id }));
    if (items.length === 0) throw new Error('Anthropic returned no Claude models');
    modelCache = items;
    modelCachedAt = Date.now();
    logger.info({ count: items.length }, '[ai] fetched live Anthropic model list');
    return modelCache;
  } catch (err) {
    logger.warn({ err: { msg: err.message } }, '[ai] /v1/models fetch failed, using fallback list');
    return FALLBACK_MODELS;
  }
}

module.exports = { generateOutbound, generateReply, listModels, splitEscalation };
