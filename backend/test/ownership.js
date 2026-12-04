// Ownership — a member can change their own things, and nobody else's without
// the matching officer capability. No database.
//
// Three layers, because the rule lives in three places:
//   - canActFor(), behind every member route that takes a :discordId;
//   - the LOA and late-attendance modules, which check ownership themselves —
//     here against an in-memory table that applies the guild filter, so a
//     row in another guild can't be reached by id either;
//   - server.js, which can't be loaded in a test (it listens on require), so a
//     source check makes sure no write route with a :discordId in its path
//     ships without calling a check at all.
//
// node:test, so a failure sets the exit code run.js checks.
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { canActFor } = require('../permissions');
const createLoa = require('../loa');
const createLateAttendance = require('../lateAttendance');

const member = (id, permissions = []) => ({ id, username: `u${id}`, permissions });
const GUILD_A = { id: 'guild-a' };
const GUILD_B = { id: 'guild-b' };

describe('canActFor', () => {
  test('your own record, always — no capability needed', () => {
    assert.equal(canActFor(member('111'), '111', 'loot.awards'), true);
  });

  test("someone else's: refused without the capability", () => {
    assert.equal(canActFor(member('111'), '222', 'loot.awards'), false);
  });

  test("someone else's: allowed with exactly that capability", () => {
    assert.equal(canActFor(member('111', ['loot.awards']), '222', 'loot.awards'), true);
  });

  test("a different capability doesn't count", () => {
    assert.equal(canActFor(member('111', ['attendance', 'loot.currency']), '222', 'loot.awards'), false);
  });

  test('ids compare as strings, both ways', () => {
    // The inline checks this replaced were `req.user.id !== target`: a number
    // on either side refused the owner.
    assert.equal(canActFor({ id: 111, permissions: [] }, '111', 'loot.awards'), true);
    assert.equal(canActFor(member('111'), 111, 'loot.awards'), true);
    assert.equal(canActFor({ id: 111, permissions: [] }, '1110', 'loot.awards'), false);
  });

  test('no user, no id or no target is a refusal, never a match', () => {
    assert.equal(canActFor(null, '111', 'loot.awards'), false);
    assert.equal(canActFor({ permissions: [] }, undefined, 'loot.awards'), false, 'missing id must not equal missing target');
    assert.equal(canActFor(member('111'), '', 'loot.awards'), false);
    assert.equal(canActFor(member('111'), null, 'loot.awards'), false);
  });

  test('no capability named means owner-only', () => {
    assert.equal(canActFor(member('111', ['loot.awards']), '222', null), false);
  });

  test('a pre-capabilities admin session still counts, as userHas allows', () => {
    assert.equal(canActFor({ id: '111', isAdmin: true }, '222', 'loot.awards'), true);
    assert.equal(canActFor({ id: '111', isAdmin: false }, '222', 'loot.awards'), false);
  });
});

// ── A small in-memory Supabase ──────────────────────────────────────────────
// Enough of the builder for tenantDb's scoped select/delete/insert: filters
// compare as strings, and .select() after .delete() returns the deleted rows.
let TABLES;
function fakeSupabase() {
  return {
    from(name) {
      const rows = (TABLES[name] ||= []);
      const state = { op: 'select', filters: [], payload: null };
      const matching = () => rows.filter((r) => state.filters.every(([f, v]) => String(r[f]) === String(v)));
      const run = () => {
        if (state.op === 'insert') {
          [].concat(state.payload).forEach((r) => rows.push({ ...r }));
          return { data: null, error: null };
        }
        const hit = matching();
        if (state.op === 'delete') hit.forEach((r) => rows.splice(rows.indexOf(r), 1));
        return { data: hit.map((r) => ({ ...r })), error: null };
      };
      const one = () => Promise.resolve({ data: run().data[0] || null, error: null });
      const q = {
        select: () => q,
        insert: (payload) => { state.op = 'insert'; state.payload = payload; return q; },
        delete: () => { state.op = 'delete'; return q; },
        eq: (f, v) => { state.filters.push([f, v]); return q; },
        in: () => q,
        order: () => q,
        single: one,
        maybeSingle: one,
        then: (resolve, reject) => Promise.resolve(run()).then(resolve, reject),
      };
      return q;
    },
  };
}

