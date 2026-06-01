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

module.exports = { client, sendSms, verifySignature };
