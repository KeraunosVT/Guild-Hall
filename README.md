# Gear Gap — Guild Hall

A guild-management web app for *Throne & Liberty* guilds, built around Discord: members log in with Discord OAuth, officers run the "war table" (attendance, loot council, rosters), and a companion Discord bot handles slash commands, timers, and announcements.

One deployment serves **many guilds**. Each Discord server is a tenant row in the `guilds` table carrying its own name, tag, timezone, roles and channels, and every query is scoped to it — there is no shared "the guild" anywhere in the code. Officers change their own settings in-app on the Guild Settings page; a new tenant is created with `backend/scripts/onboardGuild.js`. See [Configuration](#configuration).

## Features

**For members**
- **Roster & War Record** — every member's all-time PvP stats, drill into a player's match history
- **Loot Wishlist** — pick items you want per build (PvP / PvE / Second Build); see live demand
- **Archboss Shards** — link the archboss and Heroic weapons, armor and accessories you're working toward, each with how many of its shard you still need (90 per archboss weapon, 60 per Heroic weapon, 30 per Heroic armor piece or accessory); view by member or by weapon, and loot officers can rank weapons and set who goes first. A Priority tab gives loot officers one combined give-out list (with each member's attendance and recent loot beside them, and "still needs N" confirmations) that they can post to a Discord channel
- **Gear Level** — upload an in-game Equipment Level screenshot, parsed automatically (Gemini)
- **My Classes** — rank up to 3 classes per mode so officers can plan parties around your build
- **Leave of Absence** — submit LOA for a single event, a date range, or recurring days (pick more than one at once); optionally scope any of these to a time window (e.g. "I can make the 6pm event but I'm out after that," or "out 7–8pm, back after") — also via `/loa` in Discord. **One night off a recurring LOA:** on the board, the X on one night of a standing "out every Tuesday" removes just that night (`DELETE /api/loa/:id/occurrences/:date`, stored as `skip_dates` on the entry, migration `saas_018`); it used to cancel every Tuesday, with nothing to undo it. Ending the whole rule is a separate button that asks first. Removed nights are listed under the member's recurring row and in My LOAs, where one click puts them back, and they're never pruned — a finished night keeps saying who was there. **One-off events:** the Single event picker lists that night's one-off events after the weekly ones, and an LOA for one is filed against the signup itself (`loa_entries.signup_id`, migration `saas_019`). It covers that one-off alone: out for the 8pm raid no longer reads as out for a 6pm one-off the same night — which used to excuse the member from its reminder and show them as away on its signup. The rule is `loaInScope` in `backend/loa.js`, mirrored in `frontend/src/timeUtils.js` for the Event Calendar. **Times on your own clock:** an LOA's start and end times are typed on the member's clock and stored on the guild's — someone in Chicago types "8pm" for an Eastern guild and it's filed as 9pm ET. The LOA form has a "Times are in" picker (defaulting to the zone picked in Settings, else the browser's) and previews the guild time under each box; `/loa` takes an optional `timezone` option, remembered once given, and otherwise uses the zone the website saved for that member (`member_timezones`, migration `saas_020` — one row per person, not per guild, since a timezone belongs to the person). The night's date decides daylight saving; a recurring LOA uses the next night it applies to. The LOA channel post and the site label times with the guild's own zone — they used to say "ET" whatever the guild's timezone was. `localToGuildTime` and friends exist in `backend/loa.js` and `frontend/src/timeUtils.js`, held together per guild by the conformance test
- **Signups** — say you're coming to a given night, from the website or from the buttons on the Discord post. Opt-in only: a signup means *I'm coming*, and there is no way to record "not coming" — that stays LOA's job, so the two records can never disagree. Optional capacity with a waitlist that promotes itself the moment someone withdraws
- **Event Calendar** — the week ahead as an agenda: every night in order, every event under it, and **I'm in** next to each one. Every recurring event appears on the nights it falls on, and **signing up for one nobody has opened yet opens it** — the schedule already says the night is happening, so answering it needs no second act of permission. That happens quietly: no Discord post and no ping, because one member tapping a row three weeks out shouldn't make forty phones buzz (officers see the night on the Signups page and Repost it there when they want it announced). After-midnight events are listed under the night they belong to, not the calendar day they start on. Anything you've already filed an LOA for is marked as such, including the awkward case where you're signed up *and* away: both are shown, neither is silently cancelled. It only looks forward — about a month, the same ceiling recurring signups open within — since what already happened is on **My Attendance**

