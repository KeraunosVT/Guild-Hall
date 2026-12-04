// backend/loa.js — Leave-of-absence entries, shared between the website's
// /api/loa routes and the /loa Discord command so both write through the
// same validation instead of maintaining it twice.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Timezone and rollover come from shared/guild.json — the same per-guild
// config file the branding lives in — so another guild re-theming this app
// isn't silently stuck on US Eastern. Fallbacks keep an older guild.json
// (without these keys) working unchanged.
const { tenantDb } = require('./tenantDb');
const { fetchAll } = require('./pagedRead');

// DEFAULTS ONLY. In multi-tenant mode timezone and day_start come from the
// guilds row and are passed in per call; shared/guild.json is the template a
// new guild is seeded from, not the live config (plan task 9). Keeping these as
// fallbacks is what lets a single-tenant self-host that passes nothing keep
// behaving exactly as it does today.
// Last-resort defaults, used only when a guilds row somehow reaches here
// without a timezone or rollover. They are NOT a guild's config: every real
// value comes from the row (guilds.timezone / guilds.day_start). These used to
// be read from shared/guild.json, which meant one guild's rollover was compiled
// into the process and quietly applied to every other guild's events.
const DEFAULT_TZ = 'America/New_York';

// A guild night doesn't end at midnight. The 12:30am Guild Field Boss is the
// tail of the previous evening's block, not the start of a new day — the
// schedule stores it on the calendar day it actually occurs (Sunday 00:30),
// and everything here maps that back to the night it belongs to (Saturday).
//
// Anything before this wall-clock time counts as the night before. It has to
// sit after the guild's latest event (12:30am) and before the earliest of the
// following evening, which leaves the small hours free; 01:00 is the line.
const MINUTES_PER_DAY = 1440;

const minutesOf = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
};

const DEFAULT_DAY_START_MIN = minutesOf('01:00');

// Normalizes whatever a caller has to the rollover in minutes. Accepts a guilds
// row ({ day_start }), a bare "HH:MM", or nothing (falls back to the default).
// Every helper below takes this rather than reading a module constant, because
// two guilds on one process can have different guild-night boundaries and a
// shared constant would silently apply one guild's night to the other's events.
function dayStartMinOf(guild) {
  const raw = typeof guild === 'string' ? guild : guild && guild.day_start;
  return /^\d{2}:\d{2}$/.test(raw || '') ? minutesOf(raw) : DEFAULT_DAY_START_MIN;
}

const tzOf = (guild) => (guild && guild.timezone) || DEFAULT_TZ;

// Where a wall-clock time falls within the guild night, as minutes from its
// start. Times before the rollover are pushed past the previous evening's, so
// 00:30 (1470) correctly compares and sorts later than 21:00 (1260) — plain
// "HH:MM" string comparison gets this exactly backwards.
function daySlot(hhmm, guild) {
  const startMin = dayStartMinOf(guild);
  const mins = minutesOf(hhmm);
  return mins < startMin ? mins + MINUTES_PER_DAY : mins;
}

// The day-of-week a scheduled event belongs to, from the calendar day and time
// it's stored under: a 00:30 event stored on Sunday is part of Saturday night.
function guildDayOfWeek(dow, eventTime, guild) {
  if (!eventTime || minutesOf(eventTime) >= dayStartMinOf(guild)) return dow;
  return (dow + 6) % 7;
}

// True when an event runs after midnight, so its calendar day is one ahead of
// the night it belongs to. Used to label it as such wherever it's listed.
const isAfterMidnight = (eventTime, guild) => Boolean(eventTime) && minutesOf(eventTime) < dayStartMinOf(guild);

// One night lifted out of a recurring series — "out every Tuesday, except
// this one" (saas_018). Only recurring entries have a series to except a date
// from; on any other type the column is meaningless and is not consulted.
//
// Postgres hands a date[] back as YYYY-MM-DD strings, which is what every date
// in this module already is, so this is a plain string match with no parsing.
// The frontend has a copy (timeUtils.js) for the LOA page and the Event
// Calendar; test/guildNightConformance.js holds the two together.
function loaSkipsDate(entry, dateStr) {
  if (entry?.type !== 'recurring') return false;
  const skips = entry.skip_dates;
  return Array.isArray(skips) && skips.includes(dateStr);
}

