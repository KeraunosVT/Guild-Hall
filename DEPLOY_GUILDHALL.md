# Guild Hall — Fresh Deployment Runbook (guild-hall.gg)

Everything from zero: new GitHub repo, new Discord application, new Supabase
project, new droplet, new domain. Nothing from the TNL Stats era is reused.
One $12/mo DigitalOcean droplet, app as a systemd service behind Caddy
(automatic HTTPS). Budget ~90 minutes end to end.

Replace throughout: `github.com/KeraunosVT/guild-hall` with your repo,
`YOUR_DROPLET_IP` with the IP from step 4.

---

## 0. The codebase, renamed and pushed

In your local working copy (the one with the Path A overlay applied):

1. `package.json` × 3 (root, backend, frontend): `"name"` → `guild-hall`,
   `guild-hall-backend`, `guild-hall-frontend`.
2. `README.md` / `SETUP.md`: retitle to Guild Hall; URLs → guild-hall.gg.
3. `frontend/index.html`: `<title>Guild Hall</title>`.
4. `shared/guild.json`: YOUR guild's identity — in-game tag exactly as it
   appears on scoreboards, aliases, timezone, dayStart. (The app is Guild
   Hall; the guild is whatever yours is called. These never mix.)
5. `frontend/src/guild.js`: your motto/creed; `frontend/public/sigil.svg`:
   your emblem.

New GitHub repo (create it EMPTY — no README/license checkboxes), then:

```powershell
git remote set-url origin https://github.com/KeraunosVT/guild-hall.git
git add -A && git commit -m "Guild Hall"
git push -u origin main
```

Settings → check **Template repository** whenever you're ready for other
guilds to copy it.

## 1. New Discord application

