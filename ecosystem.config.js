// PM2 process configuration for the GHL SMS bot.
//
// instances: 1 / fork mode is DELIBERATE. The app runs an in-process
// node-cron scheduler (CRON_EXPR in .env). Under PM2 cluster mode every
// instance would fire each scheduled send — duplicate texts to participants.
// Keep this single-instance.
//
// Runtime config (PUBLIC_BASE_URL, NODE_ENV, Twilio/Supabase/Anthropic
// secrets, ...) is loaded from .env by the app itself (dotenv, server.js
// line 3). It is intentionally NOT duplicated here so .env stays the single
// source of truth.

module.exports = {
  apps: [
    {
      name: 'ghl-sms-bot',
      script: 'server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      max_memory_restart: '400M',
      time: true, // timestamp PM2's log lines
    },
  ],
};
