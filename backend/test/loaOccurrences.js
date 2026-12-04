// One night off a recurring LOA (saas_018) — removing it, putting it back,
// and what the rest of the app then believes. No database.
//
// The bug this replaces cancelled the whole series from the X on one night,
// so the cases that matter most are the series surviving, and the party
// builder's "out tonight" list agreeing with what the member did.
//
// node:test, so a failure sets the exit code run.js checks.
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const createLoa = require('../loa');

const GUILD_A = { id: 'guild-a', timezone: 'America/New_York', day_start: '01:00' };
const GUILD_B = { id: 'guild-b', timezone: 'America/New_York', day_start: '01:00' };

// 2026-12-08 and 2026-12-15 are Tuesdays; 2026-12-09 is a Wednesday.
const TUE = '2026-12-08';
const NEXT_TUE = '2026-12-15';
const WED = '2026-12-09';

// ── A small in-memory Supabase ──────────────────────────────────────────────
// select / update / delete / insert with .eq filters (compared as strings),
// .order (no-op: rows are kept in id order), .range for fetchAll, and the
// single-row terminators. Enough for tenantDb's scoped calls.
let TABLES;
function fakeSupabase() {
  return {
    from(name) {
      const rows = (TABLES[name] ||= []);
      const state = { op: 'select', filters: [], payload: null, range: null };
      const matching = () => rows.filter((r) => state.filters.every(([f, v]) => String(r[f]) === String(v)));
      const run = () => {
        if (state.op === 'update') {
          const hit = matching();
          hit.forEach((r) => Object.assign(r, state.payload));
          return { data: hit.map((r) => ({ ...r })), error: null };
        }
        let hit = matching().map((r) => ({ ...r }));
        if (state.range) hit = hit.slice(state.range[0], state.range[1] + 1);
        return { data: hit, error: null };
      };
      const one = () => Promise.resolve({ data: run().data[0] || null, error: null });
      const q = {
        select: () => q,
        update: (payload) => { state.op = 'update'; state.payload = payload; return q; },
        eq: (f, v) => { state.filters.push([f, v]); return q; },
        in: () => q,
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

const recurring = (over = {}) => ({
  id: 'rec', guild_id: GUILD_A.id, discord_id: '111', display_name: 'Vex',
  type: 'recurring', day_of_week: 2, start_time: null, end_time: null,
  event_schedule_id: null, reason: 'work', skip_dates: [], ...over,
});

describe('removing and restoring one night', () => {
  let loa;
  beforeEach(() => {
    TABLES = {
      loa_entries: [
        recurring(),
        { id: 'range', guild_id: GUILD_A.id, discord_id: '111', type: 'range', start_date: TUE, end_date: NEXT_TUE, skip_dates: [] },
        recurring({ id: 'other-guild', guild_id: GUILD_B.id }),
      ],
    };
    loa = createLoa(fakeSupabase());
  });

  const row = (id) => TABLES.loa_entries.find((e) => e.id === id);

  test('removes just that night, and the series survives', async () => {
    const r = await loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: TUE, skip: true, discordId: '111', isAdmin: false });
    assert.equal(r.changed, true);
    assert.deepEqual(row('rec').skip_dates, [TUE]);
    assert.ok(row('rec'), 'the recurring entry is still there');
  });

  test('puts it back', async () => {
    row('rec').skip_dates = [TUE, NEXT_TUE];
    await loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: TUE, skip: false, discordId: '111', isAdmin: false });
    assert.deepEqual(row('rec').skip_dates, [NEXT_TUE]);
  });

  test('both directions are idempotent — a double click is not an error', async () => {
    row('rec').skip_dates = [TUE];
    const again = await loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: TUE, skip: true, discordId: '111', isAdmin: false });
    assert.equal(again.changed, false);
    const never = await loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: NEXT_TUE, skip: false, discordId: '111', isAdmin: false });
    assert.equal(never.changed, false);
    assert.deepEqual(row('rec').skip_dates, [TUE]);
  });

  test('stored sorted, whatever order nights are removed in', async () => {
    await loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: NEXT_TUE, skip: true, discordId: '111', isAdmin: false });
    await loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: TUE, skip: true, discordId: '111', isAdmin: false });
    assert.deepEqual(row('rec').skip_dates, [TUE, NEXT_TUE]);
  });

  test("another member can't, and nothing changes", async () => {
    await assert.rejects(
      loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: TUE, skip: true, discordId: '222', isAdmin: false }),
      (err) => err.status === 403,
    );
    assert.deepEqual(row('rec').skip_dates, []);
  });

  test('an officer with loa.admin can, and an owner id given as a number still counts', async () => {
    await loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: TUE, skip: true, discordId: '999', isAdmin: true });
    await loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: NEXT_TUE, skip: true, discordId: 111, isAdmin: false });
    assert.deepEqual(row('rec').skip_dates, [TUE, NEXT_TUE]);
  });

  test("another guild's LOA is not found, even with a matching discord_id", async () => {
    await assert.rejects(
      loa.setOccurrenceSkipped(GUILD_A, { id: 'other-guild', date: TUE, skip: true, discordId: '111', isAdmin: true }),
      (err) => err.status === 404,
    );
    assert.deepEqual(row('other-guild').skip_dates, []);
  });

  test('a night the rule never lands on is refused rather than stored', async () => {
    await assert.rejects(
      loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: WED, skip: true, discordId: '111', isAdmin: false }),
      (err) => err.status === 400,
    );
    assert.deepEqual(row('rec').skip_dates, []);
  });

  test('only a recurring LOA has nights to remove', async () => {
    await assert.rejects(
      loa.setOccurrenceSkipped(GUILD_A, { id: 'range', date: TUE, skip: true, discordId: '111', isAdmin: false }),
      (err) => err.status === 400,
    );
  });

  test('a malformed date is refused', async () => {
    await assert.rejects(
      loa.setOccurrenceSkipped(GUILD_A, { id: 'rec', date: '12/08/2026', skip: true, discordId: '111', isAdmin: false }),
      (err) => err.status === 400,
    );
  });
});

describe('what the party builder then sees', () => {
  let loa;
  beforeEach(() => {
    TABLES = { loa_entries: [recurring({ skip_dates: [TUE] })] };
    loa = createLoa(fakeSupabase());
  });

  const outOn = async (date) => (await loa.unavailableOn(GUILD_A, { date })).map((e) => e.discord_id);

  test('not out on the removed night', async () => {
    assert.deepEqual(await outOn(TUE), []);
  });

  test('still out every other week', async () => {
    assert.deepEqual(await outOn(NEXT_TUE), ['111']);
  });

  test('a removed night stays removed in the past — history is not rewritten', async () => {
    // The night page asks about finished nights too; a pruned exception would
    // put this member back on LOA for a night they turned up to.
    TABLES.loa_entries[0].skip_dates = ['2026-01-06'];
    assert.deepEqual(await outOn('2026-01-06'), []);
  });

  test('a stray skip_dates on a non-recurring entry is ignored', async () => {
    TABLES.loa_entries = [{ id: 'r', guild_id: GUILD_A.id, discord_id: '111', type: 'range', start_date: TUE, end_date: TUE, skip_dates: [TUE] }];
    assert.deepEqual(await outOn(TUE), ['111']);
  });

  test('a row read before saas_018 (no column) behaves as before', async () => {
    delete TABLES.loa_entries[0].skip_dates;
    assert.deepEqual(await outOn(TUE), ['111']);
  });
});
