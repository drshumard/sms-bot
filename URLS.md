# URL configuration checklist

Every place a URL has to be set, why it's there, and what to swap when moving from dev (ngrok) to production.

Anywhere you see `<HOST>` below, replace with your public host. No trailing slash.

| Environment | `<HOST>` value |
|-------------|----------------|
| Dev (current) | `https://moriah-unenvied-carrol.ngrok-free.dev` |
| Production    | `https://sms.drshumard.com` |

---

## 1. App's own environment file

File: `.env`

| Variable | Value | Why it matters |
|----------|-------|----------------|
| `PUBLIC_BASE_URL` | `<HOST>` | Used to build the "Open in coach UI →" link inside Slack escalation messages. If wrong, the link in Slack 404s or points to the old host. |
| `SUPABASE_URL`    | Supabase project URL | Different per Supabase project. If you use a separate Supabase project for prod, change this. Same project for both = no change. |

The `.env` is also where Twilio account SID, auth token, from number, Slack signing secret, Anthropic API key, etc. live — none of those are URLs but you'll review them at deploy time too.

---

## 2. Twilio Console

Console: https://console.twilio.com → **Phone Numbers → Manage → Active numbers** → click your number → **Configure** tab

| Setting | Value |
|---------|-------|
| **A MESSAGE COMES IN** → webhook URL | `<HOST>/webhooks/twilio/sms` |
| HTTP method | `POST` |

Used by Twilio to deliver inbound SMS to your server. If wrong, no inbound text from a participant ever reaches the app.

> Production note: the app verifies Twilio's `X-Twilio-Signature` header in production (`NODE_ENV=production` or `STRICT_TWILIO_SIG=true`). The signature is computed against the *exact* URL Twilio called, so the URL configured here must match what your server sees in `req.originalUrl` after any reverse proxy. If you move behind Cloudflare or similar, double-check `app.set('trust proxy', true)` is doing the right thing.

---

## 3. GoHighLevel (GHL) workflow

GHL → your funnel/workflow → action: **Custom Webhook** (or Inbound Webhook → POST)

| Setting | Value |
|---------|-------|
| Webhook URL | `<HOST>/webhooks/ghl/enroll` |
| Method | `POST` |
| Custom header (only if `GHL_WEBHOOK_SECRET` is set in `.env`) | `x-ghl-secret: <same value as GHL_WEBHOOK_SECRET>` |

Body fields the app reads (snake_case or camelCase — both work):
- `id` (required) — GHL contact id
- `phone` (required)
- `first_name` / `firstName`
- `last_name` / `lastName`
- `email`
- `program` — a program code (case-insensitive, normalized to upper). Must match a program's code configured under **/app/settings → Programs**. Drives which welcome message is sent at enrollment and which program-specific day cap / AI context applies. A code with no matching program is stored but gets no welcome and falls back to the global schedule and context.
- `start_date` (optional, ISO date — defaults to today)

