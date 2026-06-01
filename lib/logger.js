// lib/logger.js — structured JSON logging via pino.
// In production, your host's log drain ingests this directly.

const pino = require('pino');

// Pretty-print in dev if pino-pretty is installed; otherwise fall back to JSON.
let transport;
if (process.env.NODE_ENV !== 'production') {
  try {
    require.resolve('pino-pretty');
    transport = { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } };
  } catch {
    // pino-pretty not installed — that's fine, use JSON
  }
}

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  base: { service: 'ghl-sms-bot', env: process.env.NODE_ENV || 'development' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-admin-key"]',
      'req.headers["x-ghl-secret"]',
      'req.headers["x-twilio-signature"]',
      '*.AuthToken',
      '*.apiKey'
    ],
    censor: '[REDACTED]'
  },
  transport
});

module.exports = logger;
