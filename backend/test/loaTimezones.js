// LOA times typed on a member's own clock land on the guild's (saas_020).
// No database.
//
// Guild Hall serves guilds in different zones, so unlike Gear Gap's version
// every conversion here is for a named guild — an Eastern one and a London
// one — and the guild's zone, not a deployment-wide one, is what the times
// land on and are labelled with.
//
// node:test, so a failure sets the exit code run.js checks.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const createLoa = require('../loa');
const gateway = require('../discordGateway');

const { localToGuildTime, guildToLocalTime, nextNightOn, zoneLabel, isValidTimeZone } = createLoa;
const { resolveTimezoneInput, timezoneChoices, loaAnnouncement, invokerTimezone, setMemberTimezones } = gateway.__test;

const EASTERN = { id: 'g-east', timezone: 'America/New_York', day_start: '01:00' };
const LONDON = { id: 'g-london', timezone: 'Europe/London', day_start: '01:00' };
const SAT = '2026-11-21';

describe('localToGuildTime, for an Eastern guild', () => {
  test('converts an evening from the other US zones', () => {
    assert.equal(localToGuildTime('20:00', 'America/Chicago', SAT, EASTERN), '21:00');
    assert.equal(localToGuildTime('18:00', 'America/Los_Angeles', SAT, EASTERN), '21:00');
    assert.equal(localToGuildTime('8:00 PM', 'America/Chicago', SAT, EASTERN), '21:00', 'accepts a 12-hour time');
  });

  test('leaves guild time, no zone, a bad zone or no night alone', () => {
    assert.equal(localToGuildTime('21:00', 'America/New_York', SAT, EASTERN), '21:00');
    assert.equal(localToGuildTime('21:00', null, SAT, EASTERN), '21:00');
    assert.equal(localToGuildTime('21:00', 'Not/A_Zone', SAT, EASTERN), '21:00');
    assert.equal(localToGuildTime('20:00', 'America/Chicago', null, EASTERN), '20:00');
  });

  test('rejects an unreadable time', () => {
    assert.equal(localToGuildTime('later', 'America/Chicago', SAT, EASTERN), null);
  });

  test('an after-midnight local time lands inside that guild night', () => {
    // 2am Sunday in London is 9pm Saturday ET — Saturday night, as picked.
    assert.equal(localToGuildTime('02:00', 'Europe/London', SAT, EASTERN), '21:00');
    // 11am Sunday in Sydney is 7pm Saturday ET.
    assert.equal(localToGuildTime('11:00', 'Australia/Sydney', SAT, EASTERN), '19:00');
  });

  test('uses the offset of the night given, across DST changes', () => {
    // 14 March: the US has moved to EDT, the UK is still on GMT — 4 hours apart.
    assert.equal(localToGuildTime('01:30', 'Europe/London', '2026-03-14', EASTERN), '21:30');
    // 21 November: both on standard time — 5 hours apart.
    assert.equal(localToGuildTime('02:30', 'Europe/London', SAT, EASTERN), '21:30');
  });

  test('guildToLocalTime undoes it', () => {
    for (const [tz, t] of [['America/Chicago', '20:00'], ['Europe/London', '02:00'], ['Australia/Sydney', '11:00'], ['Asia/Kolkata', '07:30']]) {
      assert.equal(guildToLocalTime(localToGuildTime(t, tz, SAT, EASTERN), tz, SAT, EASTERN), t, tz);
    }
    // 00:30 ET belongs to Saturday night but falls on Sunday — 23:30 in Chicago.
    assert.equal(guildToLocalTime('00:30', 'America/Chicago', SAT, EASTERN), '23:30');
  });
});

describe('the guild decides, not the deployment', () => {
  test('8pm Chicago is 9pm for an Eastern guild and 2am for a London one', () => {
    assert.equal(localToGuildTime('20:00', 'America/Chicago', SAT, EASTERN), '21:00');
    assert.equal(localToGuildTime('20:00', 'America/Chicago', SAT, LONDON), '02:00');
  });

  test("a member in the guild's own zone is left alone, whichever guild", () => {
    assert.equal(localToGuildTime('20:00', 'Europe/London', SAT, LONDON), '20:00');
    assert.equal(localToGuildTime('20:00', 'America/New_York', SAT, EASTERN), '20:00');
  });

  test("the night is the guild's: an hour past its rollover starts the next one", () => {
    // A late-rollover guild (04:00): 3am London is still Saturday night there.
    const lateLondon = { ...LONDON, day_start: '04:00' };
    assert.equal(localToGuildTime('22:00', 'America/New_York', SAT, lateLondon), '03:00');
  });
});

