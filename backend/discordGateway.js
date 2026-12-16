// backend/discordGateway.js — Lightweight discord.js gateway client.
// Maintains a WebSocket connection so we can read voice-channel state (which the
// REST API does not expose), and handles the guild's slash commands.
const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, MessageFlags, ChannelType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const createEliteTimers = require('./eliteTimers');
const createLoa = require('./loa');
const createIdentities = require('./identities');
const createMemberTimezones = require('./memberTimezones');
const createAttendance = require('./attendance');
const createLateAttendance = require('./lateAttendance');
const createEventSignups = require('./eventSignups');
const guildRegistry = require('./guildRegistry');

const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
// ── Per-guild config, from interaction.guildHall only ───────────────────────
// One bot serves many servers, so nothing here may be decided at import time.
// There is no env fallback: a channel or role list left empty on a guilds row
// used to resolve to the deployment's own values, which meant one guild's LOA
// posts landing in another guild's channel, and one guild's officers holding
// officer powers inside another guild. An unconfigured guild gets nothing and
// is told so (plan tasks 8 and 9).
const loaChannelOf = (g) => (g && g.loa_channel_id) || '';
const announceChannelOf = (g) => (g && g.announce_channel_id) || '';
// Signups fall back to the announce channel, so a guild that never configures
// one still gets working posts in the place it already talks about events.
// Deliberately a guilds column and not an env var: one deployment serves many
// guilds, and an env fallback would drop every tenant's signups into whichever
// channel the deployment happened to name (see test/leakAudit.js check 5).
const signupChannelOf = (g) => (g && g.signup_channel_id) || announceChannelOf(g);
// The one channel the bot READS instead of posting to: the voice channel
// /attendance snaps when the officer running it isn't standing in one. No
// fallback to any of the above — they are text channels, and snapping one would
// silently record an empty night.
const attendanceVoiceOf = (g) => (g && g.attendance_voice_channel_id) || '';
const adminRolesOf = (g) => (Array.isArray(g && g.admin_role_ids)
  ? g.admin_role_ids.map(String).filter(Boolean) : []);
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// "21:00" -> "9:00 PM", for echoing a recurring LOA's start time back in chat.
function fmt12h(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

// ── A MEMBER'S OWN CLOCK, IN /loa ────────────────────────────────────────────
// /loa times are typed on the member's clock and stored on the guild's. Discord
// never tells a bot where a user is, so the zone comes from the `timezone`
// option (remembered once given) or from the website, which saves each
// member's timezone when they visit (member_timezones, saas_020).
const TIMEZONE_OPTION_HELP = 'Your timezone — only needed once, it’s remembered (blank = the one saved for you)';

// The zones offered first, before the full IANA list. Mirrors the Settings
// picker on the website (TIMEZONE_OPTIONS in frontend/src/timeUtils.js).
const COMMON_TIMEZONES = [
  ['America/New_York', 'Eastern (ET)'],
  ['America/Chicago', 'Central (CT)'],
  ['America/Denver', 'Mountain (MT)'],
  ['America/Phoenix', 'Arizona (MST)'],
  ['America/Los_Angeles', 'Pacific (PT)'],
  ['America/Anchorage', 'Alaska (AKT)'],
  ['Pacific/Honolulu', 'Hawaii (HST)'],
  ['America/Mexico_City', 'Mexico City'],
  ['America/Sao_Paulo', 'Brasília (BRT)'],
  ['UTC', 'UTC'],
  ['Europe/London', 'London (GMT/BST)'],
  ['Europe/Paris', 'Central Europe (CET)'],
  ['Europe/Moscow', 'Moscow (MSK)'],
  ['Asia/Dubai', 'Dubai (GST)'],
  ['Asia/Kolkata', 'India (IST)'],
  ['Asia/Shanghai', 'China (CST)'],
  ['Asia/Tokyo', 'Japan (JST)'],
  ['Australia/Sydney', 'Sydney (AET)'],
];

// What people actually type for the North American zones.
const ZONE_ABBREVIATIONS = {
  et: 'America/New_York', est: 'America/New_York', edt: 'America/New_York', eastern: 'America/New_York',
  ct: 'America/Chicago', cst: 'America/Chicago', cdt: 'America/Chicago', central: 'America/Chicago',
  mt: 'America/Denver', mst: 'America/Denver', mdt: 'America/Denver', mountain: 'America/Denver',
  pt: 'America/Los_Angeles', pst: 'America/Los_Angeles', pdt: 'America/Los_Angeles', pacific: 'America/Los_Angeles',
  gmt: 'Europe/London', bst: 'Europe/London', utc: 'UTC',
};

let allZones = null;
const ianaZones = () => {
  if (!allZones) {
    try { allZones = Intl.supportedValuesOf('timeZone'); } catch { allZones = COMMON_TIMEZONES.map(([v]) => v); }
  }
  return allZones;
};

// A typed or picked timezone to an IANA name, or null. Autocomplete hands back
// the IANA value, but a member can also just type "CST" or "chicago".
function resolveTimezoneInput(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const abbreviated = ZONE_ABBREVIATIONS[s.toLowerCase()];
  if (abbreviated) return abbreviated;
  if (createLoa.isValidTimeZone(s)) {
    // Intl accepts any casing; store the canonical spelling.
    return ianaZones().find((z) => z.toLowerCase() === s.toLowerCase()) || s;
  }
  const q = s.toLowerCase().replace(/\s+/g, '_');
  const common = COMMON_TIMEZONES.find(([v, label]) => label.toLowerCase().includes(s.toLowerCase()) || v.toLowerCase().includes(q));
  if (common) return common[0];
  return ianaZones().find((z) => z.toLowerCase().includes(q)) || null;
}

function timezoneChoices(query) {
  const q = String(query || '').trim().toLowerCase();
  const qz = q.replace(/\s+/g, '_');
  const label = (tz) => {
    const common = COMMON_TIMEZONES.find(([v]) => v === tz);
    return common ? `${common[1]} — ${tz}` : tz.replace(/_/g, ' ');
  };
  const abbreviated = ZONE_ABBREVIATIONS[q];
  const common = COMMON_TIMEZONES.map(([v]) => v)
    .filter((v) => !q || v === abbreviated || label(v).toLowerCase().includes(q) || v.toLowerCase().includes(qz));
  const rest = q ? ianaZones().filter((z) => z.toLowerCase().includes(qz) && !common.includes(z)) : [];
  return [...common, ...rest].slice(0, 25).map((tz) => ({ name: label(tz).slice(0, 100), value: tz }));
}

// Whose clock the typed times are on. Always the person typing them — an
// officer filing for someone else types on their own clock, as on the website.
// The option wins (and is remembered); otherwise the saved zone; otherwise
// null, which means the guild's clock.
async function invokerTimezone(interaction) {
  const raw = interaction.options.getString('timezone');
  if (raw) {
    const tz = resolveTimezoneInput(raw);
    if (!tz) return { error: `I don't recognise "${raw}" as a timezone. Pick one from the list.` };
    // Best-effort: a failed save costs them typing it again next time.
    if (memberTimezones) memberTimezones.set(interaction.user.id, tz).catch(() => {});
    return { tz };
  }
  return { tz: memberTimezones ? await memberTimezones.get(interaction.user.id) : null };
}

// The guild's zone name for a night ("ET"), or for now when there's no date.
function guildZoneLabelFor(guildHall, dateStr) {
  const ms = dateStr ? Date.parse(`${dateStr}T17:00:00Z`) : Date.now();
  return createLoa.zoneLabel(createLoa.tzOf(guildHall), Number.isFinite(ms) ? ms : Date.now());
}

// "from **9:00 PM ET** to **10:00 PM ET**" — guild-clock times, labelled with
// the guild's zone, whatever clock the member typed them on.
function guildTimeRange(guildHall, startTime, endTime, dateStr) {
  if (!startTime) return '';
  const zone = guildZoneLabelFor(guildHall, dateStr);
  const at = (t) => `**${fmt12h(t)}${zone ? ` ${zone}` : ''}**`;
  return endTime ? ` from ${at(startTime)} to ${at(endTime)}` : ` from ${at(startTime)}`;
}

// The same times back on the member's clock, for the reply only they see:
// " (8:00 PM – 9:00 PM your time)". Empty when they're on the guild's clock.
function localTimeNote(guildHall, startTime, endTime, tz, nightDate) {
  if (!startTime || !tz || tz === createLoa.tzOf(guildHall)) return '';
  const local = (t) => fmt12h(createLoa.guildToLocalTime(t, tz, nightDate, guildHall));
  return endTime ? ` (${local(startTime)} – ${local(endTime)} your time)` : ` (${local(startTime)} your time)`;
}

// When times were given but nothing says where the member is, they were read
// on the guild's clock — say so, and how to fix it for next time.
function unknownZoneHint(guildHall, startTime, tz) {
  if (!startTime || tz) return '';
  const zone = guildZoneLabelFor(guildHall, null) || 'guild time';
  return `\nTimes were read as ${zone}. In another timezone? Add the \`timezone\` option once and I'll remember it (visiting the website sets it too).`;
}

// Resolves a freeform time like "9:30pm", "930pm", "2130" or "930et" to the UTC
// instant it occurs today in the guild's timezone, for the /announce command.
// Strips a trailing ET/EST/EDT (redundant — the guild only operates in one zone)
// and expands compact digit shorthand ("930" -> "9:30") before handing off to
// loa.js's am/pm resolution — bare digits with no am/pm are read as 24-hour,
// same convention used everywhere else in this file, so the confirmation
// message always echoes the resolved time back for the officer to sanity-check.
function parseAnnounceTime(input, timeZone) {
  let s = String(input || '').trim().replace(/\s*(et|est|edt)$/i, '').trim();
  const compact = /^(\d{1,2})(\d{2})\s*([ap]\.?m\.?)?$/i.exec(s);
  if (compact) s = `${compact[1]}:${compact[2]}${compact[3] ? ` ${compact[3]}` : ''}`;

  const hhmm = createLoa.parseTimeOfDay(s);
  if (!hhmm) return null;
  const [hour, minute] = hhmm.split(':').map(Number);
  return createEliteTimers.guildTimeToday(hour, minute, timeZone);
}

let client = null;
let ready = false;
let eliteTimers = null;
let loa = null;
let identities = null;
let attendance = null;
let lateAttendance = null;
let signups = null;
let memberTimezones = null;
// Kept so handleInteraction can resolve the tenant registry per interaction;
// the modules above are built once at boot and no longer carry a guild.
let db = null;

// Wire the data modules. Separated from connecting to Discord so the
// interaction path can be exercised without a gateway connection — see the test
// seam at the bottom of this file.
function wireModules(supabase) {
  db = supabase;
  eliteTimers = supabase ? createEliteTimers(supabase) : null;
  // identities BEFORE loa: loa takes it so LOA names resolve to the site alias
  // rather than the Discord username. Built the other way round it would have
  // received `null` and silently fallen back — the LOA would still save, it
  // would just show the wrong name, which is the hardest kind of wrong to spot.
  identities = supabase ? createIdentities(supabase) : null;
  memberTimezones = supabase ? createMemberTimezones(supabase) : null;
  loa = supabase ? createLoa(supabase, identities) : null;
  attendance = supabase ? createAttendance(supabase) : null;
  lateAttendance = supabase ? createLateAttendance(supabase, identities) : null;
  signups = supabase ? createEventSignups(supabase, identities) : null;
}

function start(supabase) {
  db = supabase;
  // The token alone is enough now: which servers the bot serves comes from the
  // registry as interactions arrive, not from env.
  if (!BOT_TOKEN) {
    console.warn('⚠️  Discord gateway disabled — DISCORD_BOT_TOKEN missing.');
    return;
  }

  wireModules(supabase);

  client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
    ],
  });

  client.once('clientReady', async () => {
    ready = true;
    console.log('✅ Discord gateway connected');
    // /announce has no supabase dependency, so commands are always (re)registered
    // once the bot connects, regardless of which optional modules are configured.
    await registerCommands();
    startSignupSweep();
    // Catch servers that removed (or re-added) the bot while we were offline.
    reconcileBotPresence().catch((err) => console.error('Bot presence reconcile failed:', err.message));
  });

  // The bot leaving a server, or being added back. An `available: false`
  // delete is a Discord outage on that server, not a removal — ignored, or a
  // blip would flag every guild on the affected shard.
  client.on('guildDelete', (g) => {
    if (!g || g.available === false) return;
    markBotPresence(g.id, false).catch((err) => console.error('Bot presence update failed:', err.message));
  });
  client.on('guildCreate', (g) => {
    if (!g) return;
    markBotPresence(g.id, true).catch((err) => console.error('Bot presence update failed:', err.message));
  });

  client.on('interactionCreate', handleInteraction);

  client.on('error', (err) => console.error('Discord gateway error:', err.message));

  client.login(BOT_TOKEN).catch((err) => {
    console.error('❌ Discord gateway login failed:', err.message);
  });
}

