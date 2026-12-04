// backend/identities.js — one place for player_identities lookups.
// The identities table is the glue between in-game names, canonical display
// names, and Discord ids. Half a dozen routes used to each query it and
// hand-build their own lookup maps; this module loads it once (with a short
// cache), normalizes names one way, and exposes the three lookups everything
// actually needs.
//
// load() NEVER throws: identity mapping is cosmetic in most routes (nicer
// display names), so on a failed refresh it serves the last good snapshot, and
// on a failed first load it serves an empty one — names simply fall back to
// whatever the caller already had, instead of 500ing the page.

const { tenantDb } = require('./tenantDb');
const { fetchAll } = require('./pagedRead');

const CACHE_TTL_MS = (parseInt(process.env.IDENTITY_CACHE_SECONDS, 10) || 30) * 1000;

const norm = (s) => (s || '').trim().toLowerCase();

function buildSnapshot(rows) {
  const byName = new Map();    // normalized name (display or alias) -> identity row
  const byDiscord = new Map(); // discord_id -> identity row
  rows.forEach((it) => {
    const names = [it.display_name, ...(Array.isArray(it.ingame_names) ? it.ingame_names : [])];
    names.filter(Boolean).forEach((n) => byName.set(norm(n), it));
    if (it.discord_id) byDiscord.set(it.discord_id, it);
  });
  return {
    rows,

    // Full identity row for any known name (display or alias), else null.
    identityForName: (name) => byName.get(norm(name)) || null,

    // Canonical display name for any known name; unknown names pass through.
    resolveName: (name) => byName.get(norm(name))?.display_name || name,

    // Discord id for any known name, else null.
    discordIdFor: (name) => byName.get(norm(name))?.discord_id || null,

    // Display name for a Discord id, else the caller's fallback.
    displayNameFor: (discordId, fallback = null) =>
      byDiscord.get(discordId)?.display_name || fallback,
  };
}

const EMPTY = buildSnapshot([]);

// ── ONE PLAYER, MANY SPELLINGS ──────────────────────────────────────────────
// The scoreboard is read by OCR, so one member reaches player_match_stats as
// `Vex`, `VEX` and a misread `Vcx`. Everything that turns those rows into a
// person has to fold them the SAME way — norm() above, trimmed and
// case-folded — or two pages disagree about one player. Gear Gap learned this
// the expensive way: SQL matched case-sensitively while this file didn't, and
// one member forked into two Roster rows that the Names page couldn't fix.
// Here SQL never resolves names at all; these two do it, in one place.

const STAT_FIELDS = ['kills', 'assists', 'damage_dealt', 'damage_taken', 'healing'];

// Sum stat rows into one row per player. `rows` may be raw match rows (one
// match each) or get_player_stats rows (carrying their own `matches`); a
// mapped spelling folds into its member's display name, an unmapped one stays
// as printed — there is no member yet to fold it into.
function mergeByPlayer(rows, snapshot) {
  const agg = new Map();
  for (const r of rows || []) {
    const name = snapshot.resolveName(r.player_name);
    let a = agg.get(name);
    if (!a) {
      a = { player_name: name, matches: 0 };
      for (const f of STAT_FIELDS) a[f] = 0;
      agg.set(name, a);
    }
    a.matches += r.matches === undefined ? 1 : Number(r.matches) || 0;
    for (const f of STAT_FIELDS) a[f] += Number(r[f]) || 0;
  }
  return [...agg.values()];
}

// The spellings in `seen` (names as printed on the scoreboard) that match any
// of `names` under norm(), plus `names` themselves. For exact-match filters
// like .in('player_name', …): an identity stores the spellings someone typed
// into the Names page, not every case the OCR has since produced, so filtering
// on those alone drops rows the Roster already counts as theirs.
function matchingSpellings(seen, names) {
  const wanted = new Set((names || []).map(norm));
  const out = new Set((names || []).filter(Boolean));
  for (const s of seen || []) if (s && wanted.has(norm(s))) out.add(s);
  return [...out];
}

module.exports = function createIdentities(supabase) {
  // ONE ENTRY PER GUILD. This was a single snapshot shared by the whole
  // process, which in a multi-tenant deployment is a data leak rather than a
  // stale-cache bug: guild B would resolve names against guild A's identity
  // table and get A's display names and discord ids back. Keying by guildId is
  // plan task 8 — the same audit applies to every module-level `let cache`.
  const perGuild = new Map(); // guildId -> { cache, cacheAt, inFlight }

  const stateFor = (guildId) => {
    let st = perGuild.get(guildId);
    if (!st) { st = { cache: null, cacheAt: 0, inFlight: null }; perGuild.set(guildId, st); }
    return st;
  };

  async function fetchSnapshot(guildId) {
    // Paged: every name lookup in the app goes through this snapshot, and an
    // identity past the row cap would quietly stop resolving — its matches
    // falling back to Unmapped and its member to a bare in-game name.
    const data = await fetchAll(() => tenantDb(supabase, guildId)
      .from('player_identities')
      .select('id, display_name, ingame_names, discord_id')
      .order('id'), { label: 'player_identities' });
    return buildSnapshot(data);
  }

  return {
    norm,

    async load(guildId) {
      // No guild means no snapshot to serve. Returning EMPTY rather than
      // throwing keeps load()'s never-throws contract, and an empty snapshot
      // degrades to "names pass through unchanged" — the same fallback a failed
      // fetch already uses, and never another guild's data.
      if (!guildId) { console.error('identities.load called without a guildId'); return EMPTY; }

      const st = stateFor(guildId);
      if (st.cache && Date.now() - st.cacheAt < CACHE_TTL_MS) return st.cache;
      if (st.inFlight) return st.inFlight;
      st.inFlight = fetchSnapshot(guildId)
        .then((snap) => {
          st.cache = snap;
          st.cacheAt = Date.now();
          return snap;
        })
        .catch((err) => {
          console.error('identities load failed:', err.message);
          return st.cache || EMPTY; // stale beats broken; empty beats 500
        })
        .finally(() => { st.inFlight = null; });
      return st.inFlight;
    },

    // Call after any write to player_identities so the next load() refetches.
    // Only the TTL is expired — the old snapshot is kept as the stale fallback
    // in case that refetch fails. Scoped to one guild: a write in guild A must
    // not throw away guild B's warm cache.
    invalidate(guildId) {
      if (!guildId) { perGuild.clear(); return; }
      const st = perGuild.get(guildId);
      if (st) st.cacheAt = 0;
    },
  };
};

// Pure helpers, usable without a client (and by the tests).
module.exports.norm = norm;
module.exports.buildSnapshot = buildSnapshot;
module.exports.mergeByPlayer = mergeByPlayer;
module.exports.matchingSpellings = matchingSpellings;
