// Timezone and guild-night rollover, delivered at runtime by GET /api/guild.
//
// These used to be compiled in from shared/guild.json. On a deployment serving
// one guild that was fine; serving many it is not, because the bundle is shared
// and whichever guild was built in would define the rollover for everyone —
// two guilds with different day_start values disagreeing, silently, about which
// night an 00:30 event belongs to.
//
// So the values are module state configured once at boot by configureGuildTime()
// and again on a guild switch. Every function below reads them live rather than
// closing over them, which is what makes reconfiguration take effect.
//
// The defaults exist only to keep these functions total if something calls them
// before configuration; GuildProvider blocks rendering until the real values
// have landed, so nothing user-facing should ever see them.
const DEFAULT_TZ = 'America/New_York';
const DEFAULT_DAY_START = '01:00';
let guildTz = DEFAULT_TZ;
let dayStart = DEFAULT_DAY_START;

// A missing or malformed value falls back to the DEFAULT, exactly as
// backend/loa.js's dayStartMinOf and tzOf do — not to whatever the previous
// guild set. Keeping the old value meant that after switching guilds, a guild
// whose day_start didn't parse was shown the last guild's rollover while the
// server used 01:00. test/guildNightConformance.js pins the two together.
export function configureGuildTime({ timezone, dayStart: start } = {}) {
  guildTz = timezone || DEFAULT_TZ;
  dayStart = /^\d{2}:\d{2}$/.test(start || '') ? start : DEFAULT_DAY_START;
}

// Accessors, not constants. `export const GUILD_TZ = guildTz` would freeze the
// first guild's value into the bundle at import time — the exact bug this
// replaces — so nothing here is ever captured, only read through a call.
export const guildTimezone = () => guildTz;

// Mirror of the guild-night model in backend/loa.js — keep the two in step.
// A guild night doesn't end at midnight: the 12:30am Guild Field Boss is the
// tail of the previous evening's block, not the start of a new day. The
// schedule stores each event on the calendar day it actually occurs (Sunday
// 00:30), and these map it back to the night it belongs to (Saturday).
const MINUTES_PER_DAY = 1440;

const minutesOf = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
};

export const guildDayStart = () => dayStart;
const dayStartMin = () => minutesOf(dayStart);

// Where a wall-clock time falls within the guild night, as minutes from its
// start — so 00:30 (1470) sorts after 21:00 (1260) instead of before it, which
// is what comparing "HH:MM" as text would give you.
export function daySlot(hhmm) {
  const mins = minutesOf(hhmm);
  return mins < dayStartMin() ? mins + MINUTES_PER_DAY : mins;
}

// The day-of-week a scheduled event belongs to, from the calendar day and time
// it's stored under: a 00:30 event stored on Sunday is part of Saturday night.
export function guildDayOfWeek(dow, eventTime) {
  if (!eventTime || minutesOf(eventTime) >= dayStartMin()) return dow;
  return (dow + 6) % 7;
}

// True when an event runs after midnight, so its calendar day is a day ahead
// of the night it belongs to — worth labelling wherever it's listed.
export const isAfterMidnight = (eventTime) => Boolean(eventTime) && minutesOf(eventTime) < dayStartMin();

// One night lifted out of a recurring LOA (saas_018). Mirror of loaSkipsDate
// in backend/loa.js, held in step by test/guildNightConformance.js: a drift
// here shows someone as away on a night they said they'd be there, or hides
// someone who is genuinely out.
export function loaSkipsDate(entry, dateStr) {
  if (entry?.type !== 'recurring') return false;
  const skips = entry.skip_dates;
  return Array.isArray(skips) && skips.includes(dateStr);
}

// Does this LOA concern the event being asked about? Mirror of loaInScope in
// backend/loa.js (see there for the three kinds of question), held in step by
// test/guildNightConformance.js. A one-off (oneOff, with its signupId) counts
// only its own LOAs and whole-night ones — not the 8pm raid's.
export function loaInScope(entry, { eventScheduleId = null, signupId = null, oneOff = false } = {}) {
  if (entry?.signup_id) {
    if (signupId) return String(entry.signup_id) === String(signupId);
    return !eventScheduleId && !oneOff;
  }
  if (oneOff) return !entry?.event_schedule_id;
  return !entry?.event_schedule_id || !eventScheduleId || entry.event_schedule_id === eventScheduleId;
}