// ── Is the bot still in each guild's server? ────────────────────────────────
// Recorded on guilds.bot_removed_at (migrations/saas_016). Only a CHANGE is
// written and reported: the update is conditional on the current value, so a
// repeat event, or a reconcile that agrees with the database, does nothing —
// and two processes racing the same event report it once.
//
// The listener is how staff hear about it (server.js posts to the staff
// channel). Set from outside so this file reads no platform config itself.
let presenceListener = null;
function setPresenceListener(fn) { presenceListener = typeof fn === 'function' ? fn : null; }

// Guild Hall's own support tickets (supportTickets.js), in the HQ server only.
// Set from outside for the same reason as the listener above. Must be set before
// the gateway connects, so /ticketpanel is registered with the other commands.
let supportTickets = null;
function setSupportTickets(handler) { supportTickets = handler || null; }

async function markBotPresence(discordGuildId, present) {
  if (!db || !discordGuildId) return false;
  let q = db.from('guilds')
    .update({ bot_removed_at: present ? null : new Date().toISOString() })
    .eq('discord_guild_id', String(discordGuildId));
  q = present ? q.not('bot_removed_at', 'is', null) : q.is('bot_removed_at', null);
  const { data, error } = await q.select('discord_guild_id, house, tag');
  if (error) throw new Error(error.message);
  const row = data && data[0];
  if (!row) return false; // not one of ours, or nothing changed
  console.log(`Bot ${present ? 'added back to' : 'removed from'} ${row.house} [${row.tag}] (${row.discord_guild_id}).`);
  if (presenceListener) {
    Promise.resolve(presenceListener({ present, discordGuildId: row.discord_guild_id, house: row.house, tag: row.tag }))
      .catch(() => {});
  }
  return true;
}

// Every registered guild against the servers the bot can actually see. Run on
// connect: a server that kicked the bot while it was offline sends no event.
async function reconcileBotPresence() {
  if (!db || !client || !client.guilds) return { removed: 0, restored: 0 };
  const { data, error } = await db.from('guilds')
    .select('discord_guild_id, bot_removed_at').neq('status', 'deleted');
  if (error) throw new Error(error.message);
  let removed = 0, restored = 0;
  for (const g of data || []) {
    const present = client.guilds.cache.has(String(g.discord_guild_id));
    if (present === !g.bot_removed_at) continue; // already agrees
    if (await markBotPresence(g.discord_guild_id, present)) {
      if (present) restored++; else removed++;
    }
  }
  if (removed || restored) console.log(`Bot presence: ${removed} removed, ${restored} restored since last connect.`);
  return { removed, restored };
}

// The connected Discord server, by id. Takes the id rather than closing over
// one: the bot is in every tenant's server, and picking the wrong cache entry
// would post one guild's LOA or announcement into another's channel.
function getGuild(discordGuildId) {
  if (!ready || !client) return null;
  const id = String(discordGuildId || '');
  return (id && client.guilds.cache.get(id)) || null;
}

// ── /elitetimer, /elitetimers, /loa ──────────────────────────────────────────
async function registerCommands() {
  if (!CLIENT_ID) {
    console.warn('⚠️  DISCORD_CLIENT_ID missing — commands were not registered.');
    return;
  }
  const commands = [];

  if (eliteTimers) {
    const reportCommand = new SlashCommandBuilder()
      .setName('elitetimer')
      .setDescription('Report an elite boss kill and start its respawn timer.')
      .addStringOption((opt) =>
        opt.setName('location').setDescription('Where it was killed').setRequired(true)
          .addChoices(...eliteTimers.locations.map((name) => ({ name, value: name })))
      )
      .addStringOption((opt) =>
        opt.setName('time').setDescription('Kill time, e.g. 6:40pm').setRequired(true)
      );

    const listCommand = new SlashCommandBuilder()
      .setName('elitetimers')
      .setDescription('Show the current respawn status of all elite bosses.');

    commands.push(reportCommand.toJSON(), listCommand.toJSON());
  }

  if (loa) {
    const loaCommand = new SlashCommandBuilder()
      .setName('loa')
      .setDescription('Manage your leave of absence.')
      .addSubcommand((sub) =>
        sub.setName('event')
          .setDescription('Request LOA for a single date — one event, or everything from a time onward.')
          .addStringOption((opt) => opt.setName('date').setDescription('Event date, YYYY-MM-DD').setRequired(true))
          .addStringOption((opt) => opt.setName('reason').setDescription('Visible to officers only').setRequired(true))
          .addStringOption((opt) => opt.setName('event').setDescription('Which event (leave blank + set a start time for "everything after X")').setRequired(false).setAutocomplete(true))
          .addStringOption((opt) => opt.setName('start_time').setDescription('Absent from this time onward, in your time, e.g. 9:00 PM (blank = just the picked event)').setRequired(false))
          .addStringOption((opt) => opt.setName('end_time').setDescription('Back after this time, in your time, e.g. 10:00 PM (blank = out for the rest of the day)').setRequired(false))
          .addStringOption((opt) => opt.setName('timezone').setDescription(TIMEZONE_OPTION_HELP).setRequired(false).setAutocomplete(true))
          .addUserOption((opt) => opt.setName('member').setDescription('Officers only: submit on behalf of this member').setRequired(false))
      )
      .addSubcommand((sub) =>
        sub.setName('range')
          .setDescription('Request LOA for a date range.')
          .addStringOption((opt) => opt.setName('start_date').setDescription('Start date, YYYY-MM-DD').setRequired(true))
          .addStringOption((opt) => opt.setName('end_date').setDescription('End date, YYYY-MM-DD').setRequired(true))
          .addStringOption((opt) => opt.setName('reason').setDescription('Visible to officers only').setRequired(true))
          .addUserOption((opt) => opt.setName('member').setDescription('Officers only: submit on behalf of this member').setRequired(false))
      )
      .addSubcommand((sub) =>
        sub.setName('recurring')
          .setDescription('Always out on the same day every week, until cancelled.')
          .addStringOption((opt) => opt.setName('day').setDescription('Day of the week').setRequired(true)
            .addChoices(...DAY_NAMES.map((name, value) => ({ name, value: String(value) }))))
          .addStringOption((opt) => opt.setName('reason').setDescription('Visible to officers only').setRequired(true))
          .addStringOption((opt) => opt.setName('event').setDescription('Leave blank for the whole day').setRequired(false).setAutocomplete(true))
          .addStringOption((opt) => opt.setName('start_time').setDescription('Absent from this time onward, in your time, e.g. 9:00 PM (blank = all day)').setRequired(false))
          .addStringOption((opt) => opt.setName('end_time').setDescription('Back after this time, in your time, e.g. 10:00 PM (blank = out for the rest of the day)').setRequired(false))
          .addStringOption((opt) => opt.setName('timezone').setDescription(TIMEZONE_OPTION_HELP).setRequired(false).setAutocomplete(true))
          .addUserOption((opt) => opt.setName('member').setDescription('Officers only: submit on behalf of this member').setRequired(false))
      )
      .addSubcommand((sub) =>
        sub.setName('cancel')
          .setDescription('Cancel one of your upcoming LOAs (officers: anyone’s).')
          .addStringOption((opt) => opt.setName('entry').setDescription('Which LOA to cancel').setRequired(true).setAutocomplete(true))
      );

    commands.push(loaCommand.toJSON());
  }

  if (attendance) {
    const attendanceCommand = new SlashCommandBuilder()
      .setName('attendance')
      .setDescription('Officers: snap a voice channel and log attendance for a scheduled event.')
      .addStringOption((opt) =>
        opt.setName('event').setDescription('Which scheduled event').setRequired(true).setAutocomplete(true)
      )
      .addChannelOption((opt) =>
        opt.setName('channel').setDescription('Voice channel to snap (defaults to your current voice channel)')
          .addChannelTypes(ChannelType.GuildVoice).setRequired(false)
      )
      .addStringOption((opt) =>
        opt.setName('date').setDescription('Event date, YYYY-MM-DD (defaults to today)').setRequired(false)
      );

    commands.push(attendanceCommand.toJSON());
  }

  if (lateAttendance) {
    // The member's half of attendance, and the only attendance command that
    // isn't officers-only. Nothing here writes an attendance record — it files
    // a request an officer decides on the website.
    //
    // No date or channel option: the autocomplete IS the eligibility check, so
    // the list a member sees is exactly the events they can still ask about.
    // Anything they could type by hand would have to be re-validated and
    // refused, which is a worse conversation than an empty list.
    const lateCommand = new SlashCommandBuilder()
      .setName('attendance-late')
      .setDescription('Were you there but not on the list? Ask an officer to add you.')
      .addStringOption((opt) =>
        opt.setName('event').setDescription('Which night').setRequired(true).setAutocomplete(true)
      )
      .addStringOption((opt) =>
        opt.setName('reason').setDescription('Anything that helps an officer decide (optional)').setRequired(false)
      );
    commands.push(lateCommand.toJSON());
  }

  // No supabase dependency — this just posts a message, so it's always available
  // once the bot itself is running (missing channel/role config is reported at
  // run time instead of skipping registration).
  const announceCommand = new SlashCommandBuilder()
    .setName('announce')
    .setDescription('Officers: post a timed announcement (e.g. "get into CTA Comms") with a dynamic timestamp.')
    .addStringOption((opt) =>
      opt.setName('time').setDescription('e.g. 9:30pm, 930pm, 2130').setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('message').setDescription('Use {time} to place the time inline, e.g. "roll call {time} in CTA comms"').setRequired(false)
    )
    .addRoleOption((opt) =>
      opt.setName('role').setDescription('Role to ping (optional)').setRequired(false)
    );
  commands.push(announceCommand.toJSON());

  const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
  try {
    // GLOBAL, not per-guild (plan task 12). Guild-scoped registration publishes
    // the commands to one server only, so every other tenant's members would
    // see nothing. Global commands appear everywhere the bot is, and
    // resolveTenant() is what decides whether a given server may use them.
    // Trade-off: global registration can take up to an hour to propagate,
    // where guild-scoped was instant.
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log(`✅ Registered ${commands.length} global slash command(s)`);
  } catch (err) {
    console.error('❌ Failed to register commands:', err.message);
  }

  // The exception to global: /ticketpanel exists in the HQ server only, so no
  // tenant ever sees a Guild Hall staff command in their own server.
  if (supportTickets) {
    try {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, supportTickets.guildId), { body: supportTickets.commands });
      console.log('✅ Registered support ticket command(s) in the HQ server');
    } catch (err) {
      console.error('❌ Failed to register support ticket commands:', err.message);
    }
  }
}

