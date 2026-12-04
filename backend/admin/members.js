// backend/admin/members.js — the party member pool, members' sticky roles, and
// the officer gear-level table.
const { listMembers } = require('../discord');

module.exports = function registerMembers(router, ctx) {
  const { supabase, identities, dbFor } = ctx;

  // ── Party member pool (Discord members with the member role) ────────────────
  router.get('/members', async (req, res) => {
    try {
      const members = await listMembers(req.guild);
      if (supabase) {
        const [{ data: roleData, error: roleError }, ids] = await Promise.all([
          dbFor(req).from('member_roles').select('discord_id, pvp_role, pve_role, pvp_classes, pve_classes'),
          identities.load(req.guildId),
        ]);
        if (roleError) console.error('member_roles load error:', roleError.message);
        const roleMap = {};
        const classMap = {};
        (roleData || []).forEach((r) => {
          roleMap[r.discord_id] = { pvp: r.pvp_role || '', pve: r.pve_role || '' };
          classMap[r.discord_id] = {
            pvp_classes: Array.isArray(r.pvp_classes) ? r.pvp_classes : [],
            pve_classes: Array.isArray(r.pve_classes) ? r.pve_classes : [],
          };
        });

        members.forEach((m) => {
          m.pvp_role = roleMap[m.id]?.pvp || '';
          m.pve_role = roleMap[m.id]?.pve || '';
          m.pvp_classes = classMap[m.id]?.pvp_classes || [];
          m.pve_classes = classMap[m.id]?.pve_classes || [];
          m.name = ids.displayNameFor(m.id, m.name);
        });
      }
      res.json({ members });
    } catch (err) {
      console.error('Member list error:', err.response?.data?.message || err.message);
      res.status(502).json({ error: err.response?.data?.message || err.message });
    }
  });

  // ── Persist a member's role (sticks across rosters) ─────────────────────────
  // Tracked separately per PvP/PvE mode — someone can be a Tank for one and a
  // Healer for the other.
  router.put('/member-roles', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { id, mode, role } = req.body || {};
    if (!id) return res.status(400).json({ error: 'Member id required.' });
    const column = mode === 'pve' ? 'pve_role' : 'pvp_role';
    const { error } = await dbFor(req).from('member_roles')
      .upsert({ discord_id: String(id), [column]: role || null, updated_at: new Date().toISOString() });
    if (error) return res.status(500).json({ error: 'Failed to save role.' });
    res.json({ ok: true });
  });

  // ── Gear item levels (admin-only comparison table) ───────────────────────────
  router.get('/gear-ilvl', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const [{ data, error }, ids] = await Promise.all([
      dbFor(req).from('gear_levels').select('*'),
      identities.load(req.guildId),
    ]);
    if (error) return res.status(500).json({ error: 'Failed to load gear levels.' });
    const entries = (data || []).map((e) => ({
      ...e,
      display_name: ids.displayNameFor(e.discord_id, e.display_name),
    }));
    res.json({ entries });
  });

  router.get('/gear-ilvl/:discordId/history', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { data, error } = await dbFor(req).from('gear_level_history')
      .select('*').eq('discord_id', req.params.discordId).order('submitted_at', { ascending: false });
    if (error) return res.status(500).json({ error: 'Failed to load gear level history.' });
    res.json({ entries: data || [] });
  });
};
