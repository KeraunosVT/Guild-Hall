// backend/admin/attendance.js — logging a night from a voice channel, the
// night's own page, late-attendance decisions, and attendance rates.
const crypto = require('crypto');
const { fetchAll } = require('../pagedRead');

module.exports = function registerAttendance(router, ctx) {
  const {
    supabase, gateway, identities, dbFor,
    attendance, lateAttendance, eventDetail, attendanceWindow,
  } = ctx;

  // ── Attendance: voice-channel snapshots ──────────────────────────────────────
  router.get('/voice-channels', (req, res) => {
    if (!gateway) return res.status(503).json({ error: 'Discord gateway not available.' });
    // The configured channel rides along with the list because the attendance
    // page has no picker any more — it snaps whatever Guild Settings names, and
    // only needs the list to put a name to the id. Reading it from /settings
    // instead would 403 for an officer holding 'attendance' but not 'settings',
    // which is most of them.
    res.json({
      channels: gateway.listVoiceChannels(req.guild),
      configured_id: (req.guild && req.guild.attendance_voice_channel_id) || null,
    });
  });

  router.get('/voice-channels/:id/members', async (req, res) => {
    if (!gateway) return res.status(503).json({ error: 'Discord gateway not available.' });
    const members = gateway.getVoiceMembers(req.guild, req.params.id);
    // Prefer the guild's mapped display name (player_identities) over whatever
    // nickname/username Discord happens to show, same as /api/admin/members.
    if (supabase && members.length > 0) {
      const ids = await identities.load(req.guildId);
      members.forEach((m) => { m.name = ids.displayNameFor(m.id, m.name); });
    }
    res.json({ members });
  });

  router.get('/events', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { window, since } = attendanceWindow(req);

    // Every read here is paged: one attendance row per member per night passes
    // PostgREST's 1,000-row cap within weeks, and a capped read doesn't fail —
    // it just undercounts the attendees column.
    let data;
    try {
      data = await fetchAll(() => {
        let q = dbFor(req)
          .from('events').select('id, title, event_date, created_at, roster_id')
          .order('event_date', { ascending: false }).order('id');
        // An undated event has no night to place in a window, so it only appears
        // under "all" — silently dropping it from every filtered view would make
        // it look deleted.
        if (since) q = q.gte('event_date', since);
        return q;
      }, { label: 'events' });
    } catch (err) {
      console.error('Events list error:', err.message);
      return res.status(500).json({ error: 'Failed to load events.' });
    }

    const eventIds = data.map((e) => e.id);
    let countMap = {};
    let withParty = new Set();
    if (eventIds.length > 0) {
      // party_layout is a whole roster blob per event, far too heavy to project
      // into a list — so the "has a party" flag comes from a second query that
      // returns nothing but ids. Asked of party_layout rather than roster_id
      // because deleting a saved roster nulls the breadcrumb while leaving the
      // frozen copy intact, and the event does still have its party.
      let att, parties;
      try {
        [att, parties] = await Promise.all([
          fetchAll(() => dbFor(req).from('event_attendance').select('event_id')
            .in('event_id', eventIds).order('id'), { label: 'event_attendance' }),
          fetchAll(() => dbFor(req).from('events').select('id')
            .in('id', eventIds).not('party_layout', 'is', null).order('id'), { label: 'events' }),
        ]);
      } catch (err) {
        console.error('Events list counts error:', err.message);
        return res.status(500).json({ error: 'Failed to load events.' });
      }
      att.forEach((a) => { countMap[a.event_id] = (countMap[a.event_id] || 0) + 1; });
      withParty = new Set(parties.map((p) => String(p.id)));
    }

    res.json({
      window,
      since,
      events: data.map((e) => ({ ...e, has_party: withParty.has(String(e.id)), attendees: countMap[e.id] || 0 })),
    });
  });

  // A logged night, in full. The assembly lives in eventDetail.js because the
  // member-facing route in server.js has to return the same night — see that
  // module's header for why a second implementation was not an option.
  router.get('/events/:id', async (req, res) => {
    if (!eventDetail) return res.status(503).json({ error: 'Database not configured.' });
    try {
      res.json(await eventDetail.detail(req.guild, req.params.id, { viewerId: req.user.id, officer: true }));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Failed to load that event.' });
    }
  });

  // Add people to a night after the fact, without going through a request.
  // This is an officer correcting the record they own — the request flow exists
  // for MEMBERS, who may not write their own attendance, and routing an officer
  // through an approval queue they are the only approver of is theatre.
  router.post('/events/:id/attendees', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const ids = [...new Set((Array.isArray(req.body?.discord_ids) ? req.body.discord_ids : [])
      .map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!ids.length) return res.status(400).json({ error: 'Nobody selected.' });

    const { data: event } = await dbFor(req).from('events').select('id').eq('id', req.params.id).maybeSingle();
    if (!event) return res.status(404).json({ error: 'Event not found.' });

    // Skip anyone already on the list rather than failing the whole batch:
    // selecting a row that was already attended is a misclick, not an error,
    // and it must not cost the other nine.
    const { data: existing } = await dbFor(req).from('event_attendance')
      .select('discord_id').eq('event_id', event.id).in('discord_id', ids);
    const have = new Set((existing || []).map((r) => String(r.discord_id)));
    const toAdd = ids.filter((id) => !have.has(id));
    if (!toAdd.length) return res.json({ added: 0, skipped: ids.length });

    const idMap = await identities.load(req.guildId);
    const now = new Date().toISOString();
    const { error } = await dbFor(req).from('event_attendance').insert(toAdd.map((id) => ({
      id: crypto.randomUUID(), event_id: event.id, discord_id: id,
      display_name: String(idMap.displayNameFor(id) || '').slice(0, 120) || null,
      joined_at: now, source: 'late',
    })));
    if (error) { console.error('Add attendees error:', error.message); return res.status(500).json({ error: 'Failed to add them.' }); }
    res.json({ added: toAdd.length, skipped: ids.length - toAdd.length });
  });

  // Remove one person from a night. The counterpart of the above: a snapshot
  // catches whoever was sitting in the channel, including someone who joined to
  // ask a question and left.
  router.delete('/events/:id/attendees/:discordId', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { error } = await dbFor(req).from('event_attendance').delete()
      .eq('event_id', req.params.id).eq('discord_id', req.params.discordId);
    if (error) { console.error('Remove attendee error:', error.message); return res.status(500).json({ error: 'Failed to remove them.' }); }
    res.json({ ok: true });
  });

  router.post('/events', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { title, event_date, event_schedule_id, attendees, roster_id } = req.body || {};

    let result;
    try {
      result = await attendance.createEvent(req.guild, {
        title, eventDate: event_date, eventScheduleId: event_schedule_id, attendees,
        // Undefined means "work it out from the night"; null means the officer
        // deliberately chose no party. Distinguished rather than collapsed, so
        // a guild that doesn't use the party builder isn't nagged by an
        // auto-match it never asked for.
        rosterId: roster_id,
      });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message || 'Failed to create event.' });
    }

    res.json(result);

    // Best-effort — DMs go out after responding so a slow/failed Discord send
    // can't delay or break the save itself.
    if (gateway) gateway.notifyAttendance(attendees, title, event_date).catch(() => {});
  });

  // ── Late attendance: the officer queue ──────────────────────────────────────
  // Members ask at /api/attendance/late (outside the admin area — asking is not
  // an officer action); officers decide here. Both paths run through
  // lateAttendance.js so the 24-hour window and the approve-once guarantee are
  // stated in exactly one place.
  //
  // No new permission key: '/attendance' already maps to 'attendance' in
  // permissions.js, and adding a key would start it granted to nobody and lock
  // every granular officer out of a feature they already have rights to.
  router.get('/attendance/late-requests', async (req, res) => {
    if (!lateAttendance) return res.status(503).json({ error: 'Database not configured.' });
    try {
      res.json({ requests: await lateAttendance.list(req.guild, { status: req.query.status || 'pending' }) });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Failed to load late requests.' });
    }
  });

  router.patch('/attendance/late-requests/:id', async (req, res) => {
    if (!lateAttendance) return res.status(503).json({ error: 'Database not configured.' });
    const { status } = req.body || {};
    let decided;
    try {
      decided = await lateAttendance.decide(req.guild, req.params.id, status, {
        id: req.user.id, name: req.user.username,
      });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message || 'Failed to record that decision.' });
    }

    res.json({ ok: true, status: decided.status });

    // Tell them after answering, never before: Discord is a third party that
    // can be slow or down, and a successful decision must not look like a
    // failure because a DM took eight seconds.
    if (gateway) {
      gateway.notifyLateAttendance(req.guild, decided).catch((err) => {
        console.error('Late attendance DM failed:', err.message);
      });
    }
  });

  // One-time (re-runnable) fix for attendance rows saved before snapshots resolved
  // display names against player_identities — updates any that now have a mapping.
  router.post('/attendance/backfill-names', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const ids = await identities.load(req.guildId);

    let rows;
    try {
      rows = await fetchAll(() => dbFor(req).from('event_attendance')
        .select('id, discord_id, display_name').order('id'), { label: 'event_attendance' });
    } catch (err) {
      return res.status(500).json({ error: 'Failed to load attendance records.' });
    }

    const toFix = rows.filter((r) => {
      const mapped = ids.displayNameFor(r.discord_id);
      return mapped && mapped !== r.display_name;
    });
    const results = await Promise.all(toFix.map((r) =>
      dbFor(req).from('event_attendance').update({ display_name: ids.displayNameFor(r.discord_id) }).eq('id', r.id)
    ));
    const failed = results.filter((r) => r.error).length;
    if (failed > 0) console.error(`Attendance backfill: ${failed} row(s) failed to update.`);

    res.json({ checked: rows.length, updated: toFix.length - failed });
  });

  router.get('/attendance-stats', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { window, since } = attendanceWindow(req);
    try {
      const evts = await fetchAll(() => {
        let eq = dbFor(req).from('events').select('id').order('id');
        if (since) eq = eq.gte('event_date', since);
        return eq;
      }, { label: 'events' });
      const totalEvents = evts.length;
      if (totalEvents === 0) return res.json({ window, since, totalEvents: 0, members: [] });

      // Both halves narrowed by the same window, always. Filtering the
      // denominator without filtering the numerator is how a member ends up
      // with a 300% attendance rate for the last week. Paged for the same
      // reason: a numerator cut off at 1,000 rows is a rate that quietly
      // understates everyone once the guild has a few weeks of history.
      const att = await fetchAll(() => {
        let aq = dbFor(req).from('event_attendance').select('discord_id, display_name').order('id');
        if (since) aq = aq.in('event_id', evts.map((e) => e.id));
        return aq;
      }, { label: 'event_attendance' });

      const map = {};
      att.forEach((a) => {
        if (!map[a.discord_id]) map[a.discord_id] = { discord_id: a.discord_id, display_name: a.display_name, attended: 0 };
        map[a.discord_id].attended++;
        if (a.display_name) map[a.discord_id].display_name = a.display_name;
      });

      const members = Object.values(map)
        .map((m) => ({ ...m, rate: Math.round((m.attended / totalEvents) * 100) }))
        .sort((a, b) => b.rate - a.rate || a.display_name.localeCompare(b.display_name));

      res.json({ window, since, totalEvents, members });
    } catch (err) {
      console.error('Attendance stats error:', err.message);
      res.status(500).json({ error: 'Failed to compute attendance stats.' });
    }
  });

  router.delete('/events/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    await dbFor(req).from('event_attendance').delete().eq('event_id', req.params.id);
    const { error } = await dbFor(req).from('events').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: 'Failed to delete event.' });
    res.json({ ok: true });
  });
};
