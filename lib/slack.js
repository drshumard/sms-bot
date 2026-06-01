// lib/slack.js — Slack integration (both webhook fallback and Web API).
//
// Two modes:
//   1. Incoming webhook only — one-way notifications, no threading.
//   2. Bot token + channel — two-way: we post via chat.postMessage and get a
//      thread ts back, operators can reply in the thread and those replies
//      flow back as SMS via /webhooks/slack/events.

const crypto = require('crypto');
const logger = require('./logger');

// ---------------------------------------------------------------------------
// Outgoing: one-way incoming webhook
// ---------------------------------------------------------------------------
async function notifyViaWebhook({ webhookUrl, text, blocks }) {
  if (!webhookUrl) return false;
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(blocks ? { text, blocks } : { text })
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      logger.warn({ status: res.status, body }, '[slack] webhook returned non-2xx');
      return false;
    }
    return true;
  } catch (err) {
    logger.error({ err: { msg: err.message } }, '[slack] webhook notify failed');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Outgoing: Web API chat.postMessage — returns { ok, ts, channel } on success
// ---------------------------------------------------------------------------
async function postMessage({ token, channel, text, thread_ts, blocks }) {
  if (!token || !channel) throw new Error('Slack bot token and channel required');
  const res = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      channel,
      text,
      thread_ts,
      blocks,
      unfurl_links: false,
      unfurl_media: false
    })
  });
  const data = await res.json().catch(() => ({ ok: false, error: 'parse_failed' }));
  if (!data.ok) {
    logger.warn({ error: data.error, channel }, '[slack] chat.postMessage failed');
    throw new Error(`Slack API error: ${data.error}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Incoming: signature verification for events from Slack
// Spec: https://api.slack.com/authentication/verifying-requests-from-slack
// ---------------------------------------------------------------------------
function verifySignature({ signingSecret, signature, timestamp, rawBody }) {
  if (!signingSecret || !signature || !timestamp || !rawBody) return false;

  // Reject anything older than 5 minutes — replay protection
  const skewSec = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(skewSec) || skewSec > 300) return false;

  const base = `v0:${timestamp}:${rawBody}`;
  const expected = 'v0=' + crypto.createHmac('sha256', signingSecret).update(base).digest('hex');

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  notifyViaWebhook,
  postMessage,
  verifySignature
};
