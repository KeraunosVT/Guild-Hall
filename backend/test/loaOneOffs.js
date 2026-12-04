// LOA for one one-off event (saas_019) — filing it, and who then counts as out
// for which event. No database.
//
// Before this, a one-off had no LOA of its own, and asked about a one-off the
// app counted every event LOA that night: out for the 8pm raid read as out for
// the 6pm one-off too, so that member was skipped by its reminder and shown as
// away on its signup. The scope cases below are the fix.
//
// node:test, so a failure sets the exit code run.js checks.
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const createLoa = require('../loa');
const { loaInScope, clockInGuildTz } = createLoa;

const GUILD = { id: 'guild-a', timezone: 'America/New_York', day_start: '01:00' };
const OTHER = { id: 'guild-b', timezone: 'America/New_York', day_start: '01:00' };
const TUE = '2026-12-08';

// ── A small in-memory Supabase ──────────────────────────────────────────────
let TABLES;
let nextId = 1;
function fakeSupabase() {
  return {
    from(name) {
      const rows = (TABLES[name] ||= []);
      const state = { op: 'select', filters: [], inFilter: null, payload: null, range: null, inserted: null };
      const matching = () => rows.filter((r) => state.filters.every(([f, v]) => String(r[f]) === String(v))
        && (!state.inFilter || state.inFilter[1].map(String).includes(String(r[state.inFilter[0]]))));
      const run = () => {
        if (state.op === 'insert') {
          if (!state.inserted) {
            state.inserted = [].concat(state.payload).map((r) => ({ id: `new-${nextId++}`, ...r }));
            rows.push(...state.inserted);
          }
          return { data: state.inserted.map((r) => ({ ...r })), error: null };
        }
        let hit = matching().map((r) => ({ ...r }));
        if (state.range) hit = hit.slice(state.range[0], state.range[1] + 1);
        return { data: hit, error: null };
      };
      const one = () => Promise.resolve({ data: run().data[0] || null, error: null });
      const q = {
        select: () => q,
        insert: (payload) => { state.op = 'insert'; state.payload = payload; return q; },
        eq: (f, v) => { state.filters.push([f, v]); return q; },
        in: (f, vals) => { state.inFilter = [f, vals]; return q; },
        order: () => q,
        range: (from, to) => { state.range = [from, to]; return Promise.resolve(run()); },
        single: one,
        maybeSingle: one,
        then: (resolve, reject) => Promise.resolve(run()).then(resolve, reject),
      };
      return q;
    },
  };
}

const SCHED_RAID = { id: 'raid', guild_id: GUILD.id, name: 'Raid', day_of_week: 2, event_time: '20:00' };
// 6pm Eastern on Tue 8 Dec = 23:00 UTC.
const ONE_OFF = { id: 'arena', guild_id: GUILD.id, event_schedule_id: null, event_date: TUE, title: 'Arena night', starts_at: '2026-12-08T23:00:00.000Z' };
const ONE_OFF_2 = { id: 'boss', guild_id: GUILD.id, event_schedule_id: null, event_date: TUE, title: 'World boss', starts_at: '2026-12-08T23:00:00.000Z' };
const WEEKLY_NIGHT = { id: 'raid-tue', guild_id: GUILD.id, event_schedule_id: 'raid', event_date: TUE, title: 'Raid', starts_at: '2026-12-09T01:00:00.000Z' };
const FOREIGN = { id: 'theirs', guild_id: OTHER.id, event_schedule_id: null, event_date: TUE, title: 'Not yours', starts_at: '2026-12-08T23:00:00.000Z' };

const base = { discordId: '111', displayName: 'Vex', reason: 'work' };

describe('filing an LOA for a one-off', () => {
  let loa;
  beforeEach(() => {
    TABLES = { event_schedule: [SCHED_RAID], event_signups: [ONE_OFF, WEEKLY_NIGHT, FOREIGN], loa_entries: [] };
    loa = createLoa(fakeSupabase());
  });

  test('files against the signup, names it, and takes its date', async () => {
    const r = await loa.submitEvent(GUILD, { ...base, signupId: 'arena' });
    const row = TABLES.loa_entries[0];
    assert.equal(row.signup_id, 'arena');
    assert.equal(row.event_schedule_id, null);
    assert.equal(row.event_date, TUE);
    assert.equal(r.eventName, 'Arena night', 'the announcement names the one-off');
    assert.equal(r.eventDate, TUE);
  });

  test('a night of a weekly event files against the weekly event, as picking it does', async () => {
    const r = await loa.submitEvent(GUILD, { ...base, signupId: 'raid-tue' });
    const row = TABLES.loa_entries[0];
    assert.equal(row.event_schedule_id, 'raid');
    assert.ok(!('signup_id' in row), 'no signup_id written for a weekly night');
    assert.equal(r.eventName, 'Raid');
  });

  test('an ordinary LOA writes no signup_id at all (works before saas_019)', async () => {
    await loa.submitEvent(GUILD, { ...base, eventDate: TUE, eventScheduleId: 'raid' });
    assert.ok(!('signup_id' in TABLES.loa_entries[0]));
  });

  test("another guild's signup is not found, and nothing is filed", async () => {
    await assert.rejects(loa.submitEvent(GUILD, { ...base, signupId: 'theirs' }), (err) => err.status === 404);
    assert.equal(TABLES.loa_entries.length, 0);
  });

  test('a date that disagrees with the occurrence is refused — a stale page', async () => {
    await assert.rejects(loa.submitEvent(GUILD, { ...base, signupId: 'arena', eventDate: '2026-12-15' }), (err) => err.status === 400);
  });

  test('still needs a reason', async () => {
    await assert.rejects(loa.submitEvent(GUILD, { ...base, reason: '', signupId: 'arena' }), (err) => err.status === 400);
  });
});

