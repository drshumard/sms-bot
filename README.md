# GHL → SMS AI Coach

An AI SMS coach hooked into a GoHighLevel pipeline. Day 9 first send, weekly after, for 6 months. Replies handled by Claude with full memory. **Includes a browser admin UI at `/app`** for reading transcripts, sending manual messages, previewing what the AI would say, and pausing/resuming participants.

**Stack:** Node 20+ · Express · Supabase (Postgres) · Twilio · Claude (Sonnet 4.6) · EJS + HTMX + Tailwind for the UI

## Architecture

```
GHL workflow         POST /webhooks/ghl/enroll  ──▶  Supabase
External cron        POST /jobs/send-due        ──▶  scheduler: Claude → Twilio
Twilio webhook       POST /webhooks/twilio/sms  ──▶  log + AI reply

You, in a browser    GET  /app                  ──▶  admin UI
                         /app/contacts
                         /app/contacts/:id
```

## Setup

### 1. Database

Supabase → SQL Editor. Run in order:

1. `migrations/001_init.sql` — tables, indexes, `get_contacts_due_today()`
2. `migrations/003_ui_columns.sql` — adds a `metadata` column on messages (optional, but lets the UI mark manual sends)

> If you previously ran `002_n8n_helpers.sql` from a different attempt, you can leave it — it's harmless. Otherwise skip.

### 2. Install & configure

```bash
npm install
cp .env.example .env
```

Fill in `.env`. The variables that matter most:

- `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`
- `ANTHROPIC_API_KEY`
- `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` + `TWILIO_FROM_NUMBER`
- `GHL_WEBHOOK_SECRET` — any long random string; you'll put the same value in GHL
- `ADMIN_KEY` — protects `/jobs/send-due`
- **Clerk** — auth for the admin UI. Create a free app at [dashboard.clerk.com](https://dashboard.clerk.com), then set:
  - `CLERK_PUBLISHABLE_KEY` + `CLERK_SECRET_KEY` (Dashboard → API Keys)
  - `CLERK_SIGN_IN_URL` — your hosted sign-in page (Dashboard → Account Portal), e.g. `https://accounts.<app>.clerk.accounts.dev/sign-in`
  - `CLERK_ALLOWED_EMAILS` *(optional)* — comma-separated email allowlist. Lock down public sign-ups in the Clerk dashboard so only invited users can authenticate.
- `PROGRAM_CONTEXT` — the prompt that defines the coach's voice and program. Single biggest content lever.
- `PUBLIC_BASE_URL` — your real public host (needed for Twilio signature verification)

### 3. Run

```bash
npm start
# logs:
# server listening port:3000 env:development
# admin UI: http://localhost:3000/app
# [scheduler] in-process cron registered expr:0 14 * * *
```

Open `http://localhost:3000/app` — you're redirected to Clerk to sign in, then bounced back into the UI.

### 4. Wire up GHL

Add a Webhook action to your pipeline workflow:
- **URL:** `https://YOUR-HOST/webhooks/ghl/enroll`
- **Headers:** `x-ghl-secret: <your GHL_WEBHOOK_SECRET>`
- **Body:**
  ```json
  {"id":"{{contact.id}}","phone":"{{contact.phone}}","first_name":"{{contact.first_name}}","start_date":"{{date_now format='YYYY-MM-DD'}}"}
  ```

### 5. Wire up Twilio

Twilio Console → your number → Messaging → A message comes in: `POST https://YOUR-HOST/webhooks/twilio/sms`

### 6. Schedule the daily send

Use **Supabase pg_cron** (recommended) — see the commented block at the bottom of `migrations/001_init.sql`. Or use in-process `node-cron` via `CRON_EXPR` env var for dev.

## The UI

Three pages.

**`/app` — Today**
- Stats row: active participants, sending today, sent today, inbound last 24h
- "Going out today" list — anyone scheduled for an SMS
- Recent replies — last 24h of inbound, one click to open the conversation

**`/app/contacts` — Participants**
- Searchable, status-filterable roster
- Day-in-program, status (color-coded), last activity at-a-glance

**`/app/contacts/:id` — Conversation**
- Full thread as chat bubbles (auto-refreshes every 5s via HTMX)
- Composer: send a manual message as the coach
- **Preview AI reply** button: generates what Claude would say right now WITHOUT sending. Review it, then click "Send this" or "Discard".
- Sidebar: pause/resume/opt-out/complete buttons, editable name and start_date

## Customizing the coach's voice

Open `.env`, edit `PROGRAM_CONTEXT`. That string is injected into the AI's system prompt — it shapes every outbound message and every reply. Be specific. The deeper rules (response length, safety behavior, tone) live in `ai.js` if you want to tune them.

## Customizing the cadence

The day-9-then-weekly logic lives in one function in the database: `get_contacts_due_today()` in `migrations/001_init.sql`. Change `>= 8`, `% 7`, and `<= 180` to whatever cadence you want, then re-run that function definition in the Supabase SQL editor.

## File map

```
ghl-sms-bot/
├── package.json
├── .env.example
├── .gitignore
├── README.md
├── server.js                  # Express: webhooks, jobs, UI mount, health
├── db.js                      # Supabase queries
├── ai.js                      # Claude prompts (outbound + reply)
├── scheduler.js               # runOnce() + optional in-process cron
├── lib/
│   ├── logger.js              # pino + secret redaction
│   └── twilio-client.js       # Twilio wrapper: retries + signature verify
├── ui/
│   ├── routes.js              # all /app/* routes, Clerk auth
│   └── views/
│       ├── partials/header.ejs, footer.ejs
│       ├── fragments/conversation.ejs, preview.ejs
│       ├── dashboard.ejs
│       ├── contacts.ejs
│       ├── contact.ejs
│       └── error.ejs
└── migrations/
    ├── 001_init.sql           # core schema + get_contacts_due_today()
    └── 003_ui_columns.sql     # metadata column for manual-send tagging
```

## Deploying

Railway or Render. Either:
1. Connect the repo
2. Set all env vars (Supabase, Twilio, Anthropic, Clerk keys, PROGRAM_CONTEXT, etc.)
3. Run command: `npm start`
4. Done

The UI is part of the same process — no separate frontend deploy. The browser hits your Railway/Render URL at `/app`.

## What's intentionally not built

- **Self-serve user management** — auth is Clerk. To add a coach, invite them in the Clerk dashboard (and add their email to `CLERK_ALLOWED_EMAILS` if you set that allowlist). No code change needed.
- **Approval queue** — every scheduled send goes out automatically. If you want to review each one first, add a `draft_messages` table and a `/app/queue` page.
- **Analytics** — no graphs, no funnel charts. The numbers are in Supabase, query them when you need them.
- **Real-time push** — UI polls every 5s. Fine for one user, swap to Supabase Realtime if you ever add coaches and want them to see each other's activity.