// Events for one guild night, newest-last. Not a plain day_of_week filter:
// Saturday night's list has to pull in the Sunday 00:30 row and leave Sunday
// evening's rows out.
export function eventsForGuildDay(schedule, dow) {
  return (schedule || [])
    .filter((s) => guildDayOfWeek(s.day_of_week, s.event_time) === dow)
    .sort((a, b) => (a.event_time ? daySlot(a.event_time) : -1) - (b.event_time ? daySlot(b.event_time) : -1)
      || String(a.name).localeCompare(String(b.name)));
}

// "Today" as YYYY-MM-DD in the guild's own timezone, not the browser's. Plain
// new Date().toISOString().slice(0, 10) reads the UTC calendar day, which
// rolls over to tomorrow from ~7-8pm ET onward — right when officers are
// building rosters for that night's event — so date defaults/comparisons
// against LOA entries need this instead. Rolls at GUILD_DAY_START rather than
// midnight for the same reason: at 12:30am the night in progress is still
// last night's.
export function todayInGuildTz() {
  const shifted = new Date(Date.now() - dayStartMin() * 60_000);
  return shifted.toLocaleDateString('en-CA', { timeZone: guildTz });
}

// A guild-clock "HH:MM" as "9:00 PM ET", labelled with THIS guild's zone. The
// name is historical: it used to append " ET" whatever the guild's timezone,
// so a London guild's schedule read "9:00 PM ET" for 9pm London.
export function fmtTimeEst(t) {
  if (!t) return '';
  const [h, m] = t.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const zone = zoneLabel(guildTz);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${ampm}${zone ? ` ${zone}` : ''}`;
}

// Per-member display preference for how full timestamps (created_at,
// awarded_at, etc.) are shown — defaults to guild time until a member
// explicitly picks something else in Settings. Bare recurring times
// (fmtTimeEst above — event schedules, LOA windows) are NOT affected by this
// and stay on the guild's clock: they have no attached date, so there's no
// safe way to resolve DST when converting them to an arbitrary zone.
const DISPLAY_TZ_KEY = 'displayTimezone';

export function getDisplayTimezone() {
  return localStorage.getItem(DISPLAY_TZ_KEY) || guildTz;
}

export function setDisplayTimezone(tz) {
  localStorage.setItem(DISPLAY_TZ_KEY, tz);
}

// ── A MEMBER'S OWN CLOCK ─────────────────────────────────────────────────────
// LOA times are stored on the guild's clock but typed on the member's, so the
// LOA form converts before it submits. Mirrors the functions of the same names
// in backend/loa.js (the /loa Discord command's copy), which take the guilds
// row where these read the configured guild; test/guildNightConformance.js
// holds the two in step, per guild.

export function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// The zone the browser reports, or null if it reports nothing usable.
export function browserTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimeZone(tz) ? tz : null;
  } catch {
    return null;
  }
}

// The clock this member types LOA times on: the zone they picked in Settings
// if they picked one, else their browser's, else the guild's. Unlike
// getDisplayTimezone, an untouched setting does NOT mean guild time here —
// nobody should have to convert their own evening into another zone.
export function getMemberTimezone() {
  let picked = null;
  try { picked = localStorage.getItem(DISPLAY_TZ_KEY); } catch { /* storage blocked */ }
  if (isValidTimeZone(picked)) return picked;
  return browserTimezone() || guildTz;
}

const wallFormats = new Map();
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

// The instant a wall-clock date and time occur in `tz` (two passes, for DST).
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

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/;
const cleanHhmm = (t) => {
  const m = HHMM_RE.exec(String(t || ''));
  return m ? `${m[1]}:${m[2]}` : null;
};
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// "HH:MM" on the member's clock to "HH:MM" on the guild's, for the guild night
// `nightDate`. The time is placed inside that night (day_start to day_start on
// the guild's clock), so "2am" typed in London for Saturday night is 9pm ET
// Saturday. Unusable input passes through unchanged.
export function localToGuildTime(hhmm, fromTz, nightDate) {
  const clean = cleanHhmm(hhmm);
  if (!clean) return null;
  if (!fromTz || fromTz === guildTz || !isValidTimeZone(fromTz) || !DATE_ONLY_RE.test(nightDate || '')) return clean;
  const start = instantIn(nightDate, dayStart, guildTz);
  const end = instantIn(shiftDate(nightDate, 1), dayStart, guildTz);
  let at = null;
  for (const offset of [0, 1, -1, 2]) {
    const ms = instantIn(shiftDate(nightDate, offset), clean, fromTz);
    if (ms >= start && ms < end) { at = ms; break; }
  }
  if (at === null) at = instantIn(nightDate, clean, fromTz);
  return wallClockAt(at, guildTz).hhmm;
}

// A stored guild-clock time as it reads on `toTz`'s clock that night.
export function guildToLocalTime(hhmm, toTz, nightDate) {
  const clean = cleanHhmm(hhmm);
  if (!clean) return null;
  if (!toTz || toTz === guildTz || !isValidTimeZone(toTz) || !DATE_ONLY_RE.test(nightDate || '')) return clean;
  const day = minutesOf(clean) < dayStartMin() ? shiftDate(nightDate, 1) : nightDate;
  return wallClockAt(instantIn(day, clean, guildTz), toTz).hhmm;
}

// The next guild night (tonight included) on `dow` — the date a recurring
// LOA's times are converted against, since the rule itself has none.
export function nextNightOn(dow, from = todayInGuildTz()) {
  const today = new Date(`${from}T12:00:00Z`).getUTCDay();
  return shiftDate(from, (((dow - today) % 7) + 7) % 7);
}

// A zone's short name as people write it ("ET", "GMT", "GMT+10").
export function zoneLabel(tz, ms = Date.now()) {
  if (!isValidTimeZone(tz)) return '';
  const raw = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
    .formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value || '';
  const seasonal = /^([A-Z])[SD]T$/.exec(raw);
  return seasonal ? `${seasonal[1]}T` : raw;
}

// Curated list for the Settings picker and the LOA form's "Times are in" —
// not every IANA zone, just enough to cover where members are likely to be.
// The /loa command's COMMON_TIMEZONES (backend/discordGateway.js) offers the
// same ones first.
export const TIMEZONE_OPTIONS = [
  { value: 'America/New_York', label: 'Eastern (ET)' },
  { value: 'America/Chicago', label: 'Central (CT)' },
  { value: 'America/Denver', label: 'Mountain (MT)' },
  { value: 'America/Phoenix', label: 'Arizona (MST)' },
  { value: 'America/Los_Angeles', label: 'Pacific (PT)' },
  { value: 'America/Anchorage', label: 'Alaska (AKT)' },
  { value: 'Pacific/Honolulu', label: 'Hawaii (HST)' },
  { value: 'America/Mexico_City', label: 'Mexico City' },
  { value: 'America/Sao_Paulo', label: 'Brasília (BRT)' },
  { value: 'UTC', label: 'UTC' },
  { value: 'Europe/London', label: 'London (GMT/BST)' },
  { value: 'Europe/Paris', label: 'Central Europe (CET)' },
  { value: 'Europe/Moscow', label: 'Moscow (MSK)' },
  { value: 'Asia/Dubai', label: 'Dubai (GST)' },
  { value: 'Asia/Kolkata', label: 'India (IST)' },
  { value: 'Asia/Shanghai', label: 'China (CST)' },
  { value: 'Asia/Tokyo', label: 'Japan (JST)' },
  { value: 'Australia/Sydney', label: 'Sydney (AET)' },
];

export function fmtDatetime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const tz = getDisplayTimezone();
  const zoneName = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
    .formatToParts(d).find((p) => p.type === 'timeZoneName')?.value || '';
  return d.toLocaleString('en-US', {
    month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
    timeZone: tz,
  }) + (zoneName ? ` ${zoneName}` : '');
}