**For officers**
- **Attendance** — one row across the top logs a night: the attendance voice channel is set once in Guild Settings and snapped from there, so the only per-night choices are the event, its date and the party fielded. Also runnable straight from Discord via `/attendance`. Below it, every member's attendance rate over the last week, fortnight or 30 days, with the past events in that same window listed beside it — one filter governs both, so the rate and the events explaining it can never disagree
- **The night itself** — every logged event gets its own page: one row per member with their role and class, a single status (*attended*, *pending approval*, *no-show (signed up)*, *LOA*), when they signed up and when the record last changed. Anyone who never answered at all is listed separately underneath. Sortable, paginated, and selectable so officers can approve, add or remove people in bulk. A **Details** tab carries the night's numbers and a **Parties** tab the frozen copy of the party it fielded — editing a saved roster later can't rewrite what a past night says it ran with. Member-visible with the officer controls gated inline; the free text behind an absence stays officer-only
- **Late attendance** — a member the snapshot missed can ask to be added, from the website or `/attendance-late`, for 24 hours after attendance was taken. An officer approves or denies it; nobody writes their own attendance. Denials stay on the record, because "did anyone actually look at this" is a question worth being able to answer. Past that window the member is told to ask an officer, and the officer does it directly: on the event page, tick anyone — including the *No Reply* table underneath — and **Mark attended**. That has no deadline, since it is an officer correcting a record they already own rather than approving a claim they can no longer check
- **Loot Council** — see wishlist demand, award items, track Lucent and archboss-shard grants per member
- **Parties** — drag-and-drop party builder with roles, saved rosters, posts directly to Discord. Each roster is saved against the date/event it's for, so reopening it re-checks LOA for that occasion and reports what changed since — who has filed since you built it, and who's since cancelled. The posted image lists who's on leave underneath the parties, so members can see they were accounted for
- **Signups** — open a night for signups and post it to Discord with an optional role @-mention; set a capacity, add someone who asked in voice chat, and DM a reminder to exactly the people who have neither signed up nor filed an LOA. Feeds the party builder (seed parties straight from who's coming) and the attendance breakdown (a *signed up, didn't show* bucket)
- **Recurring signups** — a scheduled event can open and post its own signups a set number of days before every occurrence, carrying the capacity, reminder lead and ping role held on the schedule. Nobody has to remember, and no night gets opened twice however many processes are running. Deleting one that has opened is final: a cancelled night stays cancelled rather than reappearing minutes later
- **Gear Levels / Merge Names** — guild-wide gear-level leaderboard; reconcile OCR-misread in-game names to the right player
- **Guild Settings** — house name, past in-game names, timezone, guild-night rollover, and every Discord role and channel, editable in-app. Every change is audited, and the two changes that could lock the guild out of its own hall are refused rather than confirmed
- **Admin** — match/screenshot ingestion, member role management, event schedule management, per-capability permission grants

**Discord bot**
- `/elitetimer`, `/elitetimers` — report and check elite boss respawn timers
- `/elitetimers` — the respawn board, **with a button per boss**. Tapping one reports it killed *just now* and redraws the board in place; green means the window is open, grey means the timer is still running. Tapping a grey one asks to confirm first, because a report overwrites the stored timer and a button is much easier to misclick than a typed command. `/elitetimer` is still the way to report a kill that happened earlier. The buttons carry everything they need in their `customId`, so a board left in a channel keeps working after a redeploy — and none of them carry a guild: which guild's timer a tap writes comes from the server it was pressed in, resolved before the button is handled
- `/loa` — submit or cancel leave of absence from Discord
- `/attendance` — snap the caller's voice channel and log attendance for a scheduled event
- `/announce` — post a timed announcement (e.g. "get into CTA Comms") with a timestamp that renders in each viewer's own timezone
- **Signup buttons** — not a command: signup posts carry *I'm in* / *Withdraw* / *Who's coming?* / *LOA*. Everything needed to act on a click is in the button itself, so posts stay live across restarts and deploys. **LOA** opens a pop-up asking only for the reason — the post already says which event and night — and files an LOA for that event: against the weekly event for one of its nights, against the signup itself for a one-off. It's announced like a `/loa` filing, and the member is then taken off the signup if they were on it — after the LOA has saved, so a failure can't leave them neither signed up nor on LOA. One already on file for that event is pointed out instead of duplicated. It used to reply with a link to the website. The full member-facing reference is served at `/commands`

