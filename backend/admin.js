// backend/admin.js — the officer API, mounted at /api/admin behind requireAdminArea.
//
// This file builds the services every feature shares and hands them to the
// feature files in ./admin/, each of which registers its routes onto this one
// router. Registering onto the same router (rather than mounting sub-routers)
// keeps router.stack flat, so the route table reads the same as it did when
// this was one file. Access is decided by route prefix in permissions.js, so
// moving a route between files changes nothing about who can call it.
//
// Every feature file reaches the database through ctx.dbFor(req), never a
// client of its own: admin.js is built once at boot, so the guild can only come
// from the request. test/leakAudit.js scans ./admin/ as well as this folder.
const express = require('express');
const { listMembers } = require('./discord');
const createLoa = require('./loa');
const { todayInGuildTz } = createLoa;
const createAttendance = require('./attendance');
const createLateAttendance = require('./lateAttendance');
const createEventDetail = require('./eventDetail');
const createEventSignups = require('./eventSignups');
const createGuildSettings = require('./guildSettings');
const { tenantDb } = require('./tenantDb');

// In registration order. Prefixes don't overlap between files, so the order
// only matters within a file, where each keeps the order it always had.
const FEATURES = [
  require('./admin/members'),
  require('./admin/loot'),
  require('./admin/lootCurrency'),
  require('./admin/shardPriority'),
  require('./admin/lootItems'),
  require('./admin/names'),
  require('./admin/parties'),
  require('./admin/warRecord'),
  require('./admin/attendance'),
  require('./admin/signups'),
  require('./admin/schedule'),
  require('./admin/settings'),
];

module.exports = function createAdminRouter(supabase, gateway, lootCatalog, identities, geminiQuota = require('./geminiQuota')(), billing = null) {
  const router = express.Router();
  // Guild-scoped client for this request. admin.js is built once at boot, so the
  // guild can only come from the request — never from a module constant.
  const dbFor = (req) => tenantDb(supabase, req.guildId);

  // Past names collapse onto the current tag; used for the guild-scoped RPCs.
  const aliasesOf = (guild) => {
    const list = Array.isArray(guild && guild.aliases) ? guild.aliases.filter(Boolean) : [];
    return list.length ? list : [guild && guild.tag].filter(Boolean);
  };

  const attendance = supabase ? createAttendance(supabase) : null;
  const lateAttendance = supabase ? createLateAttendance(supabase, identities) : null;
  // identities is passed so LOA names resolve to the site alias, matching
  // what the website and the /loa command show.
  const loa = supabase ? createLoa(supabase, identities) : null;
  const signups = supabase ? createEventSignups(supabase, identities) : null;
  const guildSettings = supabase ? createGuildSettings(supabase) : null;
  // One assembler for a logged night, shared with the member-facing route in
  // server.js. The officer flag decides what is redacted, never what is
  // computed — see the header of eventDetail.js.
  const eventDetail = supabase
    ? createEventDetail(supabase, { identities, loa, signups, lateAttendance, listMembers })
    : null;

  // How far back the attendance page is looking. Shared by /events and
  // /attendance-stats deliberately: the list and the rate sidebar sit next to
  // each other, and two copies of this arithmetic is how they come to disagree
  // about what "the last two weeks" means.
  //
  // The cutoff is computed from the guild's own today (loa.todayInGuildTz, which
  // honours timezone and day_start), not from the server's clock — a night that
  // ran past midnight belongs to the evening it started in, and a UTC date here
  // would drop or include that event depending on where the server happens to
  // be hosted.
  const WINDOW_DAYS = { 7: 7, 14: 14, 30: 30 };
  const attendanceWindow = (req) => {
    const raw = String(req.query.window ?? '30').trim();
    if (raw === 'all') return { window: 'all', since: null };
    const days = WINDOW_DAYS[raw] || 30;
    const [y, m, d] = todayInGuildTz(req.guild).split('-').map(Number);
    // days - 1 so "7 days" includes today and the six nights before it, rather
    // than seven nights plus today.
    const since = new Date(Date.UTC(y, m - 1, d - (days - 1))).toISOString().slice(0, 10);
    return { window: String(days), since, days };
  };

  router.get('/whoami', (req, res) => {
    res.json({ admin: true, username: req.user.username });
  });

  const ctx = {
    supabase, gateway, lootCatalog, identities, geminiQuota, billing,
    dbFor, aliasesOf, attendanceWindow,
    attendance, lateAttendance, loa, signups, guildSettings, eventDetail,
  };
  for (const register of FEATURES) register(router, ctx);

  return router;
};