describe('LOA cancel', () => {
  let loa;
  beforeEach(() => {
    TABLES = {
      loa_entries: [
        { id: 'mine', guild_id: GUILD_A.id, discord_id: '111', type: 'range', start_date: '2026-11-10', end_date: '2026-11-12' },
        { id: 'theirs', guild_id: GUILD_B.id, discord_id: '111', type: 'range', start_date: '2026-11-10', end_date: '2026-11-12' },
      ],
    };
    loa = createLoa(fakeSupabase());
  });

  test('another member cannot cancel it, and it stays', async () => {
    await assert.rejects(loa.cancel(GUILD_A, 'mine', '222', false), (err) => err.status === 403);
    assert.ok(TABLES.loa_entries.some((e) => e.id === 'mine'));
  });

  test('its owner can — even with the id as a number', async () => {
    await loa.cancel(GUILD_A, 'mine', 111, false);
    assert.ok(!TABLES.loa_entries.some((e) => e.id === 'mine'));
  });

  test('an officer with loa.admin can', async () => {
    await loa.cancel(GUILD_A, 'mine', '999', true);
    assert.ok(!TABLES.loa_entries.some((e) => e.id === 'mine'));
  });

  test("another guild's LOA can't be reached by id, even by an admin there", async () => {
    // Same discord_id, so an unscoped ownership check would pass.
    await assert.rejects(loa.cancel(GUILD_A, 'theirs', '111', true), (err) => err.status === 404);
    assert.ok(TABLES.loa_entries.some((e) => e.id === 'theirs'));
  });
});

describe('late attendance withdraw', () => {
  let late;
  beforeEach(() => {
    TABLES = {
      late_attendance_requests: [
        { id: 'r1', guild_id: GUILD_A.id, discord_id: '111', event_id: 'e1', status: 'pending' },
        { id: 'r2', guild_id: GUILD_A.id, discord_id: '111', event_id: 'e2', status: 'approved' },
        { id: 'r3', guild_id: GUILD_B.id, discord_id: '111', event_id: 'e3', status: 'pending' },
      ],
      audit_log: [],
    };
    late = createLateAttendance(fakeSupabase());
  });

  test("another member's request: refused, and it stays", async () => {
    await assert.rejects(late.cancel(GUILD_A, 'r1', '222'), (err) => err.status === 404);
    assert.ok(TABLES.late_attendance_requests.some((r) => r.id === 'r1'));
  });

  test('your own pending request: withdrawn, and the withdrawal audited', async () => {
    await late.cancel(GUILD_A, 'r1', '111');
    assert.ok(!TABLES.late_attendance_requests.some((r) => r.id === 'r1'));
    assert.equal(TABLES.audit_log.length, 1);
    assert.equal(TABLES.audit_log[0].guild_id, GUILD_A.id);
  });

  test("already decided: can't be withdrawn, even by its owner", async () => {
    await assert.rejects(late.cancel(GUILD_A, 'r2', '111'), (err) => err.status === 404);
    assert.ok(TABLES.late_attendance_requests.some((r) => r.id === 'r2'));
  });

  test("your own request in another guild can't be reached through this one", async () => {
    await assert.rejects(late.cancel(GUILD_A, 'r3', '111'), (err) => err.status === 404);
    assert.ok(TABLES.late_attendance_requests.some((r) => r.id === 'r3'));
  });
});

// ── server.js: every :discordId write route checks who is asking ───────────
// A source check, because server.js starts listening when required. Crude by
// design: it looks for the call, not at what the call decides — the tests
// above cover that. What it catches is a new route that forgets the check
// entirely, which is the realistic way this breaks.
describe('server.js member routes', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const ROUTE = /^app\.(get|put|post|patch|delete)\('(\/api\/[^']*:discordId[^']*)'/gm;
  const routes = [...src.matchAll(ROUTE)].map((m) => {
    // The handler runs to the next top-level route; the check must come in its
    // first few lines, before any read or write.
    const rest = src.slice(m.index);
    const next = rest.slice(1).search(/^app\.(get|put|post|patch|delete|use)\(/m);
    const handler = next === -1 ? rest : rest.slice(0, next + 1);
    return { method: m[1].toUpperCase(), path: m[2], head: handler.split('\n').slice(0, 8).join('\n') };
  });

  // What counts as checking: the ownership rule, or an officer-only gate.
  const CHECKS = /canActFor\(req\.user|requireSignupOfficer\(req|userHas\(req\.user/;

  test('found the routes (the pattern still matches server.js)', () => {
    assert.ok(routes.length >= 3, `only found ${routes.length}`);
  });

  test('each write route checks who is asking before doing anything', () => {
    const unchecked = routes
      .filter((r) => r.method !== 'GET')
      .filter((r) => !CHECKS.test(r.head))
      .map((r) => `${r.method} ${r.path}`);
    assert.deepEqual(unchecked, []);
  });

  test('none of them compares ids by hand any more', () => {
    const inline = routes.filter((r) => /req\.user\.id\s*!==?/.test(r.head)).map((r) => `${r.method} ${r.path}`);
    assert.deepEqual(inline, []);
  });
});