## Tech stack

- **Frontend**: React + Vite, React Router, Tailwind CSS
- **Backend**: Node.js + Express, `discord.js` (bot/gateway), Discord OAuth2 (login)
- **Database**: Supabase (Postgres)
- **AI**: Google Gemini — parses screenshot uploads (match scoreboards, gear level windows)

Backend and frontend deploy as a single process: `server.js` serves the built frontend (`frontend/dist`) statically alongside the `/api` routes, so there's one server to run.

## Project structure

```
backend/     Express API, Discord bot/gateway, Supabase access
  admin/     The officer API (/api/admin), one file per feature; admin.js
             builds the shared services and registers each file's routes
frontend/    React app (Vite)
shared/      Game-data JSON shared by both (shards, weapons, elite boss locations, etc.)
migrations/  SQL, run by hand in the Supabase editor. 000–012 are the original
             single-tenant schema; the multi-tenant line starts at saas_000_baseline.sql
```

## Local development

Requires Node 18+ and a Supabase project (Postgres).

```bash
# from the repo root
npm install        # installs backend + frontend deps, builds the frontend once

# then, for active development with hot reload:
cd backend && npm start      # API on :3000
cd frontend && npm run dev   # Vite dev server on :5173
```

The Vite dev server proxies `/api` to the backend on `:3000` (see `frontend/vite.config.js`), so no CORS configuration is needed for local development — the browser only ever talks to `:5173`. `CORS_ORIGINS` exists only for the unusual case of a trusted separate origin calling the API directly.

## Tests

```bash
npm test       # from the repo root (runs backend/test/run.js)
npm run lint   # ESLint over backend and frontend (eslint.config.js)
```

[CI](.github/workflows/ci.yml) runs the same install a deploy does (`npm ci`, which builds the frontend), then lint and the tests, on every pull request and every push to `main`. It has no database, so it runs the static audit and the stubbed suites and skips the rest — **run the full suite locally against `TEST_SUPABASE_URL` before shipping anything that touches routes or queries.** [Dependabot](.github/dependabot.yml) opens weekly dependency PRs for CI to test.

The suites run cheapest first, stopping at the first failure. The first is static and needs no database, so a structural mistake is reported in about a second. The main ones:

- **leak audit** — reads the source, not the runtime: every Supabase query is scoped by guild or explicitly allow-listed, every module-level cache is keyed by guild, every `onConflict` target includes `guild_id`, and no per-guild config is read from the environment. It walks every folder under `backend/` except `test/`, `scripts/`, `assets/` and `node_modules/`, so a new folder is audited by default
- **paged reads**, **name matching**, **guild-night conformance** — no database, and each pins a rule whose failure is a plausible wrong number rather than an error: reading past PostgREST's row cap (below), one member's many scoreboard spellings counting as one player everywhere, and the guild-night rule agreeing between `backend/loa.js` and `frontend/src/timeUtils.js` for every guild's timezone and rollover, across a guild switch
- **login flow** — OAuth, the session cookie, and which guilds a session may touch
- **bot isolation** — the real interaction handler against the real database with a fake Discord client. No gateway connection, no bot token, no message ever sent
- **API isolation** — two tenants with *deliberately colliding* data, sweeping every route and then pointing guild A's officer at guild B's row ids
- **signup semantics** — correctness within one guild rather than isolation between two: capacity, waitlist order, and the races the signup Postgres functions exist to serialise, driven concurrently against a real database. Also the recurring half, where every failure is silent and points the same way — a night that never opens is one nobody signs up for: the horizon, the guild-night rollover for after-midnight events, two sweeps racing, and the ledger that stops a deleted occurrence being resurrected
- **late attendance semantics** — the same shape of question for late requests: both sides of the 24-hour boundary, two officers approving the same request at once producing one attendance row and one refusal, and a request belonging to whoever filed it. Every one of these fails silently when it's wrong, which is why it gets a suite

