// backend/memberTimezones.js — each member's own timezone (saas_020).
//
// The website saves it from the member's browser; the /loa Discord command
// reads it, because Discord never tells a bot where a user is. Without a row a
// member's times are read on the guild's clock, which is how /loa always
// behaved — so every failure here degrades to that rather than erroring.
//
// ONE ROW PER PERSON, NOT PER GUILD. A timezone is a fact about the person,
// not about any house they're in, so member_timezones is a GLOBAL table (see
// tenantDb.js). A member of two guilds who visits one guild's site gets their
// times read right by /loa in the other's server too. The only reads are of the
// caller's own row: nothing here lists or looks up anyone else's zone.
const { isValidTimeZone } = require('./loa');

const httpError = (status, message) => Object.assign(new Error(message), { status });

module.exports = function createMemberTimezones(supabase) {
  return {
    // The member's saved IANA zone, or null. Never throws: a missing table
    // (saas_020 not run yet) or a failed read just means "unknown".
    async get(discordId) {
      if (!supabase || !discordId) return null;
      const { data, error } = await supabase.from('member_timezones')
        .select('timezone').eq('discord_id', String(discordId)).maybeSingle();
      if (error) { console.error('memberTimezones.get error:', error.message); return null; }
      return isValidTimeZone(data?.timezone) ? data.timezone : null;
    },

    // Saves the member's zone. Throws a 400 on an unusable name; the caller
    // decides whether a failed write matters (for /loa it doesn't — the LOA
    // itself is what they asked for). Upserts on the primary key, discord_id.
    async set(discordId, timezone) {
      if (!discordId) throw httpError(400, 'No member.');
      if (!isValidTimeZone(timezone)) throw httpError(400, 'Unknown timezone.');
      const { error } = await supabase.from('member_timezones').upsert({
        discord_id: String(discordId),
        timezone,
        updated_at: new Date().toISOString(),
      });
      if (error) {
        console.error('memberTimezones.set error:', error.message);
        throw httpError(500, 'Failed to save timezone.');
      }
      return timezone;
    },
  };
};