// FIRST THING, ALWAYS: resolve which tenant this interaction belongs to.
//
// This is plan task 12. Every handler below reads interaction.guildHall.id to
// scope its queries, so resolution has to happen before any of them run and has
// to fail closed — an unregistered or suspended server gets a refusal, never a
// fallback guild. Attaching the row to the interaction keeps the ~15 handlers
// from each having to look it up (and from each being a place to forget).
async function resolveTenant(interaction) {
  if (!interaction.guildId) return null;         // DMs have no guild
  const row = await guildRegistry.resolveByDiscordId(db, interaction.guildId);
  if (row) interaction.guildHall = row;
  return row;
}

async function handleInteraction(interaction) {
  // Support tickets answer before tenant resolution: the HQ server is usually
  // not a registered guild. owns() only claims ticket interactions from the HQ
  // server itself, so nothing from a tenant's server can take this path.
  if (supportTickets && supportTickets.owns(interaction)) return supportTickets.handle(interaction);

  const tenant = await resolveTenant(interaction);
  if (!tenant) {
    // Autocomplete cannot show an error, so return an empty list; a command or
    // a button press gets a plain explanation. Either way nothing downstream
    // runs unscoped. Buttons are included because a signup post outlives any
    // one process — the message is still sitting there, and someone clicking it
    // after a server is deregistered deserves an answer rather than silence.
    if (interaction.isAutocomplete()) return interaction.respond([]).catch(() => {});
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isModalSubmit()) return;
    return interaction.reply({
      content: 'This server is not registered with Guild Hall (or its access is suspended).',
      flags: MessageFlags.Ephemeral,
    }).catch(() => {});
  }

  if (interaction.isAutocomplete()) return handleAutocomplete(interaction);
  // Buttons are namespaced by customId prefix so each family owns its own
  // handler: 'signup:' signups, 'et:' elite timers. Both run only after the
  // tenant is resolved above — a button carries no guild of its own.
  if (interaction.isButton()) {
    if (String(interaction.customId || '').startsWith('et:')) return handleEliteButton(interaction);
    return handleButton(interaction);
  }
  // The only modal is the signup post's LOA reason box. Like the buttons, it
  // carries no guild of its own: the tenant was resolved above, from the
  // server it was submitted in.
  if (interaction.isModalSubmit()) {
    if (String(interaction.customId || '').startsWith('signup:loaform:')) return handleSignupLoaForm(interaction);
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName === 'elitetimer') return handleReport(interaction);
  if (interaction.commandName === 'elitetimers') return handleList(interaction);
  if (interaction.commandName === 'loa') return handleLoa(interaction);
  if (interaction.commandName === 'attendance') return handleAttendance(interaction);
  if (interaction.commandName === 'attendance-late') return handleAttendanceLate(interaction);
  if (interaction.commandName === 'announce') return handleAnnounce(interaction);
}

async function handleReport(interaction) {
  // Ack immediately — Discord requires a response within 3s, and the Supabase
  // round-trip below can occasionally be slower than that. Deferring buys 15 minutes.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (!eliteTimers) {
    return interaction.editReply('Elite timers are not configured right now.');
  }

  const location = interaction.options.getString('location');
  const timeInput = interaction.options.getString('time');
  const killedAt = eliteTimers.parseGuildTimeToday(timeInput, interaction.guildHall.timezone);
  if (!killedAt) {
    return interaction.editReply(`Couldn't understand "${timeInput}" as a time. Try something like \`6:40pm\`.`);
  }

  try {
    const row = await eliteTimers.report(interaction.guildHall.id, location, killedAt, interaction.user.username);
    const killedUnix = Math.floor(new Date(row.killed_at).getTime() / 1000);
    const spawnUnix = Math.floor(new Date(row.next_spawn_at).getTime() / 1000);
    // Edit the ephemeral placeholder to a quiet confirmation, then post the actual
    // timer info as a normal public follow-up — deleting the placeholder first caused
    // a "message could not be loaded" flash in Discord's client.
    await interaction.editReply('Recorded ✅');
    await interaction.followUp(
      `**${location}** killed at <t:${killedUnix}:t> — next spawn <t:${spawnUnix}:F> (<t:${spawnUnix}:R>).`
    );
  } catch (err) {
    console.error('elitetimer command error:', err.message);
    await interaction.editReply('Something went wrong saving that timer.');
  }
}

// ── THE TIMER BOARD ─────────────────────────────────────────────────────────
// One renderer shared by /elitetimers and every button that changes something,
// so the board can never disagree with itself depending on how it was drawn.
// Scoped to one guild: the board a server sees is only ever its own timers.
//
// Relative timestamps (<t:…:R>) are rendered live by Discord, so a board left
// in a channel keeps counting down on its own — the Refresh button is only for
// the parts that are text ("spawn window open" vs "spawns in"), and for picking
// up a report someone made with the command instead of a button.
async function eliteBoard(guildId) {
  const rows = await eliteTimers.all(guildId);
  const byLocation = Object.fromEntries(rows.map((r) => [r.location, r]));
  const now = Date.now();

  const lines = eliteTimers.locations.map((loc) => {
    const row = byLocation[loc];
    if (!row) return `**${loc}** — no report yet`;
    const spawnUnix = Math.floor(new Date(row.next_spawn_at).getTime() / 1000);
    if (new Date(row.next_spawn_at).getTime() > now) {
      return `**${loc}** — spawns <t:${spawnUnix}:R> (<t:${spawnUnix}:t>)`;
    }
    return `**${loc}** — spawn window open (last reported <t:${spawnUnix}:R>)`;
  });

  return {
    content: `${lines.join('\n')}\n\n-# Tap a boss to report it killed **just now**. Use \`/elitetimer\` for a kill that happened earlier.`,
    components: eliteButtons(byLocation, now),
  };
}

// A button per location, five to a row (Discord's limit), plus Refresh.
//
// Success styling for a boss whose window is open — the one you are most
// likely to be reporting — and Secondary for one still on cooldown, so a
// mistaken tap is visually distinct before you make it rather than after.
function eliteButtons(byLocation, now) {
  const buttons = eliteTimers.locations.map((loc) => {
    const row = byLocation[loc];
    const due = !row || new Date(row.next_spawn_at).getTime() <= now;
    return new ButtonBuilder()
      .setCustomId(`et:kill:${loc}`)
      .setLabel(loc)
      .setStyle(due ? ButtonStyle.Success : ButtonStyle.Secondary);
  });
  buttons.push(new ButtonBuilder().setCustomId('et:refresh').setLabel('↻').setStyle(ButtonStyle.Secondary));

  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) {
    rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
  }
  return rows;
}

async function handleList(interaction) {
  await interaction.deferReply();

  if (!eliteTimers) {
    return interaction.editReply('Elite timers are not configured right now.');
  }

  try {
    await interaction.editReply(await eliteBoard(interaction.guildHall.id));
  } catch (err) {
    console.error('elitetimers command error:', err.message);
    await interaction.editReply('Something went wrong reading the timers.');
  }
}

// ── ELITE TIMER BUTTONS ─────────────────────────────────────────────────────
// customId carries everything needed to act, so a board posted last week still
// works after a redeploy. No collector, for the same reason the signup buttons
// don't use one: collectors live in memory and die with the process, which
// would silently kill every board already in the channel.
//
//   et:kill:<location>              tap a boss on the board
//   et:refresh                      redraw the board
//   et:force:<messageId>:<location> confirm an overwrite (see below)
//
// None of these carry a guild. Which guild's timer is written comes from
// interaction.guildHall, resolved from the server the click happened in, so a
// board can only ever report into the guild that is looking at it.
//
// The confirm step exists because reporting is destructive and a button is much
// easier to misclick than a typed command: it overwrites the stored timer and
// the previous kill time is gone. Tapping a boss that is ALREADY due needs no
// confirmation — there is nothing useful to lose. Tapping one still on cooldown
// asks first, because that is either a genuine early kill or a fat finger, and
// only the person tapping knows which.
async function handleEliteButton(interaction) {
  if (!eliteTimers) {
    return interaction.reply({ content: 'Elite timers are not configured right now.', flags: MessageFlags.Ephemeral });
  }

  const guildId = interaction.guildHall.id;
  const [, action, ...rest] = interaction.customId.split(':');

  try {
    if (action === 'refresh') {
      return await interaction.update(await eliteBoard(guildId));
    }

    if (action === 'kill') {
      // Location names may contain anything but were split on ':', so rejoin.
      const location = rest.join(':');
      if (!eliteTimers.locations.includes(location)) {
        return await interaction.reply({ content: `"${location}" isn't a tracked location any more.`, flags: MessageFlags.Ephemeral });
      }

      const existing = (await eliteTimers.all(guildId)).find((r) => r.location === location);
      const nextSpawn = existing ? new Date(existing.next_spawn_at).getTime() : 0;
      if (nextSpawn > Date.now()) {
        const spawnUnix = Math.floor(nextSpawn / 1000);
        return await interaction.reply({
          content: `**${location}** isn't due until <t:${spawnUnix}:t> (<t:${spawnUnix}:R>). Report it killed just now anyway?`,
          flags: MessageFlags.Ephemeral,
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId(`et:force:${interaction.message.id}:${location}`)
              .setLabel('Yes, killed just now').setStyle(ButtonStyle.Danger),
          )],
        });
      }

      // The button is ON the board, so updating this interaction redraws it —
      // one atomic edit, no message id needed.
      const confirmation = await reportElite(interaction, location);
      await interaction.update(await eliteBoard(guildId));
      await interaction.followUp({ content: confirmation, flags: MessageFlags.Ephemeral });
      return undefined;
    }

    if (action === 'force') {
      const [messageId, ...locParts] = rest;
      const location = locParts.join(':');
      if (!eliteTimers.locations.includes(location)) {
        return await interaction.update({ content: `"${location}" isn't a tracked location any more.`, components: [] });
      }
      const confirmation = await reportElite(interaction, location);
      // Here the interaction's message is the ephemeral prompt, not the board.
      // Replacing it removes the confirm button so it can't be pressed twice.
      await interaction.update({ content: confirmation, components: [] });
      // The board is a different message, reached by the id the customId
      // carried. Best-effort: the timer is already saved, and a board that
      // failed to redraw must not read as a report that failed.
      const board = await interaction.channel?.messages.fetch(messageId).catch(() => null);
      if (board) await board.edit(await eliteBoard(guildId)).catch((err) => console.error('elite board redraw failed:', err.message));
      return undefined;
    }
  } catch (err) {
    console.error('elite timer button error:', err.message);
    const msg = { content: 'Something went wrong saving that timer.', flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) await interaction.followUp(msg).catch(() => {});
    else await interaction.reply(msg).catch(() => {});
  }
  return undefined;
}