[Discord Developer Portal](https://discord.com/developers/applications) →
New Application → **Guild Hall**.

1. **OAuth2:** copy Client ID + Client Secret. Add BOTH redirects now:
   - `https://guild-hall.gg/api/auth/discord/callback`
   - `http://localhost:3000/api/auth/discord/callback`
2. **Bot:** Reset Token → copy. Enable **Server Members Intent**.
3. **Invite:**
   `https://discord.com/oauth2/authorize?client_id=CLIENT_ID&scope=bot+applications.commands&permissions=52224`
4. Collect IDs (Discord Developer Mode on; right-click → Copy ID):
   server ID, admin role(s), allowed/member role(s), and the roster / LOA /
   announce channel IDs.

## 2. New Supabase project

1. [supabase.com](https://supabase.com) → New project (Pro tier if this is
   the real home — no pausing, daily backups; free tier is fine to rehearse).
2. Project Settings → API: copy **Project URL** and the **service_role
   secret** key (not anon/publishable).
3. SQL Editor → run every file in `migrations/` **in numeric order**,
   `000_baseline.sql` first, then 001 → 011. The baseline creates all
   tables, the four SQL functions, the public `assets` storage bucket, RLS,
   and — after the fix we shipped — the service_role grants, so the
   permission-denied saga cannot recur however the SQL is executed.
4. Sanity check from your PC (should return `[]`, not an error):

```powershell
curl.exe "https://YOUR_PROJECT.supabase.co/rest/v1/player_identities?select=id&limit=1" -H "apikey: SERVICE_KEY" -H "Authorization: Bearer SERVICE_KEY"
```

## 3. Domain

Register `guild-hall.gg` (confirm the RENEWAL price at checkout). Leave DNS
unpointed until step 8.

## 4. Droplet

DigitalOcean → Create → Droplet: **Ubuntu 24.04 LTS**, Basic **$12/mo
(2 GB)**, region nearest your members, **SSH key** auth, monitoring on.
Note the IP, then `ssh root@YOUR_DROPLET_IP`.

## 5. Base setup (as root, once)

```bash
# Deploy user
adduser --disabled-password --gecos "" deploy
usermod -aG sudo deploy
rsync -a ~/.ssh /home/deploy/ && chown -R deploy:deploy /home/deploy/.ssh
echo "deploy ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/deploy

# Firewall
ufw allow OpenSSH && ufw allow 80 && ufw allow 443 && ufw --force enable

# Automatic security updates
apt-get update && apt-get install -y unattended-upgrades
dpkg-reconfigure -f noninteractive unattended-upgrades

# Swap: headroom for the Vite build
fallocate -l 2G /swapfile && chmod 600 /swapfile
mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab

# Node 22, git, Caddy
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs git caddy

# Lock down SSH
sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
systemctl restart ssh
```

Log out; reconnect as `ssh deploy@YOUR_DROPLET_IP`.

## 6. Code + environment

```bash
sudo mkdir -p /srv/guild-hall && sudo chown deploy:deploy /srv/guild-hall
git clone https://github.com/KeraunosVT/guild-hall.git /srv/guild-hall
cd /srv/guild-hall
nano backend/.env
chmod 600 backend/.env
```

`backend/.env` — every value fresh, from steps 1–2:

```
# Discord application (step 1)
DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=
DISCORD_REDIRECT_URI=https://guild-hall.gg/api/auth/discord/callback
DISCORD_GUILD_ID=
DISCORD_BOT_TOKEN=
DISCORD_ADMIN_ROLE_IDS=
DISCORD_ALLOWED_ROLE_IDS=
DISCORD_MEMBER_ROLE_IDS=
DISCORD_ROSTER_CHANNEL_ID=
DISCORD_LOA_CHANNEL_ID=
DISCORD_ANNOUNCE_CHANNEL_ID=

# Supabase (step 2)
SUPABASE_URL=
SUPABASE_SERVICE_KEY=

# Session — generate on the droplet: openssl rand -hex 32
JWT_SECRET=

# Guild Hall staff — who operates the PLATFORM, not any one guild.
# Gates editing on the public threat board (/threat-board), which belongs to no
# tenant. Env-only on purpose: no guild's admin page can grant it. Leave all
# three empty and the board is read-only for everyone — which is what a 403 on
# every edit means. The bot must be in the HQ server for the role check to work.
GUILD_HALL_STAFF_GUILD_ID=
GUILD_HALL_STAFF_ROLE_ID=
# Optional escape hatch: Discord user ids that are always staff, comma
# separated. Needs no bot, and still works when Discord is unreachable.
GUILD_HALL_STAFF_IDS=

# Gemini — aistudio.google.com/apikey
GEMINI_API_KEY=

APP_URL=https://guild-hall.gg
NODE_ENV=production
PORT=3000
```

Build:

```bash
npm ci                           # postinstall installs backend + frontend and builds the frontend
ls frontend/dist/index.html      # must exist
```

## 7. Service + reverse proxy

```bash
sudo tee /etc/systemd/system/guildhall.service > /dev/null << 'EOF'
[Unit]
Description=Guild Hall
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=deploy
WorkingDirectory=/srv/guild-hall/backend
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now guildhall
curl -s localhost:3000/api/health          # {"status":"ok"}
journalctl -u guildhall -n 20 --no-pager   # ✅ Supabase … ✅ Discord gateway connected
```

```bash
sudo tee /etc/caddy/Caddyfile > /dev/null << 'EOF'
guild-hall.gg {
    reverse_proxy localhost:3000
    encode gzip
}
www.guild-hall.gg {
    redir https://guild-hall.gg{uri} permanent
}
EOF
sudo systemctl reload caddy
```

## 8. DNS + first login

Point `guild-hall.gg` (and `www`) A records at YOUR_DROPLET_IP. Watch
`journalctl -u caddy -f` — certificates issue within a minute of propagation.

Then the checklist that proves the whole stack:

1. https://guild-hall.gg loads with a valid padlock.
2. **Log in with Discord** — the consent screen says Guild Hall.
3. Admin section visible in the sidebar (you hold an admin role).
4. Admin → Event Schedule: add your recurring events first — LOA and
   attendance key off this.
5. Admin → Upload Match: feed it a scoreboard screenshot end-to-end
   (exercises multer → Gemini with the legend → save_match → stats pages).
6. Run a slash command in Discord; check a roster post lands in its channel.

Fresh database means empty pages everywhere until data flows — that's
correct, not broken.

## 9. Deploy script + aftercare

```bash
tee /srv/guild-hall/deploy.sh > /dev/null << 'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd /srv/guild-hall
git pull
# npm ci, not npm install: it installs exactly what the lockfiles say and never
# rewrites them, so the next git pull can't fail on "local changes".
npm ci
sudo systemctl restart guildhall
sleep 2
curl -sf localhost:3000/api/health && echo " ✓ deployed"
EOF
chmod +x /srv/guild-hall/deploy.sh
```

Future updates: commit+sync in VS Code →
`ssh deploy@guild-hall.gg '/srv/guild-hall/deploy.sh'`

- **Uptime:** UptimeRobot (free) → `https://guild-hall.gg/api/health` →
  alert to a Discord webhook in your officer channel.
- **Secrets:** keep the filled `backend/.env` in a password manager — it's
  the only thing on the droplet that isn't reproducible from repo + runbook.
- **Data:** lives in Supabase (Pro = daily backups). The droplet is
  disposable by design: worst case, re-run steps 4–8 on a new one.
- **Old world:** whenever convenient, delete the Hostinger app, the old
  Discord application, the old Supabase project, and let tnlstats.com lapse
  — nothing references them.

## 10. Wargame fills at merc.guild-hall.gg

The fill pool is the same app on a second host — no new service, no new port.

1. **Database:** SQL Editor → run `migrations/saas_009_wargame_fills.sql`
   (after saas_008), then `saas_010_fill_staff_moderation.sql` and
   `saas_012_fill_claim_leader_limit.sql`. Run them on the test project too.
2. **DNS (Namecheap → Advanced DNS):** add an **A Record**, host `merc`,
   value YOUR_DROPLET_IP.
3. **Discord Developer Portal → the Guild Hall application → OAuth2 →
   Redirects:** add `https://merc.guild-hall.gg/api/auth/discord/callback`
   next to the existing one.
4. **Droplet:** add to `backend/.env`, then `sudo systemctl restart guildhall`:

```bash
MERC_ORIGIN=https://merc.guild-hall.gg
# Where new leader claims are posted for staff. The bot must be able to see
# and send in this channel.
FILLS_STAFF_CHANNEL_ID=1554311024004571287
```

5. **Caddy:** add a block to `/etc/caddy/Caddyfile` — same port as the main
   site — then `sudo systemctl reload caddy`:

```
merc.guild-hall.gg {
    reverse_proxy localhost:3000
    encode gzip
}
```

Check: https://merc.guild-hall.gg shows the fill pool's front page, and
signing in with a Discord account that is in **no** Guild Hall guild lands on
"List yourself as a fill" rather than an access error.

Sessions stay per host on purpose: signing in on merc doesn't sign you in on
guild-hall.gg. Never set a `Domain=.guild-hall.gg` cookie — it would also be
sent to tourney.guild-hall.gg, which is a different app.

## 11. Paid self-serve onboarding (Paddle)

Guilds add themselves at `/setup`, but only after paying. The flow:
1. Sign in with Discord.
2. Paddle checkout.
3. Add the bot to a server they hold Manage Server in.
4. Fill in the basics.

Guilds created with `scripts/onboardGuild.js` are comped: they have no subscription and are never billed or suspended.

Do every step on **sandbox** first. Only switch `PADDLE_ENV` to `production` after a full sandbox run.

1. **Database:** SQL Editor → run `migrations/saas_014_billing_onboarding.sql` (after saas_013). Run it on the test project too.
2. **Paddle account:** sign up at [paddle.com](https://www.paddle.com). A live account has to be approved by Paddle before it can sell, so apply early. For testing, use [sandbox-vendors.paddle.com](https://sandbox-vendors.paddle.com).
3. **Paddle → Catalog:** create a product "Guild Hall", with one **monthly** price. Set its **trial period** (7 days, payment method required — the site reads the length from here). Copy the price id (`pri_…`).
4. **Paddle → Developer tools → Authentication:**
   - Create an **API key** with `price.read` and `customer_portal_session.write`.
   - Create a **client-side token** (`test_…` on sandbox, `live_…` on production).
5. **Paddle → Developer tools → Notifications:**
   - New destination: URL `https://guild-hall.gg/api/billing/webhook`.
   - Events: every `subscription.*` event.
   - Copy the destination's **secret key**.
6. **Paddle → Checkout settings:** add `guild-hall.gg` as an approved domain, and set the default payment link to `https://guild-hall.gg/setup`.
7. **Discord Developer Portal → the Guild Hall application → OAuth2 → Redirects:** add `https://guild-hall.gg/api/onboard/callback` next to the existing login redirect.
8. **Droplet:** add the settings below to `backend/.env`, then run `sudo systemctl restart guildhall`:

```bash
PADDLE_ENV=sandbox            # exactly "production" to charge real cards
PADDLE_API_KEY=
PADDLE_CLIENT_TOKEN=
PADDLE_PRICE_ID=
PADDLE_WEBHOOK_SECRET=
BILLING_GRACE_DAYS=7
# New guilds are announced here (falls back to FILLS_STAFF_CHANNEL_ID).
ONBOARDING_STAFF_CHANNEL_ID=
# While testing on sandbox: ONLY these Discord user ids can add a guild.
# Without it, anyone with Paddle's public test card could create a real guild.
ONBOARDING_ALLOWED_USERS=<your Discord user id>
```

**Going live:**
1. Switch the Paddle settings to the production values, with `PADDLE_ENV=production`.
2. **Delete `ONBOARDING_ALLOWED_USERS`.**
3. Restart.

Leave the allowlist in place until both are done.

**Check:**
- The landing page shows the price.
- `/setup` walks through sign-in → checkout (sandbox test card `4242 4242 4242 4242`) → add the bot → basics, and you land in the new guild as an officer.
- The guild's Settings page shows **Billing: Free trial**, and **Manage billing** opens Paddle's portal.

**Monitoring:** point an UptimeRobot monitor at `https://guild-hall.gg/api/billing/status`, every 5 minutes. It returns 503 whenever Paddle's API can't be reached, for example after an expired or revoked API key. Don't monitor `/api/onboard/plan` for this. That endpoint deliberately stays up during a Paddle outage (it serves the last known price), so a broken key still lets people sign up, but a monitor on it would never alert.

**If payment lapses:**
- The guild keeps working for `BILLING_GRACE_DAYS` and officers see a banner.
- After that, a sweep (every 10 minutes) sets `status = 'suspended'` and `suspended_reason = 'billing'`.
- Paying again restores it automatically.
- To suspend a guild yourself, set `suspended_reason = 'staff'`. A payment never lifts that.

## 12. Locking the anon key out (saas_017)

The browser never talks to Supabase. Every query goes through the backend with the service key, so the public **anon** key should reach nothing. `saas_017_lock_down_anon.sql` makes sure of it: RLS on every table, no table or function privileges for `anon` or `authenticated`, and the same for anything created later.

1. **Database:** SQL Editor → paste and run `migrations/saas_017_lock_down_anon.sql` (after saas_016), as one script. Run it on the test project too. It is safe to run with the app live: it removes nothing the app uses, and the app only uses the service key.
2. It checks itself at the end. Success prints `saas_017: every table has RLS, anon/authenticated reach nothing, service_role can call everything`. If anything is still open it raises `saas_017 did not take — nothing applied`, lists what, and rolls the whole script back.
3. **Confirm from outside** with the anon key (Project Settings → API). Both must be refused (401/403 with `permission denied`), not answered:

```powershell
curl.exe "https://YOUR_PROJECT.supabase.co/rest/v1/guilds?select=id&limit=1" -H "apikey: ANON_KEY" -H "Authorization: Bearer ANON_KEY"
curl.exe -X POST "https://YOUR_PROJECT.supabase.co/rest/v1/rpc/get_stats_summary" -H "apikey: ANON_KEY" -H "Authorization: Bearer ANON_KEY" -H "Content-Type: application/json" -d '{\"p_guild_id\":\"00000000-0000-4000-8000-000000000000\",\"p_guild_names\":[]}'
```

The second one matters most. Before saas_017, every function was callable with the anon key; only the missing table privileges stopped a call from doing anything. It uses a read-only function and a guild id that can't exist, so it changes nothing even if the lockdown didn't take.

## Troubleshooting

| Symptom | Check |
|---|---|
| Site down | `systemctl status guildhall` → `journalctl -u guildhall -n 50` |
| Build OOM | `free -h` (swap on?); fallback: build locally, commit `frontend/dist` |
| No HTTPS | `journalctl -u caddy -n 50`; DNS not propagated / port 80 blocked |
| `?auth=error` on login | Redirect URI mismatch: portal ↔ `.env` ↔ actual URL |
| `?auth=not_member` | Bot invited? `DISCORD_GUILD_ID` right? You're in that server? |
| Slash commands missing | Invite included `applications.commands`? Gateway log shows registration? |
| permission denied for table … | Baseline grants ran? (They're in `000_baseline.sql` now — re-run its Grants block) |
| Could not find function … without parameters | Deployed code is pre-Path-A — confirm `p_guild_names` exists in `backend/server.js` on the droplet |
| Threat board 403 on every edit | `GUILD_HALL_STAFF_*` missing from the droplet's `backend/.env` — they are not in the repo, so a `git pull` never adds them. Then `systemctl restart guildhall`, and sign out/in: `staff` is stamped into the session at login |
