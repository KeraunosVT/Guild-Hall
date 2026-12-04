// backend/admin/signups.js — the party builder's read-only view of who signed up.
// Every signup write lives at /api/signups in server.js.
const { todayInGuildTz } = require('../loa');

module.exports = function registerSignups(router, ctx) {
  const { signups } = ctx;

  // ── Signups: read-only feed for the party builder ───────────────────────────
  // Sibling of /loa/unavailable, matched on the same (date, event) pair so the
  // two line up on the same night by construction. Read-only: the builder shows
  // who's coming and can seed parties from it, but every signup WRITE lives at
  // /api/signups — this endpoint cannot change anyone's standing.
  //
  // Gated on 'parties' rather than 'attendance' (see permissions.js): the page
  // fetches this on load, so an officer granted parties alone would otherwise
  // watch their own board 403 on a request they never made.
  router.get('/signups', async (req, res) => {
    if (!signups) return res.status(503).json({ error: 'Database not configured.' });
    const date = req.query.date || todayInGuildTz(req.guild);
    try {
      const signup = await signups.forOccasion(req.guild, { date, eventScheduleId: req.query.event || null });
      res.json({ date, signup });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Failed to load signups.' });
    }
  });
};