// Records the kill at NOW, for this guild, and returns the line telling the
// tapper what it did. Attribution matches /elitetimer's (the Discord username),
// so a board report and a typed one are indistinguishable in the record.
async function reportElite(interaction, location) {
  const row = await eliteTimers.report(interaction.guildHall.id, location, new Date(), interaction.user.username);
  const spawnUnix = Math.floor(new Date(row.next_spawn_at).getTime() / 1000);
  return `**${location}** killed — next spawn <t:${spawnUnix}:t> (<t:${spawnUnix}:R>).`;
}

// ── /loa ──────────────────────────────────────────────────────────────────
// Matches the display name website logins use (see auth.js) rather than the
// guild nickname, so the same member shows up the same way in both places.
function displayNameFor(user) {
  return user.globalName || user.username || 'Member';
}

// Officer check, against THIS guild's admin roles. A role id only means
// anything inside the server it came from, so reading one guild's list while
// handling another's interaction would be both wrong and exploitable.
function isAdminMember(interaction) {
  const adminRoles = adminRolesOf(interaction.guildHall);
  if (!adminRoles.length) return false;
  const roles = interaction.member?.roles?.cache;
  if (!roles) return false;
  return adminRoles.some((r) => roles.has(r));
}

// Who an LOA submission is for. Defaults to the invoker; if they passed the
// `member` option, this submits on that member's behalf instead — but only
// if the invoker actually holds an admin role, checked here rather than
// trusted from the option existing.
function resolveTarget(interaction) {
  const targetUser = interaction.options.getUser('member');
  if (!targetUser) {
    return { discordId: interaction.user.id, displayName: displayNameFor(interaction.user), onBehalf: false };
  }
  if (!isAdminMember(interaction)) {
    return { error: "Only officers can submit an LOA on someone else's behalf." };
  }
  return { discordId: targetUser.id, displayName: displayNameFor(targetUser), onBehalf: true };
}

// Renders a YYYY-MM-DD calendar date as a Discord timestamp tag (noon UTC —
// these are date-only values, so the exact hour doesn't matter, just the day).
function discordDate(dateStr) {
  const unix = Math.floor(new Date(`${dateStr}T12:00:00Z`).getTime() / 1000);
  return `<t:${unix}:D>`;
}

// The announcement text for one LOA, built in ONE place.
//
// This used to be assembled inline in each /loa handler, and the website didn't
// announce at all — so the two paths had already drifted and a third would have
// drifted again. Everything it needs comes from what submit* returns, which is
// the CLEANED record: "9pm" is accepted on the way in but isn't displayable, so
// text built from the raw input shows something the stored row doesn't contain.
//
// Times are stored on the guild's clock and posted that way, labelled with the
// guild's zone ("9:00 PM ET"), whatever clock the member typed them on — a
// bare "9:00 PM" in a channel read across timezones is a guess.
function loaAnnouncement({ type, displayName, eventName, eventDate, startDate, endDate, dayOfWeek, startTime, endTime }, guildHall) {
  const who = `📋 **${displayName || 'Member'}**`;
  const scope = eventName ? ` for **${eventName}**` : '';
  const window = guildTimeRange(guildHall, startTime, endTime, type === 'event' ? eventDate : null);

  if (type === 'range') {
    return `${who} is on LOA — ${discordDate(startDate)} to ${discordDate(endDate)}`;
  }
  if (type === 'recurring') {
    return `${who} is always on LOA every **${DAY_NAMES[dayOfWeek]}**${window}${scope}`;
  }
  return `${who} is on LOA${scope} — ${discordDate(eventDate)}${window}`;
}

// Build and post one LOA announcement, returning the message id so the caller
// can record it (cancelling an LOA deletes its announcement). Exported so the
// website's POST /api/loa announces identically to the slash command.
async function announceLoaEntry(guildHall, entry) {
  return announceLoa(guildHall, loaAnnouncement(entry, guildHall));
}

// Posts an LOA submission to the configured channel. Best-effort — a failure
// here (missing channel, missing permissions) shouldn't undo the LOA itself,
// which is already recorded by the time this runs. Returns the sent message's
// id (so the caller can remember it for later cleanup) or null if nothing sent.
async function announceLoa(guildHall, text) {
  const channelId = loaChannelOf(guildHall);
  if (!channelId) return null;
  const guild = getGuild(guildHall && guildHall.discord_guild_id);
  const channel = guild?.channels.cache.get(channelId);
  if (!channel?.isTextBased()) {
    console.error(`LOA announce error: channel ${channelId} not found or not text-based (check this guild's loa_channel_id and bot permissions).`);
    return null;
  }
  try {
    const message = await channel.send(text);
    return message.id;
  } catch (err) {
    console.error('LOA announce error:', err.message);
    return null;
  }
}

// Deletes a previously-announced LOA message when its entry is cancelled.
// Best-effort: an already-deleted message (e.g. an officer removed it by hand)
// or a missing channel/permission just gets logged, not surfaced to the caller
// — the LOA record is already gone by the time this runs either way.
async function deleteLoaMessage(guildHall, messageId) {
  const channelId = loaChannelOf(guildHall);
  if (!messageId || !channelId) return;
  const guild = getGuild(guildHall && guildHall.discord_guild_id);
  const channel = guild?.channels.cache.get(channelId);
  if (!channel?.isTextBased()) return;
  try {
    await channel.messages.delete(messageId);
  } catch (err) {
    console.error('LOA message delete error:', err.message);
  }
}

async function handleLoa(interaction) {
  const sub = interaction.options.getSubcommand();
  if (sub === 'event') return handleLoaEvent(interaction);
  if (sub === 'range') return handleLoaRange(interaction);
  if (sub === 'recurring') return handleLoaRecurring(interaction);
  if (sub === 'cancel') return handleLoaCancel(interaction);
}

async function handleLoaEvent(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa) return interaction.editReply('LOA tracking is not configured right now.');

  const target = resolveTarget(interaction);
  if (target.error) return interaction.editReply(target.error);

  const date = interaction.options.getString('date');
  const eventScheduleId = interaction.options.getString('event');
  const startTimeRaw = interaction.options.getString('start_time');
  const endTimeRaw = interaction.options.getString('end_time');
  const reason = interaction.options.getString('reason') || '';
  if (!eventScheduleId && !startTimeRaw) return interaction.editReply('Pick an event, a start time, or both.');

  const localStart = startTimeRaw ? loa.parseTimeOfDay(startTimeRaw) : null;
  if (startTimeRaw && !localStart) {
    return interaction.editReply(`Couldn't read "${startTimeRaw}" as a time — try something like 9:00 PM or 21:00.`);
  }
  const localEnd = endTimeRaw ? loa.parseTimeOfDay(endTimeRaw) : null;
  if (endTimeRaw && !localEnd) {
    return interaction.editReply(`Couldn't read "${endTimeRaw}" as a time — try something like 9:00 PM or 21:00.`);
  }
  const zone = await invokerTimezone(interaction);
  if (zone.error) return interaction.editReply(zone.error);
  // Typed on the member's clock; stored on the guild's.
  const g = interaction.guildHall;
  const startTime = localStart && createLoa.localToGuildTime(localStart, zone.tz, date, g);
  const endTime = localEnd && createLoa.localToGuildTime(localEnd, zone.tz, date, g);

  try {
    const { id, eventName, displayName, startTime: outStart, endTime: outEnd } = await loa.submitEvent(g, {
      discordId: target.discordId,
      displayName: target.displayName,
      eventDate: date,
      eventScheduleId,
      startTime,
      endTime,
      reason,
    });
    const scope = eventName ? ` for **${eventName}**` : '';
    const timeRange = guildTimeRange(g, outStart, outEnd, date) + localTimeNote(g, outStart, outEnd, zone.tz, date);
    // `displayName` here is the site alias resolved at submit time, not the
    // Discord username — so the confirmation matches what everyone else sees.
    await interaction.editReply((target.onBehalf
      ? `Recorded ✅ — LOA submitted for **${displayName}** on ${date}${timeRange}${scope}.`
      : `Recorded ✅ — LOA submitted for ${date}${timeRange}${scope}.`) + unknownZoneHint(g, outStart, zone.tz));
    const messageId = await announceLoaEntry(interaction.guildHall, {
      type: 'event', displayName, eventName, eventDate: date, startTime: outStart, endTime: outEnd,
    });
    if (messageId) await loa.setMessageId(interaction.guildHall, id, messageId);
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong submitting that LOA.');
  }
}

async function handleLoaRange(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa) return interaction.editReply('LOA tracking is not configured right now.');

  const target = resolveTarget(interaction);
  if (target.error) return interaction.editReply(target.error);

  const startDate = interaction.options.getString('start_date');
  const endDate = interaction.options.getString('end_date');
  const reason = interaction.options.getString('reason') || '';

  try {
    const { id, displayName } = await loa.submitRange(interaction.guildHall, {
      discordId: target.discordId,
      displayName: target.displayName,
      startDate, endDate, reason,
    });
    await interaction.editReply(target.onBehalf
      ? `Recorded ✅ — LOA submitted for **${displayName}**, ${startDate} to ${endDate}.`
      : `Recorded ✅ — LOA submitted for ${startDate} to ${endDate}.`);
    const messageId = await announceLoaEntry(interaction.guildHall, {
      type: 'range', displayName, startDate, endDate,
    });
    if (messageId) await loa.setMessageId(interaction.guildHall, id, messageId);
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong submitting that LOA.');
  }
}

async function handleLoaRecurring(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa) return interaction.editReply('LOA tracking is not configured right now.');

  const target = resolveTarget(interaction);
  if (target.error) return interaction.editReply(target.error);

  const dow = parseInt(interaction.options.getString('day'), 10);
  const eventScheduleId = interaction.options.getString('event') || null;
  const startTimeRaw = interaction.options.getString('start_time') || null;
  const endTimeRaw = interaction.options.getString('end_time') || null;
  const reason = interaction.options.getString('reason') || '';

  const localStart = startTimeRaw ? loa.parseTimeOfDay(startTimeRaw) : null;
  if (startTimeRaw && !localStart) {
    return interaction.editReply(`Couldn't read "${startTimeRaw}" as a time — try something like 9:00 PM or 21:00.`);
  }
  const localEnd = endTimeRaw ? loa.parseTimeOfDay(endTimeRaw) : null;
  if (endTimeRaw && !localEnd) {
    return interaction.editReply(`Couldn't read "${endTimeRaw}" as a time — try something like 9:00 PM or 21:00.`);
  }
  const zone = await invokerTimezone(interaction);
  if (zone.error) return interaction.editReply(zone.error);
  // A weekly rule has no date of its own, so the next night it covers decides
  // daylight saving. Not a valid day yet? submitRecurring rejects it below.
  const g = interaction.guildHall;
  const night = Number.isInteger(dow) && dow >= 0 && dow <= 6 ? createLoa.nextNightOn(dow, g) : null;
  const startTime = localStart && createLoa.localToGuildTime(localStart, zone.tz, night, g);
  const endTime = localEnd && createLoa.localToGuildTime(localEnd, zone.tz, night, g);

  try {
    const { id, eventName, displayName, startTime: outStart, endTime: outEnd } = await loa.submitRecurring(g, {
      discordId: target.discordId,
      displayName: target.displayName,
      dayOfWeek: dow,
      eventScheduleId,
      startTime,
      endTime,
      reason,
    });
    const scope = eventName ? ` for **${eventName}**` : '';
    const timeRange = guildTimeRange(g, outStart, outEnd, null) + localTimeNote(g, outStart, outEnd, zone.tz, night);
    await interaction.editReply((target.onBehalf
      ? `Recorded ✅ — **${displayName}** is now always out on **${DAY_NAMES[dow]}**${timeRange}${scope}.`
      : `Recorded ✅ — you're now always out on **${DAY_NAMES[dow]}**${timeRange}${scope}.`) + unknownZoneHint(g, outStart, zone.tz));
    const messageId = await announceLoaEntry(interaction.guildHall, {
      type: 'recurring', displayName, eventName, dayOfWeek: dow, startTime: outStart, endTime: outEnd,
    });
    if (messageId) await loa.setMessageId(interaction.guildHall, id, messageId);
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong submitting that LOA.');
  }
}

