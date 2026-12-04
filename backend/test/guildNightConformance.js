// Guild-night conformance — the rule exists twice, and this fails if the two
// copies ever disagree. No database.
//
// backend/loa.js and frontend/src/timeUtils.js both decide which night an event
// belongs to (a 00:30 Sunday boss is Saturday night's), where it sorts within
// the night, and what "today" is. A drift between them doesn't error: the
// calendar shows a night the server then files under another date, or the
// party builder checks LOAs for the wrong evening.
//
// ── WHY THEY AREN'T ONE FILE ────────────────────────────────────────────────
// A shared/guildNight.js read by both was tried in Gear Gap, which this hall
// was forked from. As CommonJS, `vite build` rejects it, and the build fix
// leaves the dev server serving `module.exports` to the browser. As ESM, the
// CommonJS backend can't require() it below Node 22.12. So two copies stay,
// and this test is what keeps them one rule.
//
// ── WHY EVERY CHECK RUNS PER GUILD ──────────────────────────────────────────
// The two sides learn a guild's rules differently. The backend is handed the
// guilds row on every call, since one process serves many guilds; the browser
// is configured once per guild by configureGuildTime(). So each check runs
// across several timezone/rollover pairs, and across a guild SWITCH — the
// browser's state is the one place an earlier guild's rule can linger.
//
// node:test, so a failure sets the exit code run.js checks.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const be = require('../loa');

let fe; // the frontend module, imported dynamically (it is ESM)

before(async () => {
  fe = await import(pathToFileURL(
    path.join(__dirname, '..', '..', 'frontend', 'src', 'timeUtils.js'),
  ).href);
});

// The browser reaches a guild through GET /api/guild, which sends day_start as
// `dayStart`; the backend gets the guilds row itself.
const configure = (g) => fe.configureGuildTime({ timezone: g.timezone, dayStart: g.day_start });

const GUILDS = [
  { name: 'default', timezone: 'America/New_York', day_start: '01:00' },
  { name: 'late rollover', timezone: 'America/New_York', day_start: '04:00' },
  { name: 'midnight rollover', timezone: 'Europe/London', day_start: '00:00' },
  { name: 'half-hour rollover', timezone: 'Australia/Sydney', day_start: '02:30' },
  { name: 'half-hour zone', timezone: 'Asia/Kolkata', day_start: '01:00' },
  { name: 'quarter-hour zone', timezone: 'Pacific/Chatham', day_start: '05:00' },
  // Values the guilds row can hold but neither side accepts: both must fall
  // back to the same defaults.
  { name: 'unpadded day_start', timezone: 'America/Chicago', day_start: '1:00' },
  { name: 'blank fields', timezone: '', day_start: '' },
  { name: 'null fields', timezone: null, day_start: null },
];