// Does this LOA concern the event being asked about? (Its date and time window
// are checked separately.) Three kinds of question:
//   - a weekly event's night (eventScheduleId): an LOA for that event, or for
//     no particular event, counts; one for a different weekly event or for a
//     one-off doesn't.
//   - a one-off event (oneOff, with its signupId): an LOA filed for THAT
//     one-off counts, and so does one for no particular event (whole night or
//     a time window, checked against the one-off's own time); one for a weekly
//     event or another one-off doesn't. Before saas_019 a one-off had no
//     answer of its own, so every event LOA that night spilled onto it — out
//     for the 8pm raid read as out for the 6pm one-off too.
//   - the whole night (neither): every LOA that night counts.
// The frontend has a copy (timeUtils.js) for the Event Calendar; the
// conformance test holds the two together.
function loaInScope(entry, { eventScheduleId = null, signupId = null, oneOff = false } = {}) {
  if (entry?.signup_id) {
    if (signupId) return String(entry.signup_id) === String(signupId);
    return !eventScheduleId && !oneOff;
  }
  if (oneOff) return !entry?.event_schedule_id;
  return !entry?.event_schedule_id || !eventScheduleId || entry.event_schedule_id === eventScheduleId;
}

// "HH:MM" on the guild's own clock for an instant — a one-off's starts_at as
// the time its night's LOA windows are compared against.
function clockInGuildTz(iso, guild) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tzOf(guild), hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('hour')}:${get('minute')}`;
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function dayOfWeek(dateStr) {
  return new Date(dateStr + 'T12:00:00').getDay();
}

// Parses either a 24-hour "HH:MM" (what the website's <input type="time"> sends)
// or a freeform clock string like "9pm" / "9:00 PM" (what the Discord command
// takes, since slash commands have no time picker). Returns "HH:MM" or null.
function parseTimeOfDay(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const machine = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/.exec(s);
  if (machine) return `${machine[1]}:${machine[2]}`;
  const free = /^(\d{1,2})(?::([0-5]\d))?\s*([ap]\.?m\.?)?$/i.exec(s);
  if (!free) return null;
  let hour = parseInt(free[1], 10);
  const minute = free[2] ? parseInt(free[2], 10) : 0;
  const ampm = free[3] ? free[3][0].toLowerCase() : null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    if (ampm === 'p' && hour !== 12) hour += 12;
    if (ampm === 'a' && hour === 12) hour = 0;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

// Validates and normalizes the optional start/end time pair shared by
// submitEvent and submitRecurring. `end` requires a `start` (an end alone,
// with no defined start, is ambiguous). An end earlier in the clock than the
// start is read as crossing midnight — "out 11pm to 1am" is a normal thing to
// say here, given the night runs past 12:30am — so only an end identical to
// the start is rejected, as that describes no window at all.
function parseTimeWindow(start, end) {
  const cleanStart = start ? parseTimeOfDay(start) : null;
  if (start && !cleanStart) throw httpError(400, 'Start time must be a valid time, e.g. 9:00 PM.');
  const cleanEnd = end ? parseTimeOfDay(end) : null;
  if (end && !cleanEnd) throw httpError(400, 'End time must be a valid time, e.g. 9:00 PM.');
  if (cleanEnd && !cleanStart) throw httpError(400, 'End time needs a start time too.');
  if (cleanEnd && cleanEnd === cleanStart) throw httpError(400, 'End time must be different from the start time.');
  return { cleanStart, cleanEnd };
}

// Does an event at `eventTime` fall inside this entry's absence window? No
// start_time means no restriction at all; a start with no end is an open-ended
// cutoff ("out from this time onward"); both means a bounded window they're
// back after (out 7-8pm, available again at 8). An event with no recorded time
// can't be compared, so it falls back to counting the member absent.
//
// Compared in guild-night slots, never as raw clock strings: "out from 9pm"
// has to cover the 12:30am event that same night, and '00:30' < '21:00' as
// text says the opposite.
function withinLoaWindow(entry, eventTime, guild) {
  if (!entry.start_time || !eventTime) return true;
  const at = daySlot(eventTime, guild);
  const from = daySlot(entry.start_time, guild);
  if (at < from) return false;
  if (!entry.end_time) return true;
  // An end that isn't after the start ran past the rollover ("out 11pm-1am"),
  // so it closes on the next slot round rather than the current one.
  let to = daySlot(entry.end_time, guild);
  if (to <= from) to += MINUTES_PER_DAY;
  return at < to;
}

// "Today" as a YYYY-MM-DD string in the guild's own timezone, not the server's.
// new Date().toISOString() reads the UTC calendar day, which silently rolls
// over to tomorrow from ~7-8pm ET onward — exactly when people are building
// rosters for that night's event — so callers needing "today" must use this
// instead of toISOString().slice(0, 10).
// Rolls over at GUILD_DAY_START rather than midnight, for the same reason it
// doesn't use UTC: at 12:30am an officer snapping attendance or building the
// roster for the event starting right now means last night, not today.
function todayInGuildTz(guild) {
  const shifted = new Date(Date.now() - dayStartMinOf(guild) * 60_000);
  return shifted.toLocaleDateString('en-CA', { timeZone: tzOf(guild) });
}

// ── A MEMBER'S OWN CLOCK ─────────────────────────────────────────────────────
// LOA times are stored on the guild's clock, because that is what every event
// time is compared against. Members type them on their own clock instead —
// someone in Chicago types "8pm", meaning 9pm ET for an Eastern guild — and
// these convert at the edge, so nothing that reads loa_entries has to know a
// second timezone exists.
//
// Every function takes the guilds row for its timezone and rollover, like the
// night helpers above: one process serves guilds in different zones. Mirrored
// in frontend/src/timeUtils.js (the LOA form converts before it submits) and
// held in step, per guild, by test/guildNightConformance.js.

function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const wallFormats = new Map();
// The wall clock in `tz` at instant `ms`: its date, its "HH:MM", and the same
// reading as if it were UTC (which instantIn uses to work out the offset).
function wallClockAt(ms, tz) {
  let f = wallFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    wallFormats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const hour = p.hour === '24' ? '00' : p.hour;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hhmm: `${hour}:${p.minute}`,
    asUtc: Date.UTC(+p.year, +p.month - 1, +p.day, +hour, +p.minute, +p.second),
  };
}

// The instant a wall-clock date and time occur in `tz`. Two passes, so a date
// either side of a DST change picks up that day's offset rather than the one
// the first guess landed on.
function instantIn(dateStr, hhmm, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const naive = Date.UTC(y, m - 1, d, h, mi);
  let ms = naive - (wallClockAt(naive, tz).asUtc - naive);
  ms = naive - (wallClockAt(ms, tz).asUtc - ms);
  return ms;
}

function shiftDate(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// The guild's rollover as "HH:MM" (dayStartMinOf normalises bad values).
function dayStartOf(guild) {
  const min = dayStartMinOf(guild);
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

// "HH:MM" on the member's clock to "HH:MM" on the guild's, for the guild night
// `nightDate`. The member's time is placed inside that night — from day_start
// to the next day_start, on the guild's clock — so "2am" typed in London for
// Saturday night is 9pm ET Saturday, not 9pm ET Friday.
//
// The night supplies the date that decides daylight saving. A recurring LOA has
// no date, so its caller passes the next night it applies to (nextNightOn).
// Anything unusable — no zone, the guild's own zone, no night — passes the time
// through unchanged, which is exactly how LOA times were read before this.
function localToGuildTime(hhmm, fromTz, nightDate, guild) {
  const clean = parseTimeOfDay(hhmm);
  if (!clean) return null;
  const tz = tzOf(guild);
  if (!fromTz || fromTz === tz || !isValidTimeZone(fromTz) || !DATE_RE.test(nightDate || '')) return clean;
  const start = instantIn(nightDate, dayStartOf(guild), tz);
  const end = instantIn(shiftDate(nightDate, 1), dayStartOf(guild), tz);
  let at = null;
  for (const offset of [0, 1, -1, 2]) {
    const ms = instantIn(shiftDate(nightDate, offset), clean, fromTz);
    if (ms >= start && ms < end) { at = ms; break; }
  }
  // Only a time skipped by a DST change can miss the night entirely.
  if (at === null) at = instantIn(nightDate, clean, fromTz);
  return wallClockAt(at, tz).hhmm;
}

// The reverse: a stored guild-clock time as it reads on `toTz`'s clock that
// night. Used to echo /loa back in the member's own time.
function guildToLocalTime(hhmm, toTz, nightDate, guild) {
  const clean = parseTimeOfDay(hhmm);
  if (!clean) return null;
  const tz = tzOf(guild);
  if (!toTz || toTz === tz || !isValidTimeZone(toTz) || !DATE_RE.test(nightDate || '')) return clean;
  // An after-rollover time belongs to the night but falls on the next day.
  const day = minutesOf(clean) < dayStartMinOf(guild) ? shiftDate(nightDate, 1) : nightDate;
  return wallClockAt(instantIn(day, clean, tz), toTz).hhmm;
}

// The next guild night (tonight included) that falls on `dow` — the date a
// recurring LOA's times are converted against, since the rule has none.
function nextNightOn(dow, guild, from = todayInGuildTz(guild)) {
  return shiftDate(from, (((dow - dayOfWeek(from)) % 7) + 7) % 7);
}

// A timezone's short name as people write it: "ET" rather than "EST"/"EDT",
// "GMT", "CET", "GMT+10". Read at `ms` so a dated LOA gets that night's name.
function zoneLabel(tz, ms = Date.now()) {
  if (!isValidTimeZone(tz)) return '';
  const raw = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
    .formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value || '';
  const seasonal = /^([A-Z])[SD]T$/.exec(raw);
  return seasonal ? `${seasonal[1]}T` : raw;
}

// `identities` is optional so a caller that doesn't have one still works — it
// only ever improves the name shown, never gates the LOA itself.
module.exports = function createLoa(supabase, identities = null) {
  // The site's canonical display name for a member, falling back to whatever
  // the caller had (a Discord username, or an officer's typed name).
  //
  // Resolved at SUBMIT time so the stored row and the Discord announcement both
  // carry the alias rather than the raw Discord username — otherwise an LOA
  // filed via /loa reads differently from the same LOA filed on the site.
  async function resolveDisplayName(guild, discordId, fallback) {
    if (!identities || !discordId) return fallback;
    try {
      const ids = await identities.load(guild.id);
      return ids.displayNameFor(discordId, fallback) || fallback;
    } catch (err) {
      // A name lookup must never sink an LOA submission.
      console.warn('loa: identity lookup failed, using the supplied name:', err.message);
      return fallback;
    }
  }

  // Re-resolve names on READ. display_name on the row is only a snapshot from
  // the moment it was filed, so an alias changed afterwards would keep showing
  // the old name everywhere the entry appears.
  // A one-off's LOA (saas_019) points at the signup, which has no schedule
  // entry to name it — so the title comes from the signup, read once for the
  // whole list. Best-effort: a failed read leaves the LOA listed, unnamed.
  async function withSignupTitles(guild, rows) {
    const ids = [...new Set((rows || []).map((e) => e.signup_id).filter(Boolean).map(String))];
    if (!ids.length) return rows || [];
    const { data, error } = await tenantDb(supabase, guild.id)
      .from('event_signups').select('id, title').in('id', ids);
    if (error) { console.warn('loa: one-off titles unavailable:', error.message); return rows; }
    const titleOf = new Map((data || []).map((s) => [String(s.id), s.title]));
    return rows.map((e) => (e.signup_id ? { ...e, signup_title: titleOf.get(String(e.signup_id)) || null } : e));
  }

  async function withNames(guild, rows) {
    if (!identities || !rows || !rows.length) return rows || [];
    try {
      const ids = await identities.load(guild.id);
      return rows.map((r) => ({
        ...r,
        display_name: ids.displayNameFor(r.discord_id, r.display_name),
      }));
    } catch (err) {
      console.warn('loa: identity lookup failed, showing stored names:', err.message);
      return rows;
    }
  }

  const isValidDate = (dateStr) => DATE_RE.test(dateStr || '');
  const requireReason = (reason) => {
    const trimmed = (reason || '').trim();
    if (!trimmed) throw httpError(400, 'Reason is required.');
    return trimmed;
  };

  return {
    isValidDate,
    parseTimeOfDay,

    // Events on the recurring schedule for a given guild night (0=Sunday..6=Saturday).
    // Not a plain day_of_week match: an after-midnight event is stored on the
    // calendar day it occurs, so Saturday night's list has to pull the Sunday
    // 00:30 row in and leave Sunday evening's rows out. Filtered in JS because
    // the schedule is a couple of dozen rows and the alternative is an or()
    // spanning two days. Ordered by slot so the small hours come last.
    async eventsForDay(guild, dow) {
      const { data, error } = await tenantDb(supabase, guild.id).from('event_schedule').select('*');
      if (error) { console.error('loa.eventsForDay error:', error.message); return []; }
      return (data || [])
        .filter((e) => guildDayOfWeek(e.day_of_week, e.event_time, guild) === dow)
        .sort((a, b) => (a.event_time ? daySlot(a.event_time, guild) : -1) - (b.event_time ? daySlot(b.event_time, guild) : -1)
          || String(a.name).localeCompare(String(b.name)));
    },

    // Same, but keyed off a calendar date instead of a raw day-of-week number.
    async eventsForDate(guild, dateStr) {
      if (!isValidDate(dateStr)) return [];
      return this.eventsForDay(guild, dayOfWeek(dateStr));
    },

    // Who's out on a date, optionally narrowed to one scheduled event. Lives
    // here, alongside the submit* methods, for the same reason they do: the
    // party builder and the attendance breakdown both ask "is this person out?"
    // and must get the same answer, which means one implementation, not two.
    //
    // `date` is a guild night, not a calendar day — so the night of Saturday
    // the 1st covers the 12:30am event that lands on Sunday the 2nd. Every
    // caller's default comes from todayInGuildTz(), which is already shifted.
    //
    // Each result carries the window and reason as well as the fact of the
    // absence, plus a `partial` flag marking one that could only be matched
    // loosely: a time-scoped entry checked against a known event time was
    // verified to collide, but with no event selected there's no time to
    // compare against, so it's a heads-up rather than a hard block — someone
    // out after 8pm is still available for the 6pm.
    //
    // `signupId` names the occurrence being asked about, when the caller has
    // one (a signup's own page, its reminder sweep). For a weekly event's
    // night it changes nothing; for a one-off it is the only way to answer
    // about that one-off rather than the whole night — see loaInScope.
    async unavailableOn(guild, { date, eventScheduleId = null, signupId = null }) {
      if (!isValidDate(date)) throw httpError(400, 'Date must be in YYYY-MM-DD format.');
      const db = tenantDb(supabase, guild.id);
      const dow = dayOfWeek(date);

      // A signup is either one night of a weekly event or a one-off. Read it
      // here rather than trusting each caller to work out which, and a
      // one-off's time, the same way.
      let oneOff = false;
      let oneOffTime = null;
      if (signupId) {
        const { data: s } = await db.from('event_signups')
          .select('id, event_schedule_id, starts_at').eq('id', signupId).maybeSingle();
        if (s && s.event_schedule_id) eventScheduleId = s.event_schedule_id;
        else if (s) { oneOff = true; oneOffTime = clockInGuildTz(s.starts_at, guild); }
      }

      // Every LOA the guild has ever filed, paged. Nothing prunes old entries,
      // and recurring ones stay in force for good, so this table only grows —
      // capped at 1,000 rows, whoever filed after the cutoff would simply be
      // missing from the party builder's "out tonight" list.
      let data, eventRow;
      try {
        [data, eventRow] = await Promise.all([
          fetchAll(() => db.from('loa_entries').select(
            'discord_id, display_name, type, event_date, event_schedule_id, signup_id, start_date, end_date, day_of_week, start_time, end_time, reason, skip_dates',
          ).order('id'), { label: 'loa_entries' }),
          eventScheduleId && !oneOff
            ? db.from('event_schedule').select('event_time').eq('id', eventScheduleId).single().then((r) => r.data)
            : Promise.resolve(null),
        ]);
      } catch (err) {
        console.error('loa.unavailableOn error:', err.message);
        throw httpError(500, 'Failed to load LOAs.');
      }
      const eventTime = oneOff ? oneOffTime : (eventRow?.event_time || null);
      const inScope = (e) => loaInScope(e, { eventScheduleId, signupId, oneOff });

      const out = new Map();
      (data || []).forEach((e) => {
        let matches = false;
        // Event: a one-off on this date, scoped to one event, a time window, or
        // both. Recurring is the same two knobs, applied every week on its
        // day-of-week instead of to a single date. A range covers whole days
        // and has no time scoping to check.
        if (e.type === 'event' && e.event_date === date) matches = inScope(e) && withinLoaWindow(e, eventTime, guild);
        if (e.type === 'range' && e.start_date <= date && e.end_date >= date) matches = true;
        // A night the member lifted out of their series is a night they're
        // here — checked first, before scope and window, since nothing about
        // the event can put a removed night back.
        if (e.type === 'recurring' && e.day_of_week === dow && !loaSkipsDate(e, date)) {
          matches = inScope(e) && withinLoaWindow(e, eventTime, guild);
        }
        if (!matches) return;

        const entry = {
          discord_id: e.discord_id,
          display_name: e.display_name,
          type: e.type,
          start_time: e.start_time || null,
          end_time: e.end_time || null,
          reason: e.reason || null,
          partial: Boolean(e.start_time) && !eventTime,
        };
        // One member can match several entries (a vacation range plus a
        // standing night off, say). Keep whichever constrains them most, so a
        // whole-day absence isn't masked by a time-boxed one read after it.
        const prev = out.get(e.discord_id);
        if (!prev || (prev.partial && !entry.partial)) out.set(e.discord_id, entry);
      });
      // Same re-resolution as the other reads: this rollup is what the roster
      // builder shows beside each member, so a stale name here is the most
      // visible place to get it wrong.
      return withNames(guild, [...out.values()]);
    },

    // `eventScheduleId` and `startTime` are each optional, but at least one is
    // required: pick an event to be out for just that one, a start time to be
    // out for everything on the date at or after that time (e.g. "I can make
    // the 6pm AB but nothing after"), or both to narrow to one event only if
    // it's at/after a given time. `endTime` is optional on top of `startTime`
    // and turns the open-ended cutoff into a window ("out from 7 to 8, back
    // after") — mirrors submitRecurring's same three knobs.
    //
    // `signupId` picks an opened occurrence instead (saas_019). One night of a
    // weekly event files exactly as picking that event does; a one-off files
    // against the signup itself, which is the only way to name it — it has
    // no schedule id, and its time can be edited or shared with another.
    async submitEvent(guild, { discordId, displayName, eventDate, eventScheduleId, signupId = null, startTime, endTime, reason }) {
      const db = tenantDb(supabase, guild.id);
      let oneOffId = null;
      let eventName = null;
      if (signupId) {
        // Scoped: another guild's signup is unknown here, not forbidden.
        const { data: s } = await db.from('event_signups')
          .select('id, event_schedule_id, event_date, title').eq('id', signupId).maybeSingle();
        if (!s) throw httpError(404, 'That event no longer exists.');
        // The occurrence fixes the night; a date sent alongside it that
        // disagrees means a stale page, not a second night to be out for.
        if (eventDate && eventDate !== s.event_date) throw httpError(400, "That event isn't on that date.");
        eventDate = s.event_date;
        if (s.event_schedule_id) eventScheduleId = s.event_schedule_id;
        else { oneOffId = s.id; eventScheduleId = null; eventName = s.title; }
      }
      if (!isValidDate(eventDate)) throw httpError(400, 'Date must be in YYYY-MM-DD format.');
      const { cleanStart, cleanEnd } = parseTimeWindow(startTime, endTime);
      if (!eventScheduleId && !oneOffId && !cleanStart) throw httpError(400, 'Pick an event or a start time.');
      const cleanReason = requireReason(reason);

      if (eventScheduleId) {
        const { data: ev, error: evErr } = await db.from('event_schedule')
          .select('id, name, day_of_week, event_time').eq('id', eventScheduleId).single();
        if (evErr || !ev) throw httpError(400, 'Unknown event.');
        // Against the night it belongs to, not the calendar day it's stored on
        // — otherwise picking Saturday + the 12:30am event is rejected as a
        // mismatch, even though that's exactly Saturday night's last event.
        if (guildDayOfWeek(ev.day_of_week, ev.event_time, guild) !== dayOfWeek(eventDate)) {
          throw httpError(400, "That event isn't scheduled on that date.");
        }
        eventName = ev.name;
      }

      const resolvedName = await resolveDisplayName(guild, discordId, displayName);

      const { data: row, error } = await db.from('loa_entries').insert({
        discord_id: discordId,
        display_name: (resolvedName || '').slice(0, 120),
        type: 'event',
        event_date: eventDate,
        event_schedule_id: eventScheduleId || null,
        // Written only when set, so filing an ordinary LOA keeps working on a
        // database that hasn't had saas_019 yet.
        ...(oneOffId ? { signup_id: oneOffId } : {}),
        start_date: null,
        end_date: null,
        start_time: cleanStart,
        end_time: cleanEnd,
        reason: cleanReason.slice(0, 500),
      }).select('id').single();
      if (error) { console.error('loa.submitEvent error:', error.message); throw httpError(500, 'Failed to submit LOA.'); }
      // The cleaned times go back with it: "9pm" is accepted on the way in but
      // isn't displayable, so an announcement built from the raw input would
      // show something the record doesn't contain.
      return { id: row.id, eventName, eventDate, displayName: resolvedName, startTime: cleanStart, endTime: cleanEnd };
    },

    async submitRange(guild, { discordId, displayName, startDate, endDate, reason }) {
      if (!isValidDate(startDate) || !isValidDate(endDate)) throw httpError(400, 'Dates must be in YYYY-MM-DD format.');
      if (new Date(endDate) < new Date(startDate)) throw httpError(400, 'End date must be after start date.');
      const cleanReason = requireReason(reason);
      const resolvedName = await resolveDisplayName(guild, discordId, displayName);

      const { data: row, error } = await tenantDb(supabase, guild.id).from('loa_entries').insert({
        discord_id: discordId,
        display_name: (resolvedName || '').slice(0, 120),
        type: 'range',
        event_date: null,
        event_schedule_id: null,
        start_date: startDate,
        end_date: endDate,
        reason: cleanReason.slice(0, 500),
      }).select('id').single();
      if (error) { console.error('loa.submitRange error:', error.message); throw httpError(500, 'Failed to submit LOA.'); }
      return { id: row.id, displayName: resolvedName, startDate, endDate };
    },

    // Recurs every week on `dayOfWeek` (0=Sunday..6=Saturday) until cancelled.
    // `eventScheduleId` is optional: set it to cover only that one recurring
    // event (e.g. "always out for Tuesday Wargame"), or leave it null to cover
    // the whole day regardless of what's scheduled. `startTime` is also optional:
    // set it to mean "absent from this time onward" rather than the whole day —
    // /loa/unavailable compares it against each event's own scheduled time.
    // `endTime` narrows that further into a window ("out 7-8, back after").
    async submitRecurring(guild, { discordId, displayName, dayOfWeek: dow, eventScheduleId, startTime, endTime, reason }) {
      const db = tenantDb(supabase, guild.id);
      if (!Number.isInteger(dow) || dow < 0 || dow > 6) throw httpError(400, 'Day of week must be between 0 and 6.');
      const cleanReason = requireReason(reason);
      const { cleanStart, cleanEnd } = parseTimeWindow(startTime, endTime);
      let eventName = null;
      if (eventScheduleId) {
        const { data: ev, error: evErr } = await db.from('event_schedule')
          .select('id, name, day_of_week, event_time').eq('id', eventScheduleId).single();
        if (evErr || !ev) throw httpError(400, 'Unknown event.');
        // The night it belongs to, as in submitEvent above.
        if (guildDayOfWeek(ev.day_of_week, ev.event_time, guild) !== dow) {
          throw httpError(400, "That event isn't scheduled on that day.");
        }
        eventName = ev.name;
      }

      const resolvedName = await resolveDisplayName(guild, discordId, displayName);

      const { data: row, error } = await db.from('loa_entries').insert({
        discord_id: discordId,
        display_name: (resolvedName || '').slice(0, 120),
        type: 'recurring',
        event_date: null,
        event_schedule_id: eventScheduleId || null,
        start_date: null,
        end_date: null,
        day_of_week: dow,
        start_time: cleanStart,
        end_time: cleanEnd,
        reason: cleanReason.slice(0, 500),
      }).select('id').single();
      if (error) { console.error('loa.submitRecurring error:', error.message); throw httpError(500, 'Failed to submit LOA.'); }
      return { id: row.id, eventName, displayName: resolvedName, dayOfWeek: dow, startTime: cleanStart, endTime: cleanEnd };
    },

    // Best-effort — called after announceLoa() posts to Discord, to remember
    // which message to clean up if this entry is later cancelled. Not throwing
    // on failure here is deliberate: the LOA itself already succeeded by the
    // time this runs, and losing the message link just means cancel won't be
    // able to delete the announcement, not that anything is inconsistent.
    async setMessageId(guild, id, messageId) {
      const { error } = await tenantDb(supabase, guild.id)
        .from('loa_entries').update({ discord_message_id: messageId }).eq('id', id);
      if (error) console.error('loa.setMessageId error:', error.message);
    },

    async mine(guild, discordId) {
      const { data, error } = await tenantDb(supabase, guild.id).from('loa_entries').select('*')
        .eq('discord_id', discordId).order('created_at', { ascending: false });
      if (error) throw httpError(500, 'Failed to load LOAs.');
      return withNames(guild, await withSignupTitles(guild, data || []));
    },

    async all(guild, isAdmin) {
      let data;
      try {
        data = await fetchAll(() => tenantDb(supabase, guild.id)
          .from('loa_entries').select('*').order('created_at', { ascending: false }).order('id'), { label: 'loa_entries' });
      } catch (err) {
        throw httpError(500, 'Failed to load LOAs.');
      }
      return withNames(guild, (await withSignupTitles(guild, data)).map((e) => {
        const out = { ...e };
        if (!isAdmin) delete out.reason;
        return out;
      }));
    },

    async cancel(guild, id, discordId, isAdmin) {
      const db = tenantDb(supabase, guild.id);
      // Scoped read AND scoped delete: without the guild filter, an officer of
      // one guild could cancel another guild's LOA by id, and the ownership
      // check below would pass for whoever's discord_id happened to match.
      const { data: entry } = await db.from('loa_entries').select('discord_id, discord_message_id').eq('id', id).single();
      if (!entry) throw httpError(404, 'LOA not found.');
      // Strings both sides: a strict compare against a number would refuse
      // the owner their own LOA. Same rule as permissions.canActFor.
      if (String(entry.discord_id) !== String(discordId) && !isAdmin) throw httpError(403, 'You can only cancel your own LOA.');
      const { error } = await db.from('loa_entries').delete().eq('id', id);
      if (error) throw httpError(500, 'Failed to cancel LOA.');
      return { messageId: entry.discord_message_id || null };
    },

    // Lift ONE night out of a recurring series, or put it back. The series
    // survives either way — that is the entire point. The LOA board projects a
    // recurring entry onto every matching night, each with its own X, and the
    // only id on screen was the rule's: clicking the X on one Tuesday deleted
    // every Tuesday, for good, with nothing to undo it.
    //
    // `skip` false restores. Both are idempotent: removing an already-removed
    // night and restoring one that was never removed report success without
    // writing, so a double-click or a stale page can't produce an error about
    // something already true.
    //
    // Removed nights are never pruned, past ones included: unavailableOn() is
    // asked about finished nights too (a logged event's page), and dropping an
    // old exception would rewrite "they were here" back into "on LOA".
    async setOccurrenceSkipped(guild, { id, date, skip, discordId, isAdmin }) {
      if (!isValidDate(date)) throw httpError(400, 'Date must be in YYYY-MM-DD format.');
      const db = tenantDb(supabase, guild.id);
      // Scoped, like cancel(): another guild's LOA is not found, not forbidden.
      const { data: entry } = await db.from('loa_entries')
        .select('id, discord_id, type, day_of_week, skip_dates').eq('id', id).maybeSingle();
      if (!entry) throw httpError(404, 'LOA not found.');
      if (String(entry.discord_id) !== String(discordId) && !isAdmin) throw httpError(403, 'You can only change your own LOA.');
      if (entry.type !== 'recurring') {
        throw httpError(400, 'Only a recurring LOA has nights to remove. Cancel this one instead.');
      }
      // The date has to be a night the rule actually lands on, or the exception
      // describes nothing and sits on the row forever looking like it does
      // something. A stale page is the realistic way to get here.
      if (dayOfWeek(date) !== entry.day_of_week) {
        throw httpError(400, "That date isn't one this LOA covers.");
      }

      const current = Array.isArray(entry.skip_dates) ? entry.skip_dates.map(String) : [];
      const has = current.includes(date);
      if (skip === has) return { changed: false, skipDates: current };

      // Read-modify-write rather than an RPC doing array_append. What this
      // could lose to is two people excepting two DIFFERENT nights of the same
      // member's rule in the same instant — not something that happens to a
      // rule one member owns. Sorted so the stored order is stable.
      const next = skip ? [...current, date].sort() : current.filter((d) => d !== date);
      const { error } = await db.from('loa_entries').update({ skip_dates: next }).eq('id', id);
      if (error) {
        console.error('loa.setOccurrenceSkipped error:', error.message);
        throw httpError(500, skip ? 'Failed to remove that night.' : 'Failed to put that night back.');
      }
      return { changed: true, skipDates: next };
    },
  };
};

module.exports.loaSkipsDate = loaSkipsDate;
module.exports.loaInScope = loaInScope;
module.exports.isValidTimeZone = isValidTimeZone;
module.exports.localToGuildTime = localToGuildTime;
module.exports.guildToLocalTime = guildToLocalTime;
module.exports.nextNightOn = nextNightOn;
module.exports.zoneLabel = zoneLabel;
module.exports.tzOf = tzOf;
module.exports.clockInGuildTz = clockInGuildTz;

module.exports.todayInGuildTz = todayInGuildTz;
module.exports.parseTimeOfDay = parseTimeOfDay;
module.exports.daySlot = daySlot;
module.exports.guildDayOfWeek = guildDayOfWeek;
module.exports.isAfterMidnight = isAfterMidnight;
// No GUILD_DAY_START export any more: there is no such thing process-wide.
// Callers pass the guilds row and the helpers above read its day_start.