async function handleLoaCancel(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa) return interaction.editReply('LOA tracking is not configured right now.');

  const id = interaction.options.getString('entry');
  if (!id) return interaction.editReply('No LOA selected — pick one from the list.');

  try {
    // Officers can cancel anyone's LOA from Discord (matches the website,
    // where the LOA Board's cancel button shows for admins on any entry);
    // everyone else can only cancel their own, enforced in loa.cancel().
    const { messageId } = await loa.cancel(interaction.guildHall, id, interaction.user.id, isAdminMember(interaction));
    await interaction.editReply('Cancelled ✅');
    await deleteLoaMessage(interaction.guildHall, messageId);
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong cancelling that LOA.');
  }
}

async function handleAutocomplete(interaction) {
  if (interaction.commandName === 'attendance') return autocompleteAttendanceEvent(interaction);
  if (interaction.commandName === 'attendance-late') return autocompleteLateEvent(interaction);
  if (interaction.commandName !== 'loa') return interaction.respond([]).catch(() => {});
  if (interaction.options.getFocused(true).name === 'timezone') {
    return interaction.respond(timezoneChoices(interaction.options.getFocused())).catch(() => {});
  }
  const sub = interaction.options.getSubcommand();
  if (sub === 'event') return autocompleteLoaEvent(interaction);
  if (sub === 'recurring') return autocompleteLoaRecurring(interaction);
  if (sub === 'cancel') return autocompleteLoaCancel(interaction);
  return interaction.respond([]).catch(() => {});
}

async function autocompleteAttendanceEvent(interaction) {
  if (!attendance) return interaction.respond([]).catch(() => {});
  const focused = interaction.options.getFocused().toLowerCase();
  const events = await attendance.listSchedule(interaction.guildHall);
  const choices = events
    .filter((e) => e.name.toLowerCase().includes(focused))
    .slice(0, 25)
    // Labelled by the night it belongs to, matching how the guild talks about
    // it — an after-midnight event is stored on the next calendar day, so
    // DAY_NAMES[e.day_of_week] alone would name the wrong night.
    .map((e) => {
      const night = DAY_NAMES[createLoa.guildDayOfWeek(e.day_of_week, e.event_time, interaction.guildHall)];
      const late = createLoa.isAfterMidnight(e.event_time, interaction.guildHall) ? ' night' : '';
      return {
        name: e.event_time ? `${e.name} (${night}${late}, ${fmt12h(e.event_time)})` : `${e.name} (${night})`,
        value: e.id,
      };
    });
  await interaction.respond(choices).catch(() => {});
}

// The eligible-events list is the 24-hour window made visible: only nights
// still inside it, that this member isn't already credited for, and hasn't
// already asked about. A member with nothing eligible gets a placeholder rather
// than an empty box — an empty autocomplete looks like the command is broken,
// where a sentence explains why there is nothing to pick.
//
// Scoped to interaction.guildHall like every other handler, so the list can
// only ever contain this server's nights.
async function autocompleteLateEvent(interaction) {
  if (!lateAttendance) return interaction.respond([]).catch(() => {});
  let events = [];
  try {
    events = await lateAttendance.eligibleEvents(interaction.guildHall, interaction.user.id);
  } catch (err) {
    console.error('attendance-late autocomplete error:', err.message);
    return interaction.respond([]).catch(() => {});
  }
  if (!events.length) {
    return interaction.respond([{ name: '— nothing to request: attendance closes 24h after it is taken —', value: '' }]).catch(() => {});
  }
  const focused = interaction.options.getFocused().toLowerCase();
  const choices = events
    .map((e) => ({
      name: `${e.title}${e.event_date ? ` — ${e.event_date}` : ''} (${hoursLeft(e.window_closes_at)} left)`.slice(0, 100),
      value: e.id,
    }))
    .filter((c) => c.name.toLowerCase().includes(focused))
    .slice(0, 25);
  await interaction.respond(choices).catch(() => {});
}

// "3h" / "45m" — how long is left to ask. Rounded down on purpose: a window
// shown as an hour that closes in fifty minutes is worse than the reverse.
function hoursLeft(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 'closing';
  const mins = Math.floor(ms / 60_000);
  return mins >= 60 ? `${Math.floor(mins / 60)}h` : `${mins}m`;
}

async function autocompleteLoaEvent(interaction) {
  if (!loa) return interaction.respond([]).catch(() => {});
  const date = interaction.options.getString('date');
  if (!loa.isValidDate(date)) return interaction.respond([]).catch(() => {});

  const focused = interaction.options.getFocused().toLowerCase();
  const events = await loa.eventsForDate(interaction.guildHall, date);
  if (events.length === 0) {
    return interaction.respond([{ name: '— no events scheduled that day —', value: '' }]).catch(() => {});
  }
  const choices = events
    .filter((e) => e.name.toLowerCase().includes(focused))
    .slice(0, 25)
    .map((e) => ({ name: e.event_time ? `${e.name} (${e.event_time})` : e.name, value: e.id }));
  await interaction.respond(choices).catch(() => {});
}

// `event` is optional here (blank = whole day), so unlike autocompleteLoaEvent
// there's no placeholder needed for the zero-results case — the field just
// shows no suggestions and the member leaves it blank.
async function autocompleteLoaRecurring(interaction) {
  if (!loa) return interaction.respond([]).catch(() => {});
  const day = interaction.options.getString('day');
  const dow = day === null ? NaN : parseInt(day, 10);
  if (!Number.isInteger(dow) || dow < 0 || dow > 6) return interaction.respond([]).catch(() => {});

  const focused = interaction.options.getFocused().toLowerCase();
  const events = await loa.eventsForDay(interaction.guildHall, dow);
  const choices = events
    .filter((e) => e.name.toLowerCase().includes(focused))
    .slice(0, 25)
    .map((e) => ({ name: e.event_time ? `${e.name} (${e.event_time})` : e.name, value: e.id }));
  await interaction.respond(choices).catch(() => {});
}

async function autocompleteLoaCancel(interaction) {
  if (!loa) return interaction.respond([]).catch(() => {});
  const admin = isAdminMember(interaction);
  const entries = admin ? await loa.all(interaction.guildHall, true) : await loa.mine(interaction.guildHall, interaction.user.id);
  const today = createLoa.todayInGuildTz(interaction.guildHall);
  const upcoming = entries.filter((e) => {
    if (e.type === 'event') return e.event_date >= today;
    if (e.type === 'range') return e.end_date >= today;
    return true; // recurring — always current until explicitly cancelled
  });
  if (upcoming.length === 0) {
    return interaction.respond([{ name: '— no upcoming LOAs —', value: '' }]).catch(() => {});
  }
  const label = (e) => {
    const who = admin ? `${e.display_name} — ` : '';
    if (e.type === 'event') return `${who}Event — ${e.event_date}`;
    if (e.type === 'range') return `${who}Range — ${e.start_date} to ${e.end_date}`;
    return `${who}Recurring — ${DAY_NAMES[e.day_of_week]}`;
  };
  const focused = interaction.options.getFocused().toLowerCase();
  const choices = upcoming
    .map((e) => ({ name: label(e), value: e.id }))
    .filter((c) => c.name.toLowerCase().includes(focused))
    .slice(0, 25);
  await interaction.respond(choices).catch(() => {});
}

// ── /attendance ───────────────────────────────────────────────────────────
async function handleAttendance(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!attendance) return interaction.editReply('Attendance tracking is not configured right now.');
  if (!isAdminMember(interaction)) return interaction.editReply('Officers only.');

  const eventScheduleId = interaction.options.getString('event');
  const ev = await attendance.getScheduleEvent(interaction.guildHall, eventScheduleId);
  if (!ev) return interaction.editReply('Unknown event — pick one from the list.');

  // Three ways to say which channel, in order of how specific they are: named
  // on the command, the one the officer is standing in, and the guild's
  // configured default. The default is last so it can never override an
  // explicit choice, and it exists because for most guilds it is the same
  // channel every single week.
  const channelOpt = interaction.options.getChannel('channel');
  const configured = attendanceVoiceOf(interaction.guildHall);
  const channel = channelOpt
    || interaction.member?.voice?.channel
    || (configured ? interaction.guild?.channels?.cache?.get(configured) : null);
  if (!channel) {
    return interaction.editReply(configured
      ? "You're not in a voice channel, and this server's configured attendance channel is one the bot can't see. Name a channel with the `channel` option, or fix it in Guild Settings."
      : "You're not in a voice channel — name one with the `channel` option, or set a default attendance voice channel in Guild Settings.");
  }

  const dateInput = interaction.options.getString('date');
  const eventDate = dateInput || createLoa.todayInGuildTz(interaction.guildHall);
  if (!loa.isValidDate(eventDate)) return interaction.editReply('Date must be in YYYY-MM-DD format.');

  const members = getVoiceMembers(interaction.guildHall, channel.id);
  if (members.length === 0) return interaction.editReply('No one is in that voice channel right now.');

  const ids = await identities.load(interaction.guildHall.id);
  members.forEach((m) => { m.name = ids.displayNameFor(m.id, m.name); });

  try {
    await attendance.createEvent(interaction.guildHall, { title: ev.name, eventDate, eventScheduleId, attendees: members });
  } catch (err) {
    return interaction.editReply(err.message || 'Something went wrong saving that attendance.');
  }

  let names = members.map((m) => m.name).join(', ');
  const header = `✅ Logged attendance for **${ev.name}** — ${eventDate} — ${members.length} member(s): `;
  if (header.length + names.length > 1900) {
    names = `${names.slice(0, 1900 - header.length)}…`;
  }
  await interaction.editReply(`${header}${names}`);

  notifyAttendance(members, ev.name, eventDate).catch(() => {});
}