Set `TEST_SUPABASE_URL` / `TEST_SUPABASE_SERVICE_KEY` to point the database-backed suites at a scratch project. The harness refuses to run against a database that already holds real guild data.

### Reading a table that grows

Use [`fetchAll`](backend/pagedRead.js) for any read of a table with no natural bound — attendance, LOAs, awards, match rows — and for set-returning RPCs too. PostgREST caps a response at `max-rows` (1,000 by default) and returns the truncated set **with no error**, so the read starts silently wrong the day the table crosses that line. It bites the largest, longest-running guilds first.

- Build the query from the guild-scoped client inside the factory, so every page carries the guild filter.
- **Order by something unique**, or add `id` as a final tiebreaker. Range paging over an ordering with ties can skip or repeat rows between requests; sorting in JS afterwards doesn't help.
- **Never stop on a short page.** `fetchAll` stops only on an empty one, so a server cap below the page size can't truncate it.

### Security

- **What the browser may run** — [`backend/securityHeaders.js`](backend/securityHeaders.js). No inline script anywhere except the inline scripts in `landing.html` and `commands.html`, which are allowed by hash. The hashes are computed from the files at boot, so editing those scripts needs no change there. Images may come from any HTTPS host. No other site may frame the hall. If something stops loading after a change, the browser console names the directive that blocked it, and that file is where to add it. `test/securityHeaders.js` checks the real pages through the real middleware.
- **Who can reach the database** — only the service key. `migrations/saas_017_lock_down_anon.sql` turns RLS on everywhere and leaves `anon` and `authenticated` no table, sequence or function privileges, now or for objects created later. If the browser ever needs Supabase directly, grant that access deliberately, with a policy.
- **Members change only their own records** — `canActFor(user, id, permission)` in [`permissions.js`](backend/permissions.js): your own always, anyone else's only with the capability. Every member route with a `:discordId` uses it, and LOA and late-request cancels check ownership in their modules. `test/ownership.js` covers all three, across guilds too, and fails if a new `:discordId` write route skips the check.
- **A page that crashes** — two error boundaries in [`ErrorBoundary.jsx`](frontend/src/components/ErrorBoundary.jsx). The page boundary wraps the content area, so the sidebar survives and navigating away clears it. The root boundary catches the shell, login and public pages. They catch render errors only; failed API calls are still each page's own `ErrorState`.

## Configuration

Configuration comes in two halves, and which half a setting belongs in is not a matter of taste:

**Deployment secrets** are environment variables, read from `backend/.env` (see `require('dotenv')` in `server.js`) or injected by your host. These are the same for every guild the deployment serves.

| Variable | Purpose |
|---|---|
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_REDIRECT_URI` | Discord OAuth2 app (member login) |
| `DISCORD_BOT_TOKEN` | Discord bot (gateway, slash commands, session re-verification) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | Database connection |
| `JWT_SECRET` | Signs the session cookie |
| `GEMINI_API_KEY` | Screenshot parsing (match stats, gear level) |
| `GEMINI_MODEL` | Optional, defaults to `gemini-2.5-flash` |
| `PORT` | Optional, defaults to `3000` |
| `CORS_ORIGINS` | Optional, comma-separated trusted origins (local dev only — production is same-origin) |
| `SINGLE_GUILD_ID` | Optional. Pins the whole deployment to one tenant's `guilds.id`, for a private single-guild install |
| `TEST_SUPABASE_URL`, `TEST_SUPABASE_SERVICE_KEY` | Optional. A scratch Supabase project for the test suite to write to, so tests never touch live data |
| `MERC_ORIGIN` | Optional. The wargame fill pool's own host, e.g. `https://merc.guild-hall.gg` — see `backend/sites.js` |
| `APP_URL`, `NODE_ENV`, `SESSION_REVERIFY_MINUTES`, `GEAR_SUBMIT_LIMIT_PER_HOUR`, `IDENTITY_CACHE_SECONDS`, `MEMBER_CACHE_SECONDS`, `GUILD_REGISTRY_CACHE_SECONDS`, `WEAPON_LEGEND_PATH` | Secondary tuning, all have sensible defaults |