describe('who counts as out, for which event', () => {
  let loa;
  const out = async (q) => (await loa.unavailableOn(GUILD, { date: TUE, ...q })).map((e) => e.discord_id).sort();
  beforeEach(() => {
    TABLES = {
      event_schedule: [SCHED_RAID],
      event_signups: [ONE_OFF, ONE_OFF_2, WEEKLY_NIGHT],
      loa_entries: [
        { id: '1', guild_id: GUILD.id, discord_id: 'raid-only', type: 'event', event_date: TUE, event_schedule_id: 'raid' },
        { id: '2', guild_id: GUILD.id, discord_id: 'arena-only', type: 'event', event_date: TUE, event_schedule_id: null, signup_id: 'arena' },
        { id: '3', guild_id: GUILD.id, discord_id: 'boss-only', type: 'event', event_date: TUE, event_schedule_id: null, signup_id: 'boss' },
        { id: '4', guild_id: GUILD.id, discord_id: 'whole-night', type: 'range', start_date: TUE, end_date: TUE },
        // Out from 9pm: after a 6pm one-off, during the 8pm raid? No — 8pm is before 9pm.
        { id: '5', guild_id: GUILD.id, discord_id: 'from-9pm', type: 'event', event_date: TUE, event_schedule_id: null, start_time: '21:00' },
        // Out 5pm–7pm: covers the 6pm one-off.
        { id: '6', guild_id: GUILD.id, discord_id: 'five-to-seven', type: 'event', event_date: TUE, event_schedule_id: null, start_time: '17:00', end_time: '19:00' },
      ],
    };
    loa = createLoa(fakeSupabase());
  });

  test('asked about a one-off: its own LOA, whole-night ones and covering windows — not the raid', async () => {
    assert.deepEqual(await out({ signupId: 'arena' }), ['arena-only', 'five-to-seven', 'whole-night']);
  });

  test("another one-off the same night, at the same time, doesn't share LOAs", async () => {
    assert.deepEqual(await out({ signupId: 'boss' }), ['boss-only', 'five-to-seven', 'whole-night']);
  });

  test("asked about the weekly raid's night: the raid's LOA counts, the one-offs' don't", async () => {
    assert.deepEqual(await out({ eventScheduleId: 'raid' }), ['raid-only', 'whole-night']);
    // Same answer when the caller has the raid's signup rather than its schedule id.
    assert.deepEqual(await out({ signupId: 'raid-tue' }), ['raid-only', 'whole-night']);
  });

  test('asked about the whole night: everyone with any LOA that night', async () => {
    assert.deepEqual(await out({}), ['arena-only', 'boss-only', 'five-to-seven', 'from-9pm', 'raid-only', 'whole-night']);
  });

  test('an unknown signup id answers for the whole night rather than failing', async () => {
    assert.deepEqual(await out({ signupId: 'gone' }),
      ['five-to-seven', 'from-9pm', 'raid-only', 'whole-night'],
      "a one-off's own LOA isn't matched to a different (missing) id");
  });
});

describe('the pieces', () => {
  test("a one-off's time is read on the guild's clock", () => {
    assert.equal(clockInGuildTz('2026-12-08T23:00:00.000Z', GUILD), '18:00');
    assert.equal(clockInGuildTz('2026-07-08T22:00:00.000Z', GUILD), '18:00', 'summer time too');
    assert.equal(clockInGuildTz('2026-12-09T05:30:00.000Z', GUILD), '00:30', 'after midnight, 24-hour');
    assert.equal(clockInGuildTz(null, GUILD), null);
    assert.equal(clockInGuildTz('not a date', GUILD), null);
  });

  test('loaInScope, case by case', () => {
    const weekly = { event_schedule_id: 'raid' };
    const mine = { signup_id: 'arena' };
    const any = {};
    assert.equal(loaInScope(weekly, { oneOff: true, signupId: 'arena' }), false);
    assert.equal(loaInScope(mine, { oneOff: true, signupId: 'arena' }), true);
    assert.equal(loaInScope(mine, { oneOff: true, signupId: 'boss' }), false);
    assert.equal(loaInScope(any, { oneOff: true, signupId: 'arena' }), true);
    assert.equal(loaInScope(mine, { eventScheduleId: 'raid' }), false);
    assert.equal(loaInScope(mine, {}), true);
    assert.equal(loaInScope(weekly, { eventScheduleId: 'raid' }), true);
    assert.equal(loaInScope(weekly, { eventScheduleId: 'other' }), false);
    assert.equal(loaInScope({ signup_id: 'arena' }, { signupId: 'arena' }), true, 'ids compare as strings');
  });
});
