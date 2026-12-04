// backend/admin/settings.js — the guild's own configuration: capability grants,
// the guilds row, its subscription, and the setup checklist.
const { listMembers, listRoles } = require('../discord');
const perms = require('../permissions');

module.exports = function registerSettings(router, ctx) {
  const { supabase, gateway, billing, guildSettings, dbFor } = ctx;

  // ── Permissions: capabilities granted to Discord roles and to individuals ───
  // Gated on the 'permissions' capability itself. There's no lockout risk: a role
  // in the guild's own admin_role_ids always holds every capability and can't be
  // edited from here, so someone can always get back in even if every grant is
  // deleted.
  router.get('/permissions', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    // Roles and members come from Discord so the grid can show live names, but a
    // grant whose subject has since been deleted or has left still has to be
    // visible to be removable — hence the stored label as a fallback.
    const [grants, roles, members] = await Promise.all([
      dbFor(req).from('permission_grants').select('*').order('granted_at', { ascending: false })
        .then((r) => r.data || []),
      listRoles(req.guild).catch((err) => { console.error('listRoles failed:', err.message); return []; }),
      listMembers(req.guild).catch(() => []),
    ]);
    const roleIds = new Set(roles.map((r) => r.id));
    const memberIds = new Set(members.map((m) => m.id));
    res.json({
      catalog: perms.ALL_PERMISSIONS,
      roles,
      grants: grants.map((g) => ({
        ...g,
        stale: g.subject_type === 'role' ? !roleIds.has(g.subject_id) : !memberIds.has(g.subject_id),
      })),
    });
  });

  router.post('/permissions', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { subject_type, subject_id, subject_label, permission } = req.body || {};
    if (subject_type !== 'role' && subject_type !== 'user') return res.status(400).json({ error: 'Subject must be a role or a member.' });
    if (!subject_id) return res.status(400).json({ error: 'Subject is required.' });
    if (!perms.PERMISSION_KEYS.has(permission)) return res.status(400).json({ error: 'Unknown permission.' });

    const { error } = await dbFor(req).from('permission_grants').upsert({
      subject_type, subject_id: String(subject_id),
      subject_label: (subject_label || '').slice(0, 120) || null,
      permission,
      granted_by: req.user.username || req.user.id,
      granted_at: new Date().toISOString(),
      // Composite target: the grant's unique constraint is now per-guild
      // (guild_id, subject_type, subject_id, permission). Without guild_id the
      // upsert matches no constraint at all — and were it global, one guild
      // granting a capability to a role id would collide with another's.
    }, { onConflict: 'guild_id,subject_type,subject_id,permission' });
    if (error) return res.status(500).json({ error: 'Failed to grant permission.' });
    // Only this guild's cached grants — see permissions.js invalidate().
    perms.invalidate(req.guildId);
    res.json({ ok: true });
  });

  router.delete('/permissions', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { subject_type, subject_id, permission } = req.body || {};
    if (!subject_type || !subject_id || !permission) return res.status(400).json({ error: 'Subject and permission are required.' });
    const { error } = await dbFor(req).from('permission_grants').delete()
      .eq('subject_type', subject_type).eq('subject_id', String(subject_id)).eq('permission', permission);
    if (error) return res.status(500).json({ error: 'Failed to revoke permission.' });
    perms.invalidate(req.guildId);
    res.json({ ok: true });
  });

  // ── Guild settings: the tenant's own guilds row ─────────────────────────────
  // Everything scripts/onboardGuild.js sets and nothing else could change
  // afterwards. Mounted under /api/admin so the audit middleware records who
  // changed the officer roles and when — the first question anyone asks after a
  // lockout, and previously unanswerable because these edits happened in the
  // SQL editor.
  //
  // Roles and channels come back with the values so the form can offer pickers.
  // Both are best-effort: a Discord outage must still let someone fix a typo in
  // the guild motto, and the page falls back to showing stored ids.
  router.get('/settings', async (req, res) => {
    if (!guildSettings) return res.status(503).json({ error: 'Database not configured.' });
    const [roles, channels] = await Promise.all([
      listRoles(req.guild).catch((err) => { console.error('settings listRoles failed:', err.message); return []; }),
      Promise.resolve(gateway ? gateway.listTextChannels(req.guild) : []),
    ]);
    // Sent as its own list, not merged into `channels`. The attendance setting
    // names a channel the bot reads a member list OUT of, and every other
    // picker on this page names one it posts INTO — offering the two together
    // would let a guild point its LOA announcements at a voice channel.
    const voiceChannels = gateway ? gateway.listVoiceChannels(req.guild) : [];
    // everyone_role_id is this server's @everyone role — its id is the Discord
    // guild id, and listRoles() filters it out on purpose so nobody can hand
    // officer capabilities to the entire server by misclicking. The signup ping
    // picker is the one place it belongs, so it is sent separately rather than
    // smuggled into `roles`, where every other picker on this page would offer
    // it too.
    res.json({
      settings: guildSettings.current(req.guild),
      roles,
      channels,
      voice_channels: voiceChannels,
      everyone_role_id: req.guild.discord_guild_id,
    });
  });

  // ── Billing: this guild's subscription ──────────────────────────────────────
  // Under /settings so it takes the same `settings` permission as the rest of
  // the guild's own configuration. `comped` means no subscription row — every
  // guild created by scripts/onboardGuild.js — and the panel says so instead of
  // offering a portal that has nothing to manage.
  router.get('/settings/billing', async (req, res) => {
    if (!billing) return res.json({ comped: true });
    try {
      const sub = await billing.forGuild(req.guildId);
      if (!sub) return res.json({ comped: true });
      res.json({
        comped: false,
        status: sub.status,
        trial_ends_at: sub.trial_ends_at,
        current_period_end: sub.current_period_end,
        grace_until: sub.grace_until,
        can_manage: Boolean(sub.provider_customer_id),
      });
    } catch (err) {
      console.error('billing status error:', err.message);
      res.status(500).json({ error: 'Could not load billing status.' });
    }
  });

  // A fresh link into the provider's customer portal: update the card, see
  // invoices, cancel. Generated per click — portal sessions are short-lived.
  router.post('/settings/billing/portal', async (req, res) => {
    if (!billing) return res.status(503).json({ error: 'Billing is not configured.' });
    try {
      const sub = await billing.forGuild(req.guildId);
      if (!sub) return res.status(404).json({ error: 'This guild has no subscription to manage.' });
      res.json({ url: await billing.portalUrl(sub.provider_customer_id) });
    } catch (err) {
      console.error('billing portal error:', err.message);
      res.status(502).json({ error: 'Could not open billing just now — try again in a moment.' });
    }
  });

  // ── Setup checklist ─────────────────────────────────────────────────────────
  // What a newly onboarded guild still has to do, for the checklist on Home.
  // Derived from what exists rather than stored as progress, so it can never
  // claim a step is done that isn't — or nag about one an officer already
  // finished on the settings page.
  router.get('/settings/setup-status', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const g = req.guild;
    const db = dbFor(req);
    const count = async (table) => {
      const { count: n, error } = await db.from(table).select('id', { count: 'exact', head: true });
      if (error) throw new Error(`${table}: ${error.message}`);
      return n || 0;
    };
    try {
      const [schedules, matches, presence] = await Promise.all([
        count('event_schedule'),
        count('wargame_matches'),
        // Read fresh rather than from req.guild: the registry caches the row,
        // and a bot that was just added back should clear the banner now.
        // `guilds` is the tenant registry (GLOBAL_TABLES), scoped by its id.
        supabase.from('guilds').select('bot_removed_at').eq('id', req.guildId).maybeSingle(),
      ]);
      const botRemovedAt = (presence.data && presence.data.bot_removed_at) || null;
      // The same invite the onboarding flow uses, pinned to this guild's own
      // server so it can't be added somewhere else by mistake.
      const invite = botRemovedAt && process.env.DISCORD_CLIENT_ID
        ? `https://discord.com/oauth2/authorize?${new URLSearchParams({
          client_id: process.env.DISCORD_CLIENT_ID,
          scope: 'bot applications.commands',
          permissions: process.env.DISCORD_BOT_PERMISSIONS || '52224',
          guild_id: g.discord_guild_id,
          disable_guild_select: 'true',
        }).toString()}`
        : null;
      res.json({
        bot_removed_at: botRemovedAt,
        bot_invite_url: invite,
        channels: Boolean(g.roster_channel_id && g.loa_channel_id && g.announce_channel_id),
        member_roles: Array.isArray(g.member_role_ids) && g.member_role_ids.length > 0,
        event_schedule: schedules > 0,
        first_match: matches > 0,
      });
    } catch (err) {
      console.error('setup-status error:', err.message);
      res.status(500).json({ error: 'Could not load setup status.' });
    }
  });

  router.put('/settings', async (req, res) => {
    if (!guildSettings) return res.status(503).json({ error: 'Database not configured.' });
    try {
      // req.guild is the RESOLVED row for this request, not anything the body
      // supplied — which is what makes it impossible to aim this at another
      // tenant by posting a different id.
      const result = await guildSettings.save(req.guild, req.body, req.user);
      res.json(result);
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });
};