**Per-guild config** lives on that guild's row in the `guilds` table — house name, tag, past-name aliases, motto, creed, timezone, guild-night rollover, officer/allow-list/roster role ids, every channel the bot posts to, and one it reads from (`attendance_voice_channel_id`, the voice channel `/attendance` snaps when nobody names another). Officers edit it themselves at **Guild Settings** in the app; a new tenant is seeded with `node backend/scripts/onboardGuild.js --config guild.json` (`--dry-run` prints what it would write).

None of this may ever move into an environment variable. One deployment serves many Discord servers, so an env var holding a role or channel id would silently apply one guild's configuration to all of them — posting House A's LOAs into House B's channel with no error anywhere. `backend/test/leakAudit.js` fails the build if any of the old `DISCORD_*_ROLE_IDS` / `DISCORD_*_CHANNEL_ID` names is read from `process.env` again.

**Setting this up for your own guild?** [`SETUP.md`](SETUP.md) walks through the Discord application, the Supabase project and every environment variable. ⚠️ It has not been revised since the multi-tenant conversion: it still tells you to edit a `shared/guild.json` that no longer exists, and its migration list stops at `011` without mentioning the `saas_*` line. Use it for the Discord and Supabase setup, then create your tenant with `onboardGuild.js` rather than a config file.

### Guild nights run past midnight

A guild night doesn't end at midnight. The 12:30 AM Guild Field Boss is the tail of the previous evening's block, not the start of a new day — so "Saturday's events" means Saturday 8 PM through Sunday 12:30 AM, and a member who files *"out from 9 PM Saturday"* is out for that 12:30 AM boss too.

The schedule stores each event on the calendar day it **actually occurs** (the 12:30 AM boss is stored under Sunday). The code maps that back to the night it belongs to: anything before the rollover (default 01:00 in the guild's timezone) counts as the night before. Both the timezone and the rollover are per-guild — `guilds.timezone` and `guilds.day_start`, edited on the Guild Settings page — and the same rules are implemented once in `backend/loa.js` and mirrored in `frontend/src/timeUtils.js` so the two surfaces can't disagree. `day_start` must sit after the guild's latest event and before the earliest of the next evening.

Two consequences worth knowing:

- Times are never compared as `"HH:MM"` strings, since `"00:30" < "21:00"` is true as text but false as a night. Everything goes through `daySlot()`, which measures minutes from the start of the guild night.
- An LOA whose end time is earlier than its start is read as crossing midnight, so *"out 11 PM–1 AM"* is a valid window.

To check which day each event is filed under: `node scripts/dumpEventSchedule.js` (read-only).

### Weapon legend (optional, improves screenshot accuracy)

Place a reference image at `backend/assets/weapon_legend.png` (or override the path with `WEAPON_LEGEND_PATH`) showing each Throne & Liberty weapon icon next to its name. When present, it's sent to Gemini as the first image on every screenshot parse so the model can compare each scoreboard icon against a labeled reference — the single biggest accuracy win for weapon detection. Without it, screenshot reading still works from the text descriptions in the prompt, just a bit less reliably.

## Deployment

This runs as a single Node process (Render, Railway, Fly, or similar all work with zero code changes) — the root `postinstall` script installs both `backend/` and `frontend/` and builds the frontend; `npm start` runs `backend/server.js`, which serves everything. Make sure `DISCORD_REDIRECT_URI` matches both your deployed URL and the redirect registered in the Discord Developer Portal.

## License

[FSL-1.1-MIT](LICENSE) (the [Functional Source License](https://fsl.software)). Self-host it, re-theme it, and run it for your own guild freely. What it doesn't allow is offering it to others as a competing commercial product or hosted service. Each version becomes plain MIT two years after it's released.

Versions published before 2026-10-07 were released under AGPL-3.0, and copies taken then keep that license.
