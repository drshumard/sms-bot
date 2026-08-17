// lib/twilio-client.js — Twilio wrapper with retries on transient failures.

const twilio = require('twilio');
const { default: pRetry, AbortError } = require('p-retry');
const logger = require('./logger');

// Loaded lazily to avoid a require cycle: settings → db → (nothing), so safe,
// but the twilio client lives in /lib and settings lives at root.
let settings;
function getSettings() {
  if (!settings) settings = require('../settings');
  return settings;
}

const client = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

const FROM_NUMBER = process.env.TWILIO_FROM_NUMBER;

// ── International block (US/Canada only) ────────────────────────────────────
// Twilio geo-permissions reject non-US destinations (error 21408); these
// numbers must never be attempted. +1 alone is NOT "US": the North American
// Numbering Plan covers ~20 other countries — those area codes are listed here.
const NANP_FOREIGN_AREA_CODES = new Set([
  '242', '246', '264', '268', '284', '345', '441', '473', '649', '658',
  '664', '721', '758', '767', '784', '809', '829', '849', '868', '869', '876'
]);

// True when the number can never be texted. Fails closed: anything that isn't
// a well-formed +1 number with a US/Canada area code — foreign country codes,
// +1 Caribbean, malformed numbers — is treated as international.
function isInternationalNumber(phone) {
  const m = String(phone || '').match(/^\+1(\d{3})\d{7}$/);
  return !m || NANP_FOREIGN_AREA_CODES.has(m[1]);
}

// Twilio error codes that are not worth retrying.
// See https://www.twilio.com/docs/api/errors
const PERMANENT_ERROR_CODES = new Set([
  21211, // Invalid 'To' phone number
  21408, // Permission to send to this number denied
  21610, // Recipient unsubscribed (STOP)
  21614, // 'To' not a valid mobile number
  30003, // Unreachable destination handset
  30005, // Unknown destination handset
  30006, // Landline or unreachable carrier
  30007  // Carrier violation (spam filter)
]);

async function sendSms({ to, body, contactId = null }) {
  // Hard block, ahead of every send path (scheduler, AI replies, manual UI):
  // Twilio would reject these with 21408 anyway.
  if (isInternationalNumber(to)) {
    logger.warn({ to, contactId }, '[twilio] BLOCKED — international number (US/Canada only)');
    throw new Error(`Blocked: ${to} is international — US/Canada numbers only`);
  }

  const dryRun = await getSettings().get('dry_run');
  if (dryRun) {
    logger.info({ to, body, contactId, dryRun: true }, '[twilio] DRY RUN — would send');
    return { sid: 'DRYRUN_' + Date.now(), status: 'dry_run' };
  }

  return pRetry(
    async () => {
      try {
        const msg = await client.messages.create({ to, from: FROM_NUMBER, body });
        logger.info({ sid: msg.sid, to, contactId, len: body.length }, '[twilio] sent');
        return msg;
      } catch (err) {
        if (PERMANENT_ERROR_CODES.has(err.code)) {
          // Don't retry — wrap in AbortError so p-retry stops immediately
          const abort = new AbortError(`Twilio permanent error ${err.code}: ${err.message}`);
          abort.code = err.code;
          throw abort;
        }
        throw err;
      }
    },
    {
      retries: 3,
      minTimeout: 500,
      maxTimeout: 4000,
      onFailedAttempt: (err) => {
        logger.warn(
          { attempt: err.attemptNumber, retriesLeft: err.retriesLeft, msg: err.message, contactId },
          '[twilio] send failed, retrying'
        );
      }
    }
  );
}

// Twilio request signature verification for /webhooks/twilio/*
// See https://www.twilio.com/docs/usage/webhooks/webhooks-security
function verifySignature(req) {
  if (process.env.NODE_ENV !== 'production' && process.env.STRICT_TWILIO_SIG !== 'true') {
    return true; // skip in dev unless explicitly enabled
  }
  const signature = req.header('X-Twilio-Signature');
  if (!signature) return false;

  const url = process.env.PUBLIC_BASE_URL.replace(/\/$/, '') + req.originalUrl;
  return twilio.validateRequest(
    process.env.TWILIO_AUTH_TOKEN,
    signature,
    url,
    req.body
  );
}

module.exports = { client, sendSms, verifySignature, isInternationalNumber };
