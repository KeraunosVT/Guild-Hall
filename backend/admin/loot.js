// backend/admin/loot.js — loot council awards, and the CSV backfill of old ones.
const crypto = require('crypto');
const Papa = require('papaparse');
const { listMembers } = require('../discord');
const { fetchAll } = require('../pagedRead');
const { norm, upload, clean } = require('./helpers');

module.exports = function registerLoot(router, ctx) {
  const { supabase, lootCatalog, identities, dbFor } = ctx;

  // ── Loot council: awards ────────────────────────────────────────────────────
  router.get('/loot/awards', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    // Paged: the whole award history, which Loot Council reads to decide who
    // has had what — an award past the row cap would simply never have happened.
    let data, ids;
    try {
      [data, ids] = await Promise.all([
        fetchAll(() => dbFor(req).from('loot_awards').select('*')
          .order('awarded_at', { ascending: false }).order('id'), { label: 'loot_awards' }),
        identities.load(req.guildId),
      ]);
    } catch (err) {
      return res.status(500).json({ error: 'Failed to load awards.' });
    }
    const awards = data.map((a) => ({
      ...a,
      display_name: ids.displayNameFor(a.discord_id, a.display_name),
    }));
    res.json({ awards });
  });

  router.post('/loot/awards', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { item_key, discord_id, display_name, priority } = req.body || {};
    if (!item_key || !discord_id) return res.status(400).json({ error: 'Item and player are required.' });
    const validKeys = await lootCatalog.getKeys(req.guildId);
    if (!validKeys.has(item_key)) return res.status(400).json({ error: 'Unknown item.' });
    const id = crypto.randomUUID();
    const { error } = await dbFor(req).from('loot_awards').insert({
      id, item_key, discord_id: String(discord_id),
      display_name: display_name || null,
      priority: lootCatalog.priorities.has(priority) ? priority : null,
      awarded_by: req.user.username || req.user.id,
      awarded_at: new Date().toISOString(),
    });
    if (error) return res.status(500).json({ error: 'Failed to record award.' });
    res.json({ id });
  });

  // Backfill/correct which build an older award (pre-dating the priority
  // column) was actually for.
  router.patch('/loot/awards/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { priority } = req.body || {};
    if (priority !== null && !lootCatalog.priorities.has(priority)) return res.status(400).json({ error: 'Unknown build.' });
    const { error } = await dbFor(req).from('loot_awards').update({ priority }).eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to update award.' });
    res.json({ ok: true });
  });

  router.delete('/loot/awards/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { error } = await dbFor(req).from('loot_awards').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to revoke award.' });
    res.json({ ok: true });
  });

  // Recognized spellings for the optional CSV "build" column, keyed by
  // lowercased input. Falls through to an exact (case-insensitive) match
  // against the live priority list below for anything not listed here.
  const PRIORITY_ALIASES = {
    pvp: 'PvP',
    pve: 'PvE',
    'second build': 'Second Build',
    second: 'Second Build',
    '2nd': 'Second Build',
    '2nd build': 'Second Build',
  };

  // Bulk-backfill older loot awards from a CSV (columns: item, member, date, awarded_by, build).
  router.post('/loot/awards/import', upload.single('file'), async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const f = req.file;
    if (!f) return res.status(400).json({ error: 'CSV file required.' });

    const HEADER_MAP = {
      item: 'item', item_name: 'item', itemname: 'item', 'item name': 'item',
      item_key: 'item_key', itemkey: 'item_key',
      member: 'member', player: 'member', name: 'member', winner: 'member',
      date: 'date', awarded_at: 'date', awardedat: 'date', 'awarded at': 'date',
      awarded_by: 'awarded_by', awardedby: 'awarded_by', 'awarded by': 'awarded_by', by: 'awarded_by',
      build: 'priority', priority: 'priority', class: 'priority',
    };
    const parsed = Papa.parse(f.buffer.toString('utf8'), {
      header: true, skipEmptyLines: true,
      transformHeader: (h) => HEADER_MAP[h.trim().toLowerCase()] || h.trim().toLowerCase(),
    });
    if (parsed.errors?.length) return res.status(400).json({ error: 'Could not parse CSV: ' + parsed.errors[0].message });

    const [catalog, discordMembers, ids] = await Promise.all([
      lootCatalog.getCatalog(req.guildId),
      listMembers(req.guild).catch(() => []),
      identities.load(req.guildId),
    ]);

    const itemByKey = new Map();
    const itemByName = new Map();
    catalog.categories.forEach((c) => c.items.forEach((it) => {
      itemByKey.set(it.key, it);
      itemByName.set(norm(it.name), it);
    }));

    // Identities take precedence; Discord server names are the fallback for
    // members who have no identity row yet.
    const discordByMemberName = new Map();
    discordMembers.forEach((m) => { if (m.name) discordByMemberName.set(norm(m.name), m.id); });

    const errors = [];
    const toInsert = [];
    (parsed.data || []).forEach((raw, idx) => {
      const rowNum = idx + 2; // account for the header row
      const itemRaw = clean(raw.item_key) || clean(raw.item);
      const memberRaw = clean(raw.member);
      if (!itemRaw || !memberRaw) { errors.push({ row: rowNum, reason: 'Missing item or member.' }); return; }

      const item = itemByKey.get(itemRaw) || itemByName.get(norm(itemRaw));
      if (!item) { errors.push({ row: rowNum, reason: `Unknown item "${itemRaw}".` }); return; }

      const discordId = ids.discordIdFor(memberRaw) || discordByMemberName.get(norm(memberRaw));
      if (!discordId) { errors.push({ row: rowNum, reason: `Unknown member "${memberRaw}".` }); return; }

      const dateRaw = clean(raw.date);
      const parsedDate = dateRaw ? new Date(dateRaw) : null;
      const awardedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : new Date().toISOString();

      const priorityRaw = clean(raw.priority);
      const priorityMatch = priorityRaw && (PRIORITY_ALIASES[norm(priorityRaw)]
        || [...lootCatalog.priorities].find((p) => norm(p) === norm(priorityRaw)));

      toInsert.push({
        id: crypto.randomUUID(),
        item_key: item.key,
        discord_id: String(discordId),
        display_name: memberRaw,
        priority: priorityMatch || null,
        awarded_by: clean(raw.awarded_by) || req.user.username || req.user.id,
        awarded_at: awardedAt,
      });
    });

    if (toInsert.length > 0) {
      const { error } = await dbFor(req).from('loot_awards').insert(toInsert);
      if (error) return res.status(500).json({ error: 'Failed to import awards: ' + error.message });
    }

    res.json({ imported: toInsert.length, skipped: errors.length, errors: errors.slice(0, 50) });
  });
};