The welcome message for the supplied program is sent immediately on **first** enrollment (subsequent webhooks for the same `id` are treated as updates and don't re-welcome).

If wrong, no new participants ever land in the database.

---

## Slack — the URLs at a glance

The app has **two** Slack-facing URLs. Both must point at `<HOST>`:

| Slack feature | Setting | Value |
|---------------|---------|-------|
| Event Subscriptions (§4) | Request URL | `<HOST>/webhooks/slack/events` |
| Interactivity & Shortcuts (§5) | Request URL | `<HOST>/webhooks/slack/interactivity` |

There is **no** slash command and **no** OAuth redirect URL to change — it's a single-workspace install (see §6).

**Fastest way to change both at once — the App Manifest.** api.slack.com/apps → **AI Chat Bot** → **Features → App Manifest**. Edit these two keys, then **Save Changes** (Slack re-verifies the events URL on save — watch for the green ✓):

```yaml
settings:
  event_subscriptions:
    request_url: https://sms.drshumard.com/webhooks/slack/events
  interactivity:
    request_url: https://sms.drshumard.com/webhooks/slack/interactivity
```

Prefer clicking through the UI? Sections 4 and 5 below are the same two URLs, one page each.

---

## 4. Slack app — Event Subscriptions

Console: https://api.slack.com/apps → **AI Chat Bot** → **Event Subscriptions**

| Setting | Value |
|---------|-------|
| **Enable Events** | On |
| **Request URL** | `<HOST>/webhooks/slack/events` |
| Subscribe to bot events | `message.channels`, `message.groups` |

Used for: operator replies inside an escalation thread getting routed back to the participant as SMS, and inbound mirroring.

> Slack will re-verify the URL whenever you change it (it sends a one-time `url_verification` POST). If verification fails, fix the host and click **Retry**.

---

## 5. Slack app — Interactivity & Shortcuts

Console: https://api.slack.com/apps → **AI Chat Bot** → **Interactivity & Shortcuts**

| Setting | Value |
|---------|-------|
| **Interactivity** | On |
| **Request URL** | `<HOST>/webhooks/slack/interactivity` |

Used for: the **Resolve / Resume / Pause / Opt out** buttons on escalation messages. If unset, clicking a button shows *"this app is not configured to handle interactive responses"*.

> Same signing secret verifies both Events and Interactivity — no separate config.

---

## 6. Slack app — OAuth & Permissions

Console: https://api.slack.com/apps → **AI Chat Bot** → **OAuth & Permissions**

| Setting | Value |
|---------|-------|
| **Redirect URLs** | (leave empty) |

This app is a single-workspace install — OAuth redirect URLs are only needed if you build a public "Add to Slack" install flow. Skip this section.

You will need to copy these from this page into the app's `/app/settings`:
- **Bot User OAuth Token** (`xoxb-…`) → setting: `slack_bot_token`
- **Signing Secret** (Basic Information page, not OAuth) → setting: `slack_signing_secret`

---

## 7. Cancellations webhook (call from your EHR / ops tool)

Whatever system you use to track cancellations sends a POST whenever someone cancels.

| Setting | Value |
|---------|-------|
| URL | `<HOST>/webhooks/cancellations` |
| Method | `POST` |
| Header | `x-admin-key: <ADMIN_KEY env value>` |
| Header | `Content-Type: application/json` |

Body — either form works:

```json
{ "email": "person@example.com" }
```

```json
{ "emails": ["a@example.com", "b@example.com"] }
```

Response:

```json
{
  "counts": { "paused": 1, "already_paused": 0, "not_found": 1, "error": 0 },
  "results": [
    { "email": "a@example.com", "status": "paused", "contact_id": "...", "prior_status": "active" },
    { "email": "b@example.com", "status": "not_found" }
  ]
}
```

What it does: looks each email up in the contacts table (case-insensitive), and if found, flips status to `paused` so the AI stops messaging them. Idempotent — already-paused contacts return `already_paused`, no double-action. Never opt-out automatically (operator can manually escalate to opt_out from the UI if needed).

## 8. Supabase pg_cron (optional — only if you use Postgres-side scheduling)

The commented block at the bottom of `migrations/001_init.sql` triggers `/jobs/send-due` from inside Supabase via `pg_net`. If you enable this:

| Setting | Value |
|---------|-------|
| `url` argument inside the `cron.schedule` SQL | `<HOST>/jobs/send-due` |
| `headers` argument | `jsonb_build_object('x-admin-key', '<your ADMIN_KEY env value>')` |

If you use the in-process `node-cron` (the default — `cron_expr` setting in `/app/settings`) or an external scheduler (Vercel Cron, Inngest, GitHub Actions), you can ignore this section.

---

## 9. App settings (`/app/settings`) — non-URL but usually env-specific

These live in Supabase, not in the file system, so they don't get redeployed when you ship code. Worth reviewing during a prod cutover:

| Setting | Notes |
|---------|-------|
| `slack_bot_token` | Different per Slack workspace if prod uses a separate workspace |
| `slack_channel_id` | Same |
| `slack_signing_secret` | Same |
| `slack_webhook_url` | Optional fallback. A real webhook URL looks like `https://hooks.slack.com/services/T…/B…/…` — NOT a URL on your own server |
| `escalation_keywords`, `escalation_fallback_reply`, `auto_pause_on_escalation` | Tune for prod traffic |
| `cron_expr` | Set to `off` if using external scheduler / pg_cron |

---

## Cutover checklist (copy this when deploying to a new host)

- [ ] Update `PUBLIC_BASE_URL` in `.env`
- [ ] (If using a separate Supabase) update `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` in `.env`
- [ ] Run all pending migrations (`migrations/001_init.sql` → `migrations/010_slack_thread_closed.sql`) on the prod Supabase
- [ ] Twilio: change inbound SMS webhook on the prod phone number
- [ ] GHL: update the enrollment webhook URL in the relevant workflow
- [ ] Slack — both Request URLs (fastest: edit the **App Manifest** once — see "Slack — the URLs at a glance"):
  - [ ] Event Subscriptions: change Request URL, confirm green ✓ Verified
  - [ ] Interactivity & Shortcuts: change Request URL
- [ ] Cancellations webhook: update the URL in your EHR/ops tool that sends cancellation emails
- [ ] (Optional) Supabase pg_cron: re-create the cron job pointing at the prod host
- [ ] Test end-to-end: enrol a contact via GHL → text the Twilio number → trigger an escalation keyword → verify Slack message appears with buttons → click a button → verify thread updates and contact status flips
