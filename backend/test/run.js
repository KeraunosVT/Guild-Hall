// Run every test in order, cheapest first, and stop at the first failure.
//
// The static audit runs before anything that needs a database, so a structural
// mistake is reported in under a second instead of after a full integration
// run — and so CI still says something useful when Supabase is unreachable.
const { spawnSync } = require('child_process');
const path = require('path');
// The suites load .env themselves; this runner needs it too, to decide whether
// a database is reachable before it skips anything.
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const SUITES = [
  ['leak audit (static)', 'leakAudit.js', false],
  // Reading past PostgREST's row cap, against a fake table with a fake cap.
  ['paged reads', 'pagedRead.js', false],
  // One member, many scoreboard spellings: Roster, profile and Names agree.
  ['name matching', 'nameMatching.js', false],
  // The guild-night rule's two copies, backend and browser, per guild.
  ['guild-night conformance', 'guildNightConformance.js', false],
  // What the browser may run: no inline script except the static pages' own,
  // by hash, against the real pages through the real middleware.
  ['security headers', 'securityHeaders.js', false],
  // Your own records, always; anyone else's only with the capability.
  ['ownership', 'ownership.js', false],
  // Shard wishlists by weapon: each item's cost, the officer-only priorities,
  // and old per-type rows read into the new shape without losing demand.
  ['shard wishlist', 'shardWishlist.js', false],
  // The Priority tab: request keys, stale confirmations, the Discord post, and
  // posting only ever into the requesting guild's own channel.
  ['shard priority', 'shardPriority.js', false],
  // One night off a recurring LOA, and the party builder agreeing.
  ['LOA nights', 'loaOccurrences.js', false],
  // An LOA for one one-off event, and which event each LOA counts against.
  ['LOA one-offs', 'loaOneOffs.js', false],
  // The signup post's LOA button: file first, withdraw second, no duplicates.
  ['signup LOA button', 'signupLoaButton.js', false],
  // LOA times typed on a member's own clock, stored on the guild's.
  ['LOA timezones', 'loaTimezones.js', false],
  // Stubbed data module, so it runs without a database too.
  ['elite timer buttons', 'eliteButtons.js', false],
  // Pure rules — who the pool shows a leader, and availability across timezones.
  ['wargame fill rules', 'wargameFills.js', false],
  // Crowns and new guilds, against an in-memory stand-in for the database.
  ['threat board editing', 'threatBoard.js', false],
  // The per-guild ceiling on Gemini spend, against a fake clock.
  ['gemini quota', 'geminiQuota.js', false],
  // The Paddle webhook: signatures, reading the buyer, and answering so Paddle
  // retries exactly the events we failed to apply.
  ['billing webhook', 'billing.js', false],
  // HQ support tickets: never claiming a tenant server's clicks, and only the
  // opener or staff closing (deleting) a ticket channel.
  ['support tickets', 'supportTickets.js', false],
  ['login flow', 'loginFlow.js', true],
  ['bot isolation', 'botIsolation.js', true],
  ['API isolation (two guilds)', 'apiIsolation.js', true],
  // Correctness WITHIN a guild rather than isolation between guilds — capacity,
  // waitlist order, and the races the signup RPCs exist to serialise.
  ['signup semantics (concurrency)', 'signupSemantics.js', true],
  // Same shape of question for late attendance: the 24-hour window, the
  // approve-once claim, and who owns a request. All of them fail silently.
  ['late attendance semantics', 'lateAttendance.js', true],
  // Paid self-serve onboarding end to end: no seat no guild, one seat one
  // guild (raced), the webhook's idempotency and ordering, lapse and recovery,
  // and staff suspensions surviving a payment.
  ['paid onboarding', 'onboarding.js', true],
  // The staff Guilds page: staff only, and suspend / reactivate / comp each
  // doing exactly what they say against billing.
  ['staff guilds', 'staffGuilds.js', true],
  // Noticing when a guild's server removes the bot — once, and catching up on
  // changes made while the bot was offline.
  ['bot presence', 'botPresence.js', true],
];

const needsDb = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY);
let failed = 0;

for (const [label, file, requiresDb] of SUITES) {
  if (requiresDb && !needsDb) {
    console.log(`\n=== ${label} — SKIPPED (no SUPABASE_URL / SUPABASE_SERVICE_KEY) ===`);
    continue;
  }
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit' });
  if (r.status !== 0) { failed++; break; }
}

if (failed) {
  console.log('\nFAILED');
  process.exit(1);
}
console.log('\nAll suites passed.');