// ── /attendance-late ──────────────────────────────────────────────────────
// Deliberately NOT gated on isAdminMember: this is the one attendance command
// every member is meant to run. It writes no attendance record — the officer
// deciding it does that, on the website.
async function handleAttendanceLate(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!lateAttendance) return interaction.editReply('Attendance tracking is not configured right now.');

  const eventId = interaction.options.getString('event');
  if (!eventId) return interaction.editReply('Pick a night from the list — if it was empty, the 24-hour window has closed and you\'ll need to ask an officer directly.');

  try {
    const filed = await lateAttendance.request(interaction.guildHall, {
      eventId,
      // The requester is whoever ran the command. There is no on-behalf-of
      // option, on purpose — see the header of lateAttendance.js.
      discordId: interaction.user.id,
      displayName: interaction.member?.nickname || interaction.user.globalName || interaction.user.username,
      reason: interaction.options.getString('reason'),
    });
    await interaction.editReply(`📝 Asked to be added to **${filed.event_title}**. An officer will approve or deny it — you'll get a DM either way.`);
  } catch (err) {
    // Domain errors carry a status and a message written for the member; only
    // those are shown, so an internal failure never leaks its wording.
    await interaction.editReply(err.status ? err.message : 'Something went wrong filing that request.');
  }
}

// ── /announce ─────────────────────────────────────────────────────────────
async function handleAnnounce(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!isAdminMember(interaction)) return interaction.editReply('Officers only.');
  const announceChannelId = announceChannelOf(interaction.guildHall);
  if (!announceChannelId) return interaction.editReply('Announcements are not configured for this server yet.');

  const timeInput = interaction.options.getString('time');
  const message = interaction.options.getString('message') || 'Get into CTA Comms — {time}';

  const when = parseAnnounceTime(timeInput, interaction.guildHall.timezone);
  if (!when) return interaction.editReply(`Couldn't understand "${timeInput}" as a time. Try something like \`9:30pm\` or \`2130\`.`);

  const guild = getGuild(interaction.guildHall.discord_guild_id);
  const channel = guild?.channels.cache.get(announceChannelId);
  if (!channel?.isTextBased()) {
    return interaction.editReply('Announcement channel not found — check this server\'s announce channel and the bot\'s permissions.');
  }

  const unix = Math.floor(when.getTime() / 1000);
  const timeTag = `<t:${unix}:t>`;
  // {time} lets the officer place the timestamp anywhere in the sentence
  // ("roll call {time} in CTA comms"); with no placeholder it's appended at the end.
  const body = /\{time\}/i.test(message) ? message.replace(/\{time\}/i, timeTag) : `${message} — ${timeTag}`;
  const role = interaction.options.getRole('role');
  const ping = role ? `${role.toString()} ` : '';
  try {
    await channel.send(`${ping}${body}`);
    await interaction.editReply(`Posted ✅ — resolved to <t:${unix}:F>. If that's not what you meant, re-run with an explicit am/pm (e.g. \`9:30pm\`).`);
  } catch (err) {
    console.error('Announce post error:', err.message);
    await interaction.editReply('Something went wrong posting that announcement.');
  }
}

// ── EVENT SIGNUPS ─────────────────────────────────────────────────────────
// One announcement per occurrence, with three buttons, edited in place as
// people come and go.
//
// TWO PROPERTIES THIS SECTION EXISTS TO GUARANTEE:
//
// 1. The buttons survive a process restart. Everything needed to act on a
//    click is in the customId — literally just the occurrence's uuid — so
//    there is no in-memory collector, no message cache, and no "this
//    interaction failed" on a post from last week. discord.js's per-message
//    collectors would have been fewer lines and would have quietly stopped
//    working at the next deploy, which is the failure nobody notices until an
//    officer asks why half the guild couldn't sign up.
//
// 2. A burst of clicks produces one or two edits, not thirty. See
//    refreshSignupMessage.
const ROLE_ORDER = ['Tank', 'DPS', 'Healer'];
const SIGNUP_ROLE_EMOJI = { Tank: '🛡️', DPS: '⚔️', Healer: '💚' };

// Discord caps an embed field value at 1024 characters. A guild large enough to
// blow past that on one role column is exactly the guild where losing the tail
// silently would be worst, so the overflow is counted rather than dropped.
function nameColumn(list) {
  if (!list.length) return '—';
  const lines = list.map((e) => e.display_name || 'Member');
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const next = out ? `${out}\n${lines[i]}` : lines[i];
    if (next.length > 980) return `${out}\n…+${lines.length - i} more`;
    out = next;
  }
  return out;
}

function signupEmbed(guildHall, view) {
  const unix = Math.floor(new Date(view.starts_at).getTime() / 1000);
  const cap = view.capacity ? `${view.counts.going}/${view.capacity}` : `${view.counts.going}`;
  const byRole = Object.fromEntries(ROLE_ORDER.map((r) => [r, view.going.filter((e) => e.role === r)]));
  const noRole = view.going.filter((e) => !e.role);

  const fields = ROLE_ORDER.map((role) => ({
    name: `${SIGNUP_ROLE_EMOJI[role]} ${role} (${byRole[role].length})`,
    value: nameColumn(byRole[role]),
    inline: true,
  }));

  // Kept as its own group rather than folded into DPS. These are the people a
  // party seed would silently drop, and the count is the prompt to go and set
  // their role — hiding it inside another column hides the problem.
  if (noRole.length) {
    fields.push({ name: `• No role on file (${noRole.length})`, value: nameColumn(noRole), inline: false });
  }
  if (view.waitlist.length) {
    fields.push({
      name: `⏳ Waitlist (${view.waitlist.length})`,
      value: nameColumn(view.waitlist.map((e, i) => ({ display_name: `${i + 1}. ${e.display_name || 'Member'}` }))),
      inline: false,
    });
  }

  return {
    title: String(view.title || 'Event').slice(0, 256),
    // No "declined" count anywhere, on any surface — there is no such record,
    // and showing "0 declined" would imply there could be.
    description: `<t:${unix}:F> · <t:${unix}:R>\n**${cap}** signed up`
      + (view.status === 'closed' ? '\n\n*Signups are closed.*' : ''),
    color: view.status === 'closed' ? 0x5a5a5e : 0xc9973a,
    fields,
    footer: { text: (guildHall && guildHall.house) || 'Guild Hall' },
  };
}

// Buttons are STRIPPED once an occurrence closes, not disabled: a greyed-out
// "I'm in" still reads as a thing you might be able to press, and people do
// keep pressing it.
//
// "Withdraw" is deliberately not "Can't make it". Withdrawing returns you to
// undecided; it does not file an absence, and a label that says otherwise
// would have members believing officers had been told something they haven't.
function signupComponents(view) {
  if (view.status !== 'open') return [];
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`signup:join:${view.id}`).setLabel("I'm in").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`signup:leave:${view.id}`).setLabel('Withdraw').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`signup:who:${view.id}`).setLabel("Who's coming?").setStyle(ButtonStyle.Secondary),
    // Unlike Withdraw, this one DOES declare an absence: it opens a pop-up for
    // the reason and files a real LOA for this event (handleSignupLoaForm).
    new ButtonBuilder().setCustomId(`signup:loa:${view.id}`).setLabel('LOA').setStyle(ButtonStyle.Danger),
  )];
}

// ── Pinging a role ──────────────────────────────────────────────────────────
// The mention goes in the message CONTENT, never in the embed. Discord does not
// notify anyone for a mention that appears only inside an embed — it renders as
// a role pill and reaches nobody, which is the worst kind of failure here
// because it looks exactly like success.
//
// allowedMentions is then passed explicitly on every send and every edit. Left
// off, discord.js parses whatever the content happens to contain, which turns a
// guild that types "@everyone" into a signup title into a mass ping.
//
// Note for anyone debugging a ping that renders but doesn't notify: a role that
// is not marked "Allow anyone to @mention this role" in Discord can still be
// pinged by a bot, but only one holding the "Mention @everyone, @here, and All
// Roles" permission. That is a Discord permission on the bot, not something
// this code can grant itself.
function signupMention(guildHall, view) {
  const roleId = view && view.mention_role_id;
  if (!roleId) return null;
  // @everyone is a genuine role whose id equals the Discord guild id — not a
  // sentinel in our data, but a special case in the API: it is reached through
  // `parse`, never through the roles allow-list, and listing its id under
  // `roles` silently notifies nobody.
  if (String(roleId) === String((guildHall && guildHall.discord_guild_id) || '')) {
    return { content: '@everyone', allowedMentions: { parse: ['everyone'] } };
  }
  return { content: `<@&${roleId}>`, allowedMentions: { roles: [String(roleId)] } };
}

function signupChannel(guildHall) {
  const channelId = signupChannelOf(guildHall);
  if (!channelId) return null;
  const guild = getGuild(guildHall && guildHall.discord_guild_id);
  const channel = guild?.channels.cache.get(channelId);
  if (!channel?.isTextBased()) {
    console.error(`Signup post error: channel ${channelId} not found or not text-based (check this guild's signup/announce channel and the bot's permissions).`);
    return null;
  }
  return channel;
}

// Post the announcement, returning where it landed so the caller can store it.
// The channel is resolved at post time and then remembered ON THE ROW, so an
// officer changing the configured channel later moves new signups without
// orphaning the buttons on posts already out there.
async function postSignupMessage(guildHall, view) {
  const channel = signupChannel(guildHall);
  if (!channel) return null;
  try {
    const mention = signupMention(guildHall, view);
    const message = await channel.send({
      content: mention ? mention.content : undefined,
      embeds: [signupEmbed(guildHall, view)],
      components: signupComponents(view),
      // The ONLY place in this feature that is allowed to notify anyone. Every
      // other send and edit below passes an empty allow-list.
      allowedMentions: mention ? mention.allowedMentions : { parse: [] },
    });
    return { channelId: channel.id, messageId: message.id };
  } catch (err) {
    console.error('Signup post error:', err.message);
    return null;
  }
}

async function deleteSignupMessage(guildHall, channelId, messageId) {
  if (!messageId || !channelId) return;
  const guild = getGuild(guildHall && guildHall.discord_guild_id);
  const channel = guild?.channels.cache.get(channelId);
  if (!channel?.isTextBased()) return;
  try {
    await channel.messages.delete(messageId);
  } catch (err) {
    // Already deleted by hand, or the bot lost access. Best-effort by design —
    // the signup record is already gone by the time this runs.
    console.error('Signup message delete error:', err.message);
  }
}

// ── Coalesced edits ─────────────────────────────────────────────────────────
// Six people clicking "I'm in" during a roll call is six state changes in about
// two seconds. Editing on each one sends six requests that Discord may deliver
// out of order, so the message can settle showing an EARLIER state than the
// truth — the one failure mode that makes the whole feature untrustworthy.
//
// So: the first change schedules an edit 1.5 s out, and every change inside
// that window rides along with it. The state is then re-read from Postgres
// immediately before the edit, not captured when the timer was set, which is
// what makes the coalescing safe rather than merely cheap — the edit always
// paints whatever is true at the moment it fires.
//
// Keyed by guild AND occurrence. The uuid alone would do (they're globally
// unique), but a key without a guild in it is the shape that has gone wrong
// everywhere else in this codebase, so it doesn't get to be the exception.
const SIGNUP_EDIT_DEBOUNCE_MS = 1500;
const signupEditTimers = new Map(); // `${guildId}:${signupId}` -> timeout handle

function refreshSignupMessage(guildHall, signupId) {
  if (!signups || !guildHall || !signupId) return;
  const key = `${guildHall.id}:${signupId}`;
  if (signupEditTimers.has(key)) return; // an edit is already coming; it'll see this change too
  signupEditTimers.set(key, setTimeout(() => {
    signupEditTimers.delete(key);
    editSignupMessage(guildHall, signupId).catch((err) => console.error('Signup edit failed:', err.message));
  }, SIGNUP_EDIT_DEBOUNCE_MS));
}

