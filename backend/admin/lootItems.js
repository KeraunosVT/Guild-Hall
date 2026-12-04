// backend/admin/lootItems.js — the guild's loot catalog (categories, items,
// icons) and the Questlog reference data items are linked from.
const runImport = require('../questlogImport');
const { upload } = require('./helpers');

module.exports = function registerLootItems(router, ctx) {
  const { supabase, lootCatalog, dbFor } = ctx;

  // ── Loot catalog management ──────────────────────────────────────────────────
  router.post('/loot/categories', async (req, res) => {
    const { label } = req.body || {};
    if (!label) return res.status(400).json({ error: 'Category label required.' });
    const cat = await lootCatalog.addCategory(req.guildId, label);
    if (!cat) return res.status(409).json({ error: 'Category already exists.' });
    res.json(cat);
  });

  router.put('/loot/categories/:key', async (req, res) => {
    const { label } = req.body || {};
    if (!label) return res.status(400).json({ error: 'Category label required.' });
    if (!(await lootCatalog.renameCategory(req.guildId, req.params.key, label))) return res.status(404).json({ error: 'Category not found.' });
    res.json({ ok: true });
  });

  router.delete('/loot/categories/:key', async (req, res) => {
    if (!(await lootCatalog.deleteCategory(req.guildId, req.params.key))) return res.status(404).json({ error: 'Category not found.' });
    res.json({ ok: true });
  });

  router.post('/loot/items', async (req, res) => {
    const { category, name } = req.body || {};
    if (!category || !name) return res.status(400).json({ error: 'Category and item name required.' });
    const item = await lootCatalog.addItem(req.guildId, category, name);
    if (!item) return res.status(409).json({ error: 'Item already exists or category not found.' });
    res.json(item);
  });

  router.put('/loot/items/:key', async (req, res) => {
    const { name, description, image_url } = req.body || {};
    const updates = {};
    if (name !== undefined) updates.name = name;
    if (description !== undefined) updates.description = description;
    if (image_url !== undefined) updates.image_url = image_url;
    if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'Nothing to update.' });
    if (!(await lootCatalog.editItem(req.guildId, req.params.key, updates))) return res.status(404).json({ error: 'Item not found.' });
    res.json({ ok: true });
  });

  router.post('/loot/items/:key/image', upload.single('image'), async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const f = req.file;
    if (!f) return res.status(400).json({ error: 'No image uploaded.' });
    const ext = f.mimetype === 'image/png' ? 'png' : f.mimetype === 'image/webp' ? 'webp' : 'jpg';

    // The bucket is shared and public, so the guild has to be IN THE PATH.
    // Item keys are `${category}__${questlog_id}` derived from the global
    // questlog table, which means two guilds adding the same item get byte-
    // identical keys by construction — not by coincidence. With a flat path and
    // upsert:true, whichever guild uploaded last replaced the icon shown to
    // every other guild. Row-level scoping cannot help here: storage isn't rows.
    //
    // The key is also sanitised because it lands in a path unfiltered: `..` and
    // `/` in an item key would otherwise let an upload escape its own folder.
    const safeKey = String(req.params.key).replace(/[^a-z0-9_-]/gi, '_').slice(0, 120);
    const path = `loot-icons/${req.guildId}/${safeKey}.${ext}`;
    const { error: upErr } = await supabase.storage.from('assets').upload(path, f.buffer, {
      contentType: f.mimetype, upsert: true,
    });
    if (upErr) { console.error('Image upload error:', upErr.message); return res.status(500).json({ error: 'Failed to upload image.' }); }
    const { data: urlData } = supabase.storage.from('assets').getPublicUrl(path);
    const image_url = urlData.publicUrl;
    await lootCatalog.editItem(req.guildId, req.params.key, { image_url });
    res.json({ image_url });
  });

  router.delete('/loot/items/:key', async (req, res) => {
    if (!(await lootCatalog.deleteItem(req.guildId, req.params.key))) return res.status(404).json({ error: 'Item not found.' });
    res.json({ ok: true });
  });

  // ── Questlog.gg bulk import ─────────────────────────────────────────────────
  let importStatus = { running: false, result: null, error: null };

  router.post('/loot/import-questlog', (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    if (importStatus.running) return res.status(409).json({ error: 'Import already running.' });
    importStatus = { running: true, result: null, error: null };
    res.json({ ok: true, message: 'Import started.' });
    runImport(supabase)
      .then((result) => { importStatus = { running: false, result, error: null }; })
      .catch((err) => {
        console.error('Questlog import error:', err.stack || err.message);
        importStatus = { running: false, result: null, error: err.message };
      });
  });

  router.get('/loot/import-status', (req, res) => {
    res.json(importStatus);
  });

  router.get('/loot/questlog-search', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const q = req.query.q || '';
    const cat = req.query.category || '';
    // questlog_items is GLOBAL (no guild_id) — shared game reference data.
    let query = supabase.from('questlog_items').select('*').order('name');
    if (q.trim()) query = query.ilike('name', `%${q.trim()}%`);
    if (cat) query = query.eq('sub_category', cat);
    query = query.limit(50);
    const { data, error } = await query;
    if (error) return res.status(500).json({ error: 'Search failed.' });
    res.json({ items: data || [] });
  });

  router.post('/loot/add-from-questlog', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { questlog_id, category } = req.body || {};
    if (!questlog_id || !category) return res.status(400).json({ error: 'Questlog ID and category required.' });

    const { data: ref } = await supabase.from('questlog_items').select('*').eq('id', questlog_id).single();
    if (!ref) return res.status(404).json({ error: 'Item not found in reference data. Run import first.' });

    const itemKey = `${category}__${questlog_id}`;
    const { data: existing } = await dbFor(req).from('loot_items').select('key').eq('questlog_id', questlog_id).single();
    if (existing) return res.status(409).json({ error: 'Item already in catalog.' });

    const { data: maxRow } = await dbFor(req).from('loot_items').select('sort_order').eq('category_key', category)
      .order('sort_order', { ascending: false }).limit(1).single();
    const sort_order = (maxRow?.sort_order ?? -1) + 1;

    const { error } = await dbFor(req).from('loot_items').insert({
      key: itemKey,
      category_key: category,
      name: ref.name,
      sort_order,
      image_url: ref.icon,
      description: ref.description,
      questlog_id: ref.id,
      grade: ref.grade,
      questlog_data: ref.data,
    });
    if (error) return res.status(500).json({ error: 'Failed to add item.' });
    res.json({ key: itemKey, name: ref.name });
  });

  router.put('/loot/link-questlog/:key', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { questlog_id } = req.body || {};
    if (!questlog_id) return res.status(400).json({ error: 'Questlog ID required.' });

    const { data: ref } = await supabase.from('questlog_items').select('*').eq('id', questlog_id).single();
    if (!ref) return res.status(404).json({ error: 'Item not found in reference data.' });

    const { error } = await dbFor(req).from('loot_items').update({
      image_url: ref.icon,
      description: ref.description,
      questlog_id: ref.id,
      grade: ref.grade,
      questlog_data: ref.data,
    }).eq('key', req.params.key);
    if (error) return res.status(500).json({ error: 'Failed to link item.' });
    res.json({ ok: true });
  });

  router.put('/loot/unlink-questlog/:key', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { error } = await dbFor(req).from('loot_items').update({
      image_url: null, description: null, questlog_id: null, grade: null, questlog_data: null,
    }).eq('key', req.params.key);
    if (error) return res.status(500).json({ error: 'Failed to unlink item.' });
    res.json({ ok: true });
  });
};