// Every half hour of the clock, finer than any event time in use, plus the
// quarter hours either side of each rollover above.
const CLOCK = [
  ...Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`),
  '00:15', '00:45', '02:15', '02:45', '03:45', '04:15', '04:45', '05:15', '23:45',
];

// Runs `check` with the browser configured for `g`, preceded by a guild with a
// very different rollover — so a value left over from the last guild shows up
// as a mismatch instead of passing by coincidence.
function asGuild(g, check) {
  configure({ timezone: 'Pacific/Chatham', day_start: '05:00' });
  configure(g);
  return check();
}

describe('backend and frontend agree on the guild night, per guild', () => {
  for (const g of GUILDS) {
    test(`daySlot, guildDayOfWeek and isAfterMidnight — ${g.name}`, () => asGuild(g, () => {
      const mismatches = [];
      for (const t of CLOCK) {
        if (be.daySlot(t, g) !== fe.daySlot(t)) mismatches.push(`daySlot ${t}`);
        if (be.isAfterMidnight(t, g) !== fe.isAfterMidnight(t)) mismatches.push(`isAfterMidnight ${t}`);
        for (let dow = 0; dow < 7; dow += 1) {
          if (be.guildDayOfWeek(dow, t, g) !== fe.guildDayOfWeek(dow, t)) mismatches.push(`guildDayOfWeek ${dow} ${t}`);
        }
      }
      for (const empty of [null, undefined, '']) {
        if (be.isAfterMidnight(empty, g) !== fe.isAfterMidnight(empty)) mismatches.push(`isAfterMidnight ${empty}`);
        for (let dow = 0; dow < 7; dow += 1) {
          if (be.guildDayOfWeek(dow, empty, g) !== fe.guildDayOfWeek(dow, empty)) mismatches.push(`guildDayOfWeek ${dow} ${empty}`);
        }
      }
      assert.deepEqual(mismatches.slice(0, 20), []);
    }));
  }

  test('a 00:30 Sunday event is Saturday night on both sides at the default rollover', () => asGuild(GUILDS[0], () => {
    assert.equal(be.guildDayOfWeek(0, '00:30', GUILDS[0]), 6);
    assert.equal(fe.guildDayOfWeek(0, '00:30'), 6);
    // The whole point of daySlot: as text, '00:30' < '21:00'.
    assert.ok(be.daySlot('00:30', GUILDS[0]) > be.daySlot('21:00', GUILDS[0]));
    assert.ok(fe.daySlot('00:30') > fe.daySlot('21:00'));
  }));

  test('a 04:00 rollover moves both sides the same way', () => {
    const g = GUILDS[1];
    asGuild(g, () => {
      assert.equal(be.isAfterMidnight('02:00', g), true);
      assert.equal(fe.isAfterMidnight('02:00'), true);
      assert.equal(be.isAfterMidnight('05:00', g), false);
      assert.equal(fe.isAfterMidnight('05:00'), false);
    });
  });
});

describe('todayInGuildTz agrees at every half hour, DST changes included', () => {
  // Frozen clock: comparing at "now" only proves the two agree at one instant,
  // and the interesting instants are either side of a rollover or a DST shift.
  const realNow = Date.now;
  after(() => { Date.now = realNow; });

  const DATES = [
    '2026-07-04', // ordinary summer night
    '2026-03-08', '2026-11-01', // US DST on / off
    '2026-03-29', '2026-10-25', // EU DST on / off
    '2026-04-05', '2026-10-04', // Sydney DST off / on
  ];
  const INSTANTS = DATES.flatMap((d) => Array.from({ length: 48 }, (_, i) =>
    Date.parse(`${d}T00:00:00Z`) + i * 30 * 60_000));

  for (const g of GUILDS) {
    test(g.name, () => asGuild(g, () => {
      const mismatches = [];
      for (const at of INSTANTS) {
        Date.now = () => at;
        const a = be.todayInGuildTz(g);
        const b = fe.todayInGuildTz();
        if (a !== b) mismatches.push(`${new Date(at).toISOString()}: backend=${a} frontend=${b}`);
      }
      Date.now = realNow;
      assert.deepEqual(mismatches.slice(0, 20), []);
    }));
  }
});

describe('loaSkipsDate is identical on both sides', () => {
  // A drift here doesn't error: the Event Calendar says "you're away" on a
  // night the server knows you'll be there, or the LOA board hides someone
  // the party builder still counts as out.
  const DATE = '2026-12-08';
  const CASES = [
    { type: 'recurring', day_of_week: 2, skip_dates: [DATE] },
    { type: 'recurring', day_of_week: 2, skip_dates: ['2026-12-15'] },
    { type: 'recurring', day_of_week: 2, skip_dates: [] },
    { type: 'recurring', day_of_week: 2, skip_dates: null },
    { type: 'recurring', day_of_week: 2 },
    { type: 'recurring', day_of_week: 2, skip_dates: 'not-an-array' },
    // Only recurring has a series to except a date from.
    { type: 'event', event_date: DATE, skip_dates: [DATE] },
    { type: 'range', start_date: DATE, end_date: DATE, skip_dates: [DATE] },
    null,
    undefined,
  ];

  test('every entry shape agrees', () => {
    const mismatches = CASES.filter((e) => be.loaSkipsDate(e, DATE) !== fe.loaSkipsDate(e, DATE))
      .map((e) => JSON.stringify(e));
    assert.deepEqual(mismatches, []);
  });

  test('a recurring entry excepting this date is skipped by both, and only that date', () => {
    const e = { type: 'recurring', day_of_week: 2, skip_dates: ['2026-12-01', DATE] };
    for (const impl of [be, fe]) {
      assert.equal(impl.loaSkipsDate(e, DATE), true);
      assert.equal(impl.loaSkipsDate(e, '2026-12-15'), false);
    }
  });
});

describe('loaInScope is identical on both sides', () => {
  // The Event Calendar decides "you're away" in the browser; the signup page,
  // reminders and party builder decide it on the server. A drift reminds a
  // member about an event their calendar says they're excused from.
  const ENTRIES = [
    {}, { event_schedule_id: 'raid' }, { event_schedule_id: 'other' },
    { signup_id: 'arena' }, { signup_id: 'boss' }, null,
  ];
  const QUESTIONS = [
    {}, { eventScheduleId: 'raid' }, { eventScheduleId: 'other' },
    { signupId: 'arena', oneOff: true }, { signupId: 'boss', oneOff: true },
    { signupId: 'raid-tue', eventScheduleId: 'raid' }, { oneOff: true },
  ];

  test('every entry against every question', () => {
    const mismatches = [];
    for (const e of ENTRIES) {
      for (const q of QUESTIONS) {
        if (be.loaInScope(e, q) !== fe.loaInScope(e, q)) mismatches.push(`${JSON.stringify(e)} ? ${JSON.stringify(q)}`);
      }
    }
    assert.deepEqual(mismatches, []);
  });
});

describe('member-clock conversion is identical on both sides, per guild', () => {
  // The LOA form converts in the browser; /loa converts on the server. A drift
  // files the same "8pm" as two different guild times depending on where it
  // was typed.
  const ZONES = ['America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Europe/London',
    'Europe/Paris', 'Australia/Sydney', 'Asia/Kolkata', 'UTC', null, 'Not/A_Zone'];
  // Ordinary nights plus both sides of the US and EU DST changes.
  const NIGHTS = ['2026-11-21', '2026-03-07', '2026-03-08', '2026-03-28', '2026-03-29', '2026-10-24', '2026-10-31', '2026-11-01'];
  const SOME_GUILDS = GUILDS.filter((g) => ['default', 'late rollover', 'midnight rollover', 'half-hour rollover', 'null fields'].includes(g.name));

  for (const g of SOME_GUILDS) {
    test(`localToGuildTime and guildToLocalTime match — ${g.name}`, () => asGuild(g, () => {
      const mismatches = [];
      for (const tz of ZONES) {
        for (const night of NIGHTS) {
          for (const t of CLOCK) {
            const a = be.localToGuildTime(t, tz, night, g);
            const b = fe.localToGuildTime(t, tz, night);
            if (a !== b) mismatches.push(`to guild ${tz} ${night} ${t}: backend=${a} frontend=${b}`);
            const c = be.guildToLocalTime(t, tz, night, g);
            const d = fe.guildToLocalTime(t, tz, night);
            if (c !== d) mismatches.push(`to local ${tz} ${night} ${t}: backend=${c} frontend=${d}`);
          }
        }
      }
      assert.deepEqual(mismatches.slice(0, 20), []);
    }));
  }

  test('nextNightOn matches for every weekday', () => asGuild(GUILDS[0], () => {
    for (let dow = 0; dow < 7; dow += 1) {
      for (const from of ['2026-11-16', '2026-11-22', '2026-12-31']) {
        assert.equal(be.nextNightOn(dow, GUILDS[0], from), fe.nextNightOn(dow, from), `${dow} from ${from}`);
      }
    }
  }));

  test('zoneLabel and isValidTimeZone match', () => {
    const ms = Date.parse('2026-11-21T17:00:00Z');
    for (const tz of ZONES) {
      assert.equal(be.zoneLabel(tz, ms), fe.zoneLabel(tz, ms), String(tz));
      assert.equal(be.isValidTimeZone(tz), fe.isValidTimeZone(tz), String(tz));
    }
  });

  test("fmtTimeEst labels with the guild's zone, not always ET", () => {
    asGuild({ timezone: 'Europe/London', day_start: '01:00' }, () => {
      assert.match(fe.fmtTimeEst('21:00'), /^9:00 PM (GMT|BST)/);
    });
    asGuild(GUILDS[0], () => {
      assert.equal(fe.fmtTimeEst('21:00'), '9:00 PM ET');
    });
  });
});

describe('a guild switch leaves nothing behind in the browser', () => {
  test('each guild in turn, in both orders, matches the backend', () => {
    const mismatches = [];
    for (const order of [GUILDS, [...GUILDS].reverse()]) {
      for (const g of order) {
        configure(g); // no reset in between: the previous guild is still set
        for (const t of CLOCK) {
          if (be.daySlot(t, g) !== fe.daySlot(t)) mismatches.push(`${g.name} daySlot ${t}`);
        }
        if ((g.timezone || 'America/New_York') !== fe.guildTimezone()) mismatches.push(`${g.name} timezone ${fe.guildTimezone()}`);
      }
    }
    assert.deepEqual(mismatches.slice(0, 20), []);
  });
});
