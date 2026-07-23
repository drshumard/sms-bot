# Deploying to Lightsail (sms.drshumard.com)

How this app runs in production and how to ship updates to it.

```
Internet ──HTTPS──▶ nginx (:443, Let's Encrypt)
                      │  reverse proxy, sets X-Forwarded-Proto
                      ▼
                    Node app (PM2, 127.0.0.1:3000)  ──▶  Supabase (external)
                                                     ──▶  Twilio / Anthropic / Slack
```

- **Host:** Amazon Lightsail (Ubuntu), domain `sms.drshumard.com` (DNS A record already points here).
- **Process manager:** PM2 — single instance (the in-process cron must not double-fire), restarts on boot.
- **TLS:** Let's Encrypt via certbot's nginx plugin, auto-renewing.
- **Database:** Supabase is external. Migrations are applied by hand in the Supabase SQL editor — **`deploy.sh` does not run them.**
- **Secrets:** live only in `/opt/ghl-sms-bot/.env` on the server. Never committed (`.gitignore`).

Two parts: **A. First-time setup** (once) and **B. Redeploying** (every push). Then **C. Operations**.

---

## A. First-time setup

Replace `ubuntu` below with your instance's default user if different (plain Ubuntu Lightsail = `ubuntu`; a Bitnami image = `bitnami`).

### A1. Open the firewall

Two layers — both must allow 80 and 443:

1. **Lightsail console** → your instance → **Networking** tab → under *IPv4 Firewall* add rules for **HTTP (80)** and **HTTPS (443)** if not present. (SSH/22 is open by default.) This is the one people forget — `ufw` alone is not enough on Lightsail.
2. If `ufw` is active on the box: `sudo ufw allow 'Nginx Full' && sudo ufw allow OpenSSH`.

### A2. SSH in

```bash
ssh ubuntu@sms.drshumard.com
```

### A3. Install system packages

```bash
# Node 20 (the app requires >=20)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# git, nginx, certbot
sudo apt-get update
sudo apt-get install -y git nginx certbot python3-certbot-nginx

# PM2 (global)
sudo npm install -g pm2

node -v   # expect v20.x
```

### A4. Get the code (with an unattended deploy key)

`deploy.sh` runs `git fetch` non-interactively, so set up a read-only SSH **deploy key** so pulls never prompt for a password.

```bash
# Generate a key dedicated to this server
ssh-keygen -t ed25519 -C "lightsail-sms-deploy" -f ~/.ssh/id_ed25519 -N ""
cat ~/.ssh/id_ed25519.pub
```

Copy that public key into GitHub → repo **drshumard/sms-bot** → **Settings → Deploy keys → Add deploy key** (read access is enough; no write needed). Then:

```bash
ssh -T git@github.com   # should greet you: "Hi drshumard/sms-bot! ..."

# Clone into /opt/ghl-sms-bot, owned by your user
sudo mkdir -p /opt/ghl-sms-bot
sudo chown -R "$USER":"$USER" /opt/ghl-sms-bot
git clone git@github.com:drshumard/sms-bot.git /opt/ghl-sms-bot
cd /opt/ghl-sms-bot
chmod +x deploy.sh
```

> Repo is public? You can skip the deploy key and clone over HTTPS instead:
> `git clone https://github.com/drshumard/sms-bot.git /opt/ghl-sms-bot`.

### A5. Create the production `.env`

`.env` is gitignored and does not come from the repo — you create it on the server. Easiest is to copy your working local `.env` up, then change two values. **From your laptop:**

```bash
scp .env ubuntu@sms.drshumard.com:/opt/ghl-sms-bot/.env
```

**Back on the server**, edit it (`nano /opt/ghl-sms-bot/.env`) and make sure these are set for production:

```ini
NODE_ENV=production
PORT=3000
PUBLIC_BASE_URL=https://sms.drshumard.com
```

> **Why `NODE_ENV=production` matters:** it turns on Twilio request-signature enforcement (the app rejects forged `/webhooks/twilio/sms` calls). Without it the webhook is unauthenticated. `PUBLIC_BASE_URL` must be the exact https host because the signature is checked against that URL. (`STRICT_TWILIO_SIG=true` forces the same check regardless of `NODE_ENV`.)

Lock it down:

```bash
chmod 600 /opt/ghl-sms-bot/.env
```

Everything else (Supabase, Twilio, Anthropic, Clerk keys, `ADMIN_KEY`, `GHL_WEBHOOK_SECRET`, `PROGRAM_CONTEXT`, ...) carries over from your local `.env` unchanged unless you're using a separate prod Supabase project (then update `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`). See `URLS.md`.

> Clerk note: production keys differ from dev. In the Clerk dashboard create/promote a **production instance**, add your domain (`sms.drshumard.com`), set the DNS records Clerk gives you so the session cookie is shared between the Account Portal and the app, then use the production `CLERK_PUBLISHABLE_KEY` / `CLERK_SECRET_KEY` / `CLERK_SIGN_IN_URL` here.

### A6. First install + start under PM2

```bash
cd /opt/ghl-sms-bot
npm ci --omit=dev
pm2 start ecosystem.config.js
pm2 save

# Make PM2 (and the app) come back after a reboot:
pm2 startup
#   ^ this prints a `sudo env PATH=... pm2 startup systemd -u ubuntu --hp ...`
#     line. Copy/paste and run that exact line, then:
pm2 save
```