async function editSignupMessage(guildHall, signupId) {
  // Re-read here, at the last possible moment.
  const view = await signups.detail(guildHall, signupId).catch(() => null);
  if (!view || !view.message_id || !view.channel_id) return;
  const guild = getGuild(guildHall.discord_guild_id);
  const channel = guild?.channels.cache.get(view.channel_id);
  if (!channel?.isTextBased()) return;
  try {
    const message = await channel.messages.fetch(view.message_id);
    const mention = signupMention(guildHall, view);
    await message.edit({
      // Kept so the post still reads as addressed to that role, but with
      // mentions suppressed: this fires on every join, every withdrawal and
      // every close. A guild that got pinged each time someone clicked "I'm in"
      // would mute the channel by the second event.
      content: mention ? mention.content : '',
      embeds: [signupEmbed(guildHall, view)],
      components: signupComponents(view),
      allowedMentions: { parse: [] },
    });
  } catch (err) {
    // A message deleted by hand is the common case. Logged, not repaired: the
    // officer page has an explicit "Repost" for that, and silently posting a
    // replacement would leave two live signup posts for one occurrence.
    console.error('Signup message edit error:', err.message);
  }
}

// ── Button handling ───────────────────────────────────────────────────────
async function handleButton(interaction) {
  const [ns, action, signupId] = String(interaction.customId || '').split(':');
  if (ns !== 'signup') return;

  // A modal has to be the interaction's FIRST response, so this one can't be
  // deferred like the rest. The LOA button used to reply with a link to the
  // website — which, for a member on a phone mid-raid-call, meant a browser,
  // a sign-in and a form to say what the post had already told it.
  if (action === 'loa') {
    if (!loa || !signups || !signupId) {
      return interaction.reply({ content: 'LOA tracking is not available right now.', flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    // For the pop-up's heading only; the form re-reads the signup on submit.
    const title = interaction.message?.embeds?.[0]?.title || '';
    return interaction.showModal(signupLoaModal(signupId, title)).catch((err) => {
      console.error('LOA modal error:', err.message);
    });
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!signups) return interaction.editReply('Signups are not configured right now.');
  if (!signupId) return interaction.editReply('That button is missing its event — the post may be from an older version.');

  try {
    if (action === 'who') return await replySignupRoster(interaction, signupId);
    if (action === 'join') return await handleSignupJoin(interaction, signupId);
    if (action === 'leave') return await handleSignupLeave(interaction, signupId);
    return await interaction.editReply('Unknown action.');
  } catch (err) {
    console.error('Signup button error:', err.message);
    await interaction.editReply(err.status ? err.message : 'Something went wrong with that.').catch(() => {});
  }
}

// The LOA button's pop-up: just the reason, since the post already says which
// event and night it's for. Discord caps a modal title at 45 characters.
function signupLoaModal(signupId, title) {
  const heading = `LOA: ${title || 'this event'}`;
  return new ModalBuilder()
    .setCustomId(`signup:loaform:${signupId}`)
    .setTitle(heading.length > 45 ? `${heading.slice(0, 44)}…` : heading)
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Reason (officers only see this)')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(500)
        .setPlaceholder('e.g. Working late'),
    ));
}

// Files the LOA for THIS event — against the weekly event when the signup is
// one of its nights, against the signup itself when it's a one-off (both
// decided in loa.submitEvent from the signup id) — then takes the member off
// the list. Withdrawing comes second, after the LOA has saved, so a failure
// can't leave someone neither signed up nor on LOA.
async function handleSignupLoaForm(interaction) {
  const signupId = String(interaction.customId).slice('signup:loaform:'.length);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa || !signups) return interaction.editReply('LOA tracking is not available right now.');
  const guildHall = interaction.guildHall;

  try {
    const view = await signups.detail(guildHall, signupId);

    // One that already covers this event is reported, not duplicated: a second
    // row would announce a second time and need cancelling twice.
    const already = await loa.unavailableOn(guildHall, {
      date: view.event_date, eventScheduleId: view.event_schedule_id || null, signupId: view.id,
    }).catch(() => []);
    if (already.some((e) => String(e.discord_id) === String(interaction.user.id))) {
      return interaction.editReply("You already have an LOA on file that covers this one. See or cancel it with `/loa cancel`.");
    }

    const saved = await loa.submitEvent(guildHall, {
      discordId: interaction.user.id,
      displayName: displayNameFor(interaction.user),
      signupId: view.id,
      reason: interaction.fields.getTextInputValue('reason'),
    });

    const left = await signups.withdraw(guildHall, signupId, { discordId: interaction.user.id }).catch((err) => {
      console.error(`Signup withdraw after LOA failed for ${interaction.user.id}:`, err.message);
      return null;
    });
    if (left?.removed) refreshSignupMessage(guildHall, signupId);

    const unix = Math.floor(new Date(view.starts_at).getTime() / 1000);
    await interaction.editReply(`Recorded ✅ — LOA filed for **${view.title}** (<t:${unix}:F>).`
      + (left?.removed ? '\nYour name is off the signup list too.' : ''));

    // Announced like a /loa filing, and remembered so cancelling deletes it.
    const messageId = await announceLoaEntry(guildHall, {
      type: 'event', displayName: saved.displayName, eventName: saved.eventName, eventDate: saved.eventDate,
      startTime: saved.startTime, endTime: saved.endTime,
    });
    if (messageId) await loa.setMessageId(guildHall, saved.id, messageId);
  } catch (err) {
    if (!err.status) console.error('Signup LOA form error:', err.message);
    await interaction.editReply(err.status ? err.message : 'Something went wrong filing that LOA.').catch(() => {});
  }
}

async function handleSignupJoin(interaction, signupId) {
  const { status, position, already } = await signups.join(interaction.guildHall, signupId, {
    discordId: interaction.user.id,
    displayName: displayNameFor(interaction.user),
  });
  const line = status === 'waitlist'
    ? `You're on the waitlist — **#${position}**. If a slot frees up you'll be moved in automatically.`
    : "You're in ✅";
  await interaction.editReply(already ? `${line} (you were already signed up)` : line);
  refreshSignupMessage(interaction.guildHall, signupId);
}

async function handleSignupLeave(interaction, signupId) {
  const { removed } = await signups.withdraw(interaction.guildHall, signupId, { discordId: interaction.user.id });
  // The wording matters as much as the data model does. Withdrawing puts a
  // member back to undecided; if they actually can't come, that's an LOA, and
  // this is the one moment they're guaranteed to be reading a message about it.
  await interaction.editReply(removed
    ? "Withdrawn — you're back to undecided. If you know you can't make it, press **LOA** on the post so officers can plan around it."
    : "You weren't signed up for this one.");
  if (removed) refreshSignupMessage(interaction.guildHall, signupId);
}

async function replySignupRoster(interaction, signupId) {
  const view = await signups.detail(interaction.guildHall, signupId);
  const c = view.composition;
  const group = (label, list) => (list.length ? `**${label} (${list.length})**\n${list.map((e) => e.display_name || 'Member').join(', ')}` : null);
  const lines = [
    `**${view.title}** — ${c.total} signed up${view.capacity ? ` of ${view.capacity}` : ''}`,
    `🛡️ ${c.Tank} · ⚔️ ${c.DPS} · 💚 ${c.Healer}${c.unknown ? ` · • ${c.unknown} with no role on file` : ''}`,
    '',
    ...ROLE_ORDER.map((r) => group(r, view.going.filter((e) => e.role === r))),
    group('No role on file', view.going.filter((e) => !e.role)),
    group('Waitlist', view.waitlist),
  ].filter((l) => l !== null);
  const text = lines.join('\n');
  await interaction.editReply(text.length > 1900 ? `${text.slice(0, 1900)}…` : text);
}

// ── Reminders ─────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Discord opens a fresh DM channel per recipient, and a guild-wide fan-out in a
// tight loop trips a GLOBAL 429 — which doesn't just fail the remaining DMs, it
// throttles every other request this bot makes, including the slash commands
// people are using at the same moment. 250 ms between sends keeps a 60-member
// batch under a minute and well inside the limits.
const DM_PACING_MS = 250;

async function sendSignupReminders(guildHall, signup, recipients) {
  if (!ready || !client || !recipients?.length) return;
  const unix = Math.floor(new Date(signup.starts_at).getTime() / 1000);
  const text = `⏰ **${signup.title}** starts <t:${unix}:R> (<t:${unix}:t>) and we haven't heard from you.\n`
    + 'Hit **I\'m in** on the signup post if you\'re coming — or **LOA** there if you\'re not.';
  let sent = 0;
  for (const m of recipients) {
    try {
      const user = await client.users.fetch(m.id);
      await user.send(text);
      sent += 1;
    } catch (err) {
      // DMs closed, or they've left the server. Skipped, never retried — a
      // member who has turned off DMs is not an error condition.
      console.error(`Signup reminder DM error for ${m.id}:`, err.message);
    }
    await sleep(DM_PACING_MS);
  }
  console.log(`Signup reminders for "${signup.title}": ${sent}/${recipients.length} delivered.`);
}

// ── The 60-second sweep ───────────────────────────────────────────────────
// Sends due reminders and closes finished occurrences. Both halves are driven
// by single UPDATE … RETURNING statements in Postgres, so this loop holds no
// state of its own and a second process running the same sweep is harmless:
// whichever one wins the conditional update does the work, and the other gets
// an empty list.
const SIGNUP_SWEEP_MS = 60 * 1000;
let signupSweepTimer = null;

// Recurring signups get their own, slower loop. Nothing about it is urgent —
// it opens a raid call a week out — and it costs a query per auto-opening
// recurrence, so running it with the reminder sweep would be sixty times the
// work for no earlier a post.
//
// It runs once immediately as well. A deploy at 8pm on Friday should not mean
// Saturday's signup waits on a timer that has only just started; the pass is
// idempotent, so an extra one is free.
const AUTO_OPEN_SWEEP_MS = 5 * 60 * 1000;

function startSignupSweep() {
  if (signupSweepTimer || !db) return;
  signupSweepTimer = setInterval(() => {
    runSignupSweep().catch((err) => console.error('Signup sweep error:', err.message));
  }, SIGNUP_SWEEP_MS);
  // Never cleared, so the handle isn't kept: signupSweepTimer above is what
  // stops a second call starting both again.
  setInterval(() => {
    runAutoOpenSweep().catch((err) => console.error('Recurring signup sweep error:', err.message));
  }, AUTO_OPEN_SWEEP_MS);
  runAutoOpenSweep().catch((err) => console.error('Recurring signup sweep error:', err.message));
}

// Resolve a row's OWN guild. The sweep is cross-tenant by nature — one process
// serves every guild — so each row's guild_id is the only correct source, and
// falling back to anything would post one guild's reminders into another's.
const guildFor = (guildId) => guildRegistry.resolveById(db, guildId);

