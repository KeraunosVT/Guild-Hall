// backend/admin/names.js — player identities: mapping misread in-game names
// from the war record onto the members they belong to.
const crypto = require('crypto');
const { fetchAll } = require('../pagedRead');
const { norm } = require('./helpers');

// Levenshtein edit distance — used to suggest the closest known player for an
// unmapped (likely OCR-misread) name.
function lev(a, b) {
  a = a || ''; b = b || '';
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[n];
}

module.exports = function registerNames(router, ctx) {
  const { supabase, identities, dbFor, aliasesOf } = ctx;

  // ── Player identities / name merging ────────────────────────────────────────
  router.get('/identities', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { data, error } = await dbFor(req).from('player_identities')
      .select('id, display_name, ingame_names, discord_id').order('display_name');
    if (error) return res.status(500).json({ error: 'Failed to load identities.' });
    res.json({ identities: data || [] });
  });

  // In-game names from match data that aren't yet mapped to any identity.
  router.get('/unmapped-names', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    try {
      const [counts, ids] = await Promise.all([
        // Guild scoping passed in — same reason as server.js's RPC calls: the
        // SQL function stays guild-agnostic and reads nothing hardcoded. Paged
        // on player_name, which the function groups by: one row per spelling
        // ever read off a scoreboard, and a name past the cap would never be
        // offered for mapping at all.
        fetchAll(() => dbFor(req)
          .rpc('get_guild_player_counts', { p_guild_names: aliasesOf(req.guild) })
          .order('player_name'), { label: 'scoreboard names' }),
        identities.load(req.guildId),
      ]);
      const identityRows = ids.rows;

      const unmapped = counts
        .filter((c) => !ids.identityForName(c.player_name))
        .map((c) => {
          let best = null;
          identityRows.forEach((it) => {
            [it.display_name, ...(Array.isArray(it.ingame_names) ? it.ingame_names : [])]
              .filter(Boolean)
              .forEach((cand) => {
                const d = lev(norm(c.player_name), norm(cand));
                if (best === null || d < best.distance) best = { id: it.id, display_name: it.display_name, distance: d };
              });
          });
          const threshold = Math.max(2, Math.floor((c.player_name || '').length * 0.34));
          return { name: c.player_name, matches: c.matches, suggestion: best && best.distance <= threshold ? best : null };
        })
        .sort((a, b) => b.matches - a.matches);

      res.json({ unmapped, identities: identityRows });
    } catch (err) {
      console.error('Unmapped names error:', err.message);
      res.status(500).json({ error: 'Failed to load unmapped names.' });
    }
  });

  // Attach an in-game name to an existing identity.
  router.post('/identities/:id/aliases', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { name } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Name required.' });
    const { data: it, error: gErr } = await dbFor(req)
      .from('player_identities').select('ingame_names').eq('id', req.params.id).single();
    if (gErr) return res.status(404).json({ error: 'Identity not found.' });
    const arr = Array.isArray(it.ingame_names) ? it.ingame_names : [];
    if (!arr.some((n) => norm(n) === norm(name))) arr.push(name);
    const { error } = await dbFor(req).from('player_identities')
      .update({ ingame_names: arr, updated_at: new Date().toISOString() }).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to add alias.' });
    identities.invalidate(req.guildId);
    res.json({ ok: true });
  });

  // Remove an in-game name from an identity (un-merge a mistake).
  router.delete('/identities/:id/aliases', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { name } = req.body || {};
    const { data: it, error: gErr } = await dbFor(req)
      .from('player_identities').select('ingame_names').eq('id', req.params.id).single();
    if (gErr) return res.status(404).json({ error: 'Identity not found.' });
    const arr = (Array.isArray(it.ingame_names) ? it.ingame_names : []).filter((n) => norm(n) !== norm(name));
    const { error } = await dbFor(req).from('player_identities')
      .update({ ingame_names: arr, updated_at: new Date().toISOString() }).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to remove alias.' });
    identities.invalidate(req.guildId);
    res.json({ ok: true });
  });

  // Link a Discord ID to an identity.
  router.put('/identities/:id/discord', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { discord_id } = req.body || {};
    const { error } = await dbFor(req).from('player_identities')
      .update({ discord_id: discord_id || null, updated_at: new Date().toISOString() })
      .eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to link Discord account.' });
    identities.invalidate(req.guildId);
    res.json({ ok: true });
  });

  // Rename an identity's display name.
  router.put('/identities/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { display_name } = req.body || {};
    if (!display_name || !display_name.trim()) return res.status(400).json({ error: 'Display name required.' });
    const { error } = await dbFor(req).from('player_identities')
      .update({ display_name: String(display_name).trim().slice(0, 120), updated_at: new Date().toISOString() })
      .eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to rename identity.' });
    identities.invalidate(req.guildId);
    res.json({ ok: true });
  });

  // Delete an identity entirely (its in-game names fall back to unmapped).
  router.delete('/identities/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { error } = await dbFor(req).from('player_identities').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to delete identity.' });
    identities.invalidate(req.guildId);
    res.json({ ok: true });
  });

  // Create a new identity (optionally seeded with a first in-game name).
  router.post('/identities', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { display_name, ingame_names } = req.body || {};
    if (!display_name) return res.status(400).json({ error: 'Display name required.' });
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const aliases = Array.isArray(ingame_names) ? ingame_names : ingame_names ? [ingame_names] : [];
    const { error } = await dbFor(req).from('player_identities')
      .insert({ id, display_name: String(display_name).slice(0, 120), ingame_names: aliases, created_at: now, updated_at: now });
    if (error) return res.status(500).json({ error: 'Failed to create identity.' });
    identities.invalidate(req.guildId);
    res.json({ id });
  });
};