describe('nextNightOn', () => {
  test('is tonight or the next one on that weekday', () => {
    // 16 November 2026 is a Monday.
    assert.equal(nextNightOn(1, EASTERN, '2026-11-16'), '2026-11-16');
    assert.equal(nextNightOn(2, EASTERN, '2026-11-16'), '2026-11-17');
    assert.equal(nextNightOn(0, EASTERN, '2026-11-16'), '2026-11-22');
  });
});

describe('zone names', () => {
  test('collapse US standard/daylight names', () => {
    assert.equal(zoneLabel('America/New_York', Date.parse('2026-11-21T17:00:00Z')), 'ET');
    assert.equal(zoneLabel('America/New_York', Date.parse('2026-07-04T17:00:00Z')), 'ET');
    assert.equal(zoneLabel('America/Chicago'), 'CT');
    assert.equal(zoneLabel('Not/A_Zone'), '');
  });

  test('isValidTimeZone', () => {
    assert.equal(isValidTimeZone('Europe/Paris'), true);
    assert.equal(isValidTimeZone('Mars/Olympus'), false);
    assert.equal(isValidTimeZone(''), false);
    assert.equal(isValidTimeZone(null), false);
  });
});

describe('/loa timezone option', () => {
  test('reads what people type', () => {
    assert.equal(resolveTimezoneInput('America/Chicago'), 'America/Chicago');
    assert.equal(resolveTimezoneInput('america/chicago'), 'America/Chicago');
    assert.equal(resolveTimezoneInput('CST'), 'America/Chicago');
    assert.equal(resolveTimezoneInput('pt'), 'America/Los_Angeles');
    assert.equal(resolveTimezoneInput('Central'), 'America/Chicago');
    assert.equal(resolveTimezoneInput('london'), 'Europe/London');
    assert.equal(resolveTimezoneInput('Sao Paulo'), 'America/Sao_Paulo');
    assert.equal(resolveTimezoneInput('nowhere at all'), null);
    assert.equal(resolveTimezoneInput(''), null);
  });

  test('autocomplete leads with the common zones and searches the rest', () => {
    const none = timezoneChoices('');
    assert.equal(none[0].value, 'America/New_York');
    assert.ok(none.length <= 25);
    assert.equal(timezoneChoices('cst')[0].value, 'America/Chicago');
    assert.ok(timezoneChoices('berlin').some((c) => c.value === 'Europe/Berlin'));
    for (const c of timezoneChoices('a')) assert.ok(c.name.length <= 100);
  });

  const interaction = (tzOption) => ({
    user: { id: '111' },
    options: { getString: (name) => (name === 'timezone' ? tzOption : null) },
  });

  test('the option wins, and is remembered for next time', async () => {
    const saved = [];
    setMemberTimezones({ get: async () => 'Europe/Paris', set: async (id, tz) => { saved.push([id, tz]); return tz; } });
    assert.deepEqual(await invokerTimezone(interaction('cst')), { tz: 'America/Chicago' });
    assert.deepEqual(saved, [['111', 'America/Chicago']]);
  });

  test('without the option, the zone the website saved', async () => {
    setMemberTimezones({ get: async (id) => (id === '111' ? 'Europe/Paris' : null), set: async () => {} });
    assert.deepEqual(await invokerTimezone(interaction(null)), { tz: 'Europe/Paris' });
  });

  test("nothing saved: the guild's clock (null), as /loa always read it", async () => {
    setMemberTimezones({ get: async () => null, set: async () => {} });
    assert.deepEqual(await invokerTimezone(interaction(null)), { tz: null });
  });

  test('an unrecognised zone is refused, not guessed', async () => {
    setMemberTimezones({ get: async () => null, set: async () => { throw new Error('should not save'); } });
    const r = await invokerTimezone(interaction('nowhere at all'));
    assert.match(r.error, /don't recognise/);
  });
});

describe('LOA channel post', () => {
  test("labels times with the guild's own zone", () => {
    const text = loaAnnouncement({
      type: 'event', displayName: 'Sam', eventDate: SAT, startTime: '21:00', endTime: '22:30',
    }, EASTERN);
    assert.match(text, /from \*\*9:00 PM ET\*\* to \*\*10:30 PM ET\*\*/);
    const weekly = loaAnnouncement({ type: 'recurring', displayName: 'Sam', dayOfWeek: 2, startTime: '20:00' }, EASTERN);
    assert.match(weekly, /every \*\*Tuesday\*\* from \*\*8:00 PM ET\*\*/);
  });

  test('a London guild says GMT, not ET', () => {
    const text = loaAnnouncement({ type: 'event', displayName: 'Sam', eventDate: SAT, startTime: '21:00' }, LONDON);
    assert.match(text, /from \*\*9:00 PM GMT\*\*/);
  });

  test('says nothing about time when there is none', () => {
    const text = loaAnnouncement({ type: 'event', displayName: 'Sam', eventDate: SAT, eventName: 'Siege' }, EASTERN);
    assert.doesNotMatch(text, /from/);
  });
});