async function runSignupSweep() {
  if (!ready || !signups || !db) return;

  // Reminders first. The claim already happened inside the RPC — every row
  // handed back here has been won exclusively by this process, so a crash
  // between here and the DM loses that batch rather than duplicating it.
  // That's the right way round: a missed nudge is a nudge; a duplicate batch
  // is the bot DMing the whole guild twice.
  for (const row of await createEventSignups.claimDueReminders(db)) {
    const guildHall = await guildFor(row.guild_id);
    if (!guildHall) continue; // deregistered or suspended since the row was written
    try {
      const recipients = await signups.reminderRecipients(guildHall, row);
      await sendSignupReminders(guildHall, row, recipients);
    } catch (err) {
      console.error('Signup reminder batch failed:', err.message);
    }
  }

  // Then close anything that has started, and strip its buttons.
  for (const row of await createEventSignups.closeFinished(db)) {
    const guildHall = await guildFor(row.guild_id);
    if (!guildHall) continue;
    editSignupMessage(guildHall, row.id).catch((err) => console.error('Signup close edit failed:', err.message));
  }
}

// Open the signups a recurring event is due for, and announce them.
//
// The whole point of the feature is that nobody is watching, so nothing here
// may throw: one guild whose schedule is misconfigured, or whose signup channel
// the bot was kicked out of, must not stop every other guild's raid call from
// opening. Each guild is therefore its own try, and the post is best-effort on
// top of a signup that is already saved.
//
// Cross-tenant like the sweep above, and with the same rule: a schedule row's
// own guild_id is the only correct scope, resolved through the registry so a
// suspended or deregistered guild simply stops opening signups.
async function runAutoOpenSweep() {
  if (!ready || !signups || !db) return;

  for (const schedule of await createEventSignups.autoOpenSchedules(db)) {
    const guildHall = await guildFor(schedule.guild_id);
    if (!guildHall) continue;
    let opened = [];
    try {
      opened = await signups.autoOpen(guildHall, schedule);
    } catch (err) {
      console.error(`Recurring signup failed for "${schedule.name}":`, err.message);
      continue;
    }
    for (const view of opened) {
      console.log(`Recurring signup opened: "${view.title}" on ${view.event_date} (${guildHall.tag}).`);
      // Posting is separate from opening on purpose. The signup exists on the
      // website either way; a Discord outage costs the announcement, not the
      // night — and the officer's Repost button is the fix, exactly as it is
      // for one opened by hand.
      try {
        const posted = await postSignupMessage(guildHall, view);
        if (posted) await signups.setMessage(guildHall, view.id, posted.channelId, posted.messageId);
      } catch (err) {
        console.error('Recurring signup post failed:', err.message);
      }
    }
  }
}

// DMs each attendee a simple confirmation that their attendance was logged.
// Best-effort per member — a member with DMs from server members disabled (or
// who has left the guild) just gets logged and skipped, not surfaced as a
// failure of the save itself, which has already succeeded by the time this runs.
async function notifyAttendance(attendees, title, eventDate) {
  if (!ready || !client) return;
  const dateText = eventDate ? ` on ${discordDate(eventDate)}` : '';
  const text = `✅ Your attendance for **${title}**${dateText} has been recorded. Thanks for showing up!`;
  for (const a of attendees) {
    try {
      const user = await client.users.fetch(a.id);
      await user.send(text);
    } catch (err) {
      console.error(`Attendance DM error for ${a.id}:`, err.message);
    }
  }
}

// Tell one member what an officer decided about their late request.
//
// A DM rather than a channel post: a denial is a private matter between the
// member and the officers, and posting "X was refused attendance" where the
// guild can read it turns an administrative decision into a public one.
//
// The guild row is passed but only used for the message text — the DM goes to
// a user, not into a channel, so there is nothing here to scope. Best-effort:
// closed DMs are logged and skipped, never surfaced as a failed decision.
async function notifyLateAttendance(guildHall, request) {
  if (!ready || !client || !request) return;
  const title = (request.event && request.event.title) || 'that event';
  const dateText = request.event && request.event.event_date ? ` on ${discordDate(request.event.event_date)}` : '';
  const text = request.status === 'approved'
    ? `✅ An officer approved your late attendance for **${title}**${dateText} — you're on the list.`
    : `❌ An officer declined your late attendance request for **${title}**${dateText}. Ask them directly if you think that's wrong.`;
  try {
    const user = await client.users.fetch(request.discord_id);
    await user.send(text);
  } catch (err) {
    console.error(`Late attendance DM error for ${request.discord_id}:`, err.message);
  }
}

// List voice channels the bot can see.
function listVoiceChannels(guildHall) {
  const guild = getGuild(guildHall && guildHall.discord_guild_id);
  if (!guild) return [];
  return guild.channels.cache
    .filter((ch) => ch.type === 2) // GuildVoice
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((ch) => ({ id: ch.id, name: ch.name, memberCount: ch.members.size }));
}

// Text channels the bot can see, for the settings page's channel pickers —
// typing a raw snowflake into a form is how a guild's LOA posts end up in a
// channel nobody reads. Announcement channels are included because plenty of
// guilds post events into one.
function listTextChannels(guildHall) {
  const guild = getGuild(guildHall && guildHall.discord_guild_id);
  if (!guild) return [];
  return guild.channels.cache
    .filter((ch) => ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement)
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((ch) => ({ id: ch.id, name: ch.name }));
}

// One message into one of THIS guild's text channels, for posts an officer
// aims at a channel they picked (the shard priority list). The channel is
// looked up inside the guild's own cache, the same as listTextChannels, so an
// id from another tenant's server is "not found" rather than posted into.
//
// `message` is { content, allowed_mentions } in Discord's REST shape — what
// backend/shardPriority.js buildPost produces. Mentions are only what it
// names: no @everyone, no roles, at most the listed users.
//
// Throws, unlike postToChannel: the caller reports a failed post to the
// officer who pressed the button.
async function postToGuildChannel(guildHall, channelId, message) {
  const guild = getGuild(guildHall && guildHall.discord_guild_id);
  if (!guild) throw new Error("The bot isn't connected to this guild's Discord server right now.");
  const channel = guild.channels.cache.get(String(channelId || ''));
  if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) {
    throw new Error("That channel isn't a text channel in this guild's server.");
  }
  const users = Array.isArray(message?.allowed_mentions?.users) ? message.allowed_mentions.users.map(String).slice(0, 100) : [];
  await channel.send({ content: String(message?.content || ''), allowedMentions: { parse: [], users } });
  return { name: channel.name };
}

// Snap the current members in a voice channel.
function getVoiceMembers(guildHall, channelId) {
  const guild = getGuild(guildHall && guildHall.discord_guild_id);
  if (!guild) return [];
  // Looked up inside THIS guild's channel cache, so a channel id belonging to
  // another tenant is simply not found rather than being snapshotted.
  const channel = guild.channels.cache.get(channelId);
  if (!channel || channel.type !== 2) return [];
  return channel.members.map((m) => ({
    id: m.user.id,
    name: m.nickname || m.user.globalName || m.user.username,
    avatar: m.user.avatar
      ? `https://cdn.discordapp.com/avatars/${m.user.id}/${m.user.avatar}.png`
      : null,
  }));
}

// One DM, best-effort, for the wargame fill pool. Returns whether it was sent.
//
// Discord only lets a bot DM someone it shares a server with, and a fill may
// share none — so a false here is expected, not an error. The fills pages are
// the reliable channel; this is only the nudge. Mentions are disabled: the text
// carries guild and player names typed by other people.
async function sendDirectMessage(userId, content) {
  if (!ready || !client || !userId || !content) return false;
  try {
    const user = await client.users.fetch(String(userId));
    await user.send({ content: content.slice(0, 1900), allowedMentions: { parse: [] } });
    return true;
  } catch (err) {
    console.error(`Fill DM to ${userId} not delivered:`, err.message);
    return false;
  }
}

// One message to a channel by id, best-effort. Returns whether it was sent.
//
// For Guild Hall's own channels (the staff queue for fill-pool leader claims),
// not any tenant's: the channel id comes from deployment config, never from a
// guilds row. Fetched rather than read from cache so it works for a channel in
// any server the bot is in. Mentions are disabled — the content carries names
// other people typed — so a <@id> still renders as a name but pings nobody.
async function postToChannel(channelId, message) {
  if (!ready || !client || !channelId || !message) return false;
  try {
    const channel = await client.channels.fetch(String(channelId));
    if (!channel?.isTextBased()) {
      console.error(`postToChannel: ${channelId} is not a text channel the bot can see.`);
      return false;
    }
    await channel.send({ ...message, allowedMentions: { parse: [] } });
    return true;
  } catch (err) {
    console.error(`postToChannel ${channelId} failed:`, err.message);
    return false;
  }
}

// A Discord user's display name by id, or null when the bot is offline or no
// such user exists. Any user, not only people in a server the bot is in — so a
// staff member can check they typed the right id before granting it anything.
async function lookupUser(userId) {
  if (!ready || !client || !userId) return null;
  try {
    const user = await client.users.fetch(String(userId));
    return { id: user.id, username: user.globalName || user.username, bot: !!user.bot };
  } catch {
    return null;
  }
}

module.exports = {
  start, listVoiceChannels, listTextChannels, getVoiceMembers, deleteLoaMessage, notifyAttendance, announceLoaEntry,
  notifyLateAttendance,
  postSignupMessage, refreshSignupMessage, deleteSignupMessage, sendSignupReminders,
  sendDirectMessage, postToChannel, postToGuildChannel, lookupUser, setPresenceListener, setSupportTickets,
};

// ── Test seam ───────────────────────────────────────────────────────────────
// The interaction path is the highest-risk code in this project (plan task 12):
// a missed tenant resolution doesn't error, it writes one guild's data into
// another's. It therefore has to be testable, and it can't be reached through
// start() because that opens a real gateway connection and needs a bot token.
//
// This exposes the handler and lets a test inject a fake client, so the whole
// path — tenant resolution, per-guild config, officer checks, channel targeting
// — runs against the real database with no Discord traffic. Nothing in the
// application calls these.
module.exports.__test = {
  wire(supabase, fakeClient) {
    wireModules(supabase);
    client = fakeClient;
    ready = true;
  },
  handleInteraction,
  isAdminMember,
  getGuild,
  // Signup buttons are the same risk in a different shape: a click carries no
  // guild, only an occurrence id, so tenant resolution has to happen before the
  // id is trusted. Exposed so that path can be exercised too.
  handleButton,
  // The signup post's LOA button: the pop-up and the form it submits.
  // setLoaModules lets test/signupLoaButton.js stub loa and signups so the
  // order of things (file first, withdraw second) is checked with no database.
  handleSignupLoaForm,
  signupLoaModal,
  setLoaModules: (m) => { loa = m.loa; signups = m.signups; },
  // /loa on the member's own clock (test/loaTimezones.js).
  resolveTimezoneInput,
  timezoneChoices,
  loaAnnouncement,
  invokerTimezone,
  setMemberTimezones: (m) => { memberTimezones = m; },
  signupEmbed,
  signupComponents,
  signupMention,
  runSignupSweep,
  // /attendance-late is the one member-facing attendance command, so the
  // question it has to answer under test is the opposite of the others': not
  // "are officers kept out" but "is one guild's night reachable from another".
  autocompleteLateEvent,
  handleAttendanceLate,
  // The elite timer board and its buttons. setEliteTimers lets
  // test/eliteButtons.js stub the data module so the branching (confirm or
  // not, which message gets edited) can be checked with no database at all.
  setEliteTimers: (t) => { eliteTimers = t; },
  eliteBoard,
  handleEliteButton,
  // Bot presence: the event handler's work and the on-connect reconcile.
  markBotPresence,
  reconcileBotPresence,
};