Confirm it's up locally:

```bash
curl -s localhost:3000/healthz    # {"service":"ok","db":"ok"}
pm2 status
```

### A7. nginx site (HTTP first)

```bash
sudo cp /opt/ghl-sms-bot/deploy/nginx/sms.drshumard.com.conf \
        /etc/nginx/sites-available/sms.drshumard.com
sudo ln -sf /etc/nginx/sites-available/sms.drshumard.com \
            /etc/nginx/sites-enabled/sms.drshumard.com
sudo rm -f /etc/nginx/sites-enabled/default   # drop nginx's welcome page (optional)

sudo nginx -t                # config OK?
sudo systemctl reload nginx
```

Check over plain HTTP (works before TLS):

```bash
curl -s http://sms.drshumard.com/healthz
```

### A8. SSL with certbot

```bash
sudo certbot --nginx -d sms.drshumard.com \
  --redirect -m ai@drshumard.com --agree-tos --no-eff-email
```

certbot obtains the certificate and **rewrites** the nginx file to add the `:443` server block plus an HTTP→HTTPS redirect. Verify auto-renewal (certbot installs a systemd timer):

```bash
sudo certbot renew --dry-run
```

Now:

```bash
curl -s https://sms.drshumard.com/healthz    # {"service":"ok","db":"ok"}
```

### A9. Point the webhooks at the new host

All external URLs (Twilio, GHL, **Slack ×2**, cancellations, optional pg_cron) move to `https://sms.drshumard.com`. Follow **`URLS.md`** — its production host is already set to this domain, and the "Slack — the URLs at a glance" section there is the fastest way to update both Slack URLs at once.

### A10. End-to-end smoke test

- `https://sms.drshumard.com/app` → redirects to Clerk sign-in, then back into the admin UI.
- Enroll a test contact via the GHL webhook → it appears in the UI.
- Text the Twilio number → reply logs in the conversation.
- Trigger an escalation keyword → Slack message with buttons appears → click one → thread + contact status update.

---

## B. Redeploying (every push)

The whole loop after you push code:

```bash
# on your laptop
git push

# then run the deploy on the server
ssh ubuntu@sms.drshumard.com 'cd /opt/ghl-sms-bot && ./deploy.sh'
```

`deploy.sh` fast-forwards to `origin`, runs `npm ci --omit=dev` only when the lockfile changed, `pm2 reload`s the app with zero downtime, and health-checks it — exiting non-zero (and printing recent logs) if the new build is unhealthy.

Make it one command by adding an alias on your laptop (`~/.zshrc`):

```bash
alias deploy-sms='git push && ssh ubuntu@sms.drshumard.com "cd /opt/ghl-sms-bot && ./deploy.sh"'
```

> Edited `.env` on the server? It only takes effect on reload — run `./deploy.sh` again, or `pm2 reload ghl-sms-bot`.
>
> Added a DB migration? Apply it yourself in the Supabase SQL editor — `deploy.sh` won't.

---

## C. Operations & troubleshooting

```bash
pm2 status                          # is it running?
pm2 logs ghl-sms-bot --lines 100    # app logs (stdout/stderr)
pm2 reload ghl-sms-bot              # zero-downtime restart
pm2 restart ghl-sms-bot             # hard restart
sudo tail -f /var/log/nginx/error.log
```

| Symptom | Likely cause / fix |
|---------|--------------------|
| **502 Bad Gateway** | App not running. `pm2 status`, `pm2 logs ghl-sms-bot`. Restart with `pm2 restart ghl-sms-bot`. |
| **504 Gateway Timeout** | A request ran longer than nginx's `proxy_read_timeout` (120s). Check `pm2 logs` for a slow/hung Claude or Twilio call. |
| **`/healthz` returns 503** | `db: fail` — Supabase unreachable or `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` wrong in `.env`. The app process is fine; the DB isn't. |
| **App won't start** | `pm2 logs ghl-sms-bot`. Usually a missing/invalid `.env` value, or `node -v` < 20. |
| **Site unreachable but app is up** | Lightsail firewall: open **80/443** in the console *Networking* tab (A1) — `ufw` alone won't open the cloud firewall. |
| **Cert didn't renew** | `sudo certbot renew --dry-run`; check the timer: `systemctl list-timers | grep certbot`. |
| **Twilio webhook 403** | Signature mismatch — `PUBLIC_BASE_URL` must exactly equal the URL set in the Twilio console (`https://sms.drshumard.com/webhooks/twilio/sms`), and `NODE_ENV=production`. |
| **Deps look stale / broken** | Force a clean install: `cd /opt/ghl-sms-bot && rm -rf node_modules && ./deploy.sh`. |

### File reference

| File | Role |
|------|------|
| `deploy.sh` | Idempotent redeploy: pull → install (if changed) → `pm2 reload` → health check. Run on the server. |
| `ecosystem.config.js` | PM2 process definition. Single instance / fork mode on purpose (the in-process cron would double-fire under cluster mode). |
| `deploy/nginx/sms.drshumard.com.conf` | nginx reverse-proxy site. HTTP-only until certbot upgrades it to TLS. |
| `.env` | Server-only secrets + `NODE_ENV` / `PORT` / `PUBLIC_BASE_URL`. Never committed. |
| `URLS.md` | Every external URL to point at this host. |
