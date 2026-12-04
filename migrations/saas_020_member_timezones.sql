-- saas_020_member_timezones.sql — each member's own timezone, so an LOA can be
-- typed on their own clock and stored on the guild's.
--
-- The website knows a member's timezone from their browser and saves it here
-- when they visit. The /loa Discord command has no other way to learn it —
-- Discord doesn't tell bots where a user is — so this row is what lets "out
-- from 8pm" typed in Discord by someone in Chicago land as 9pm ET.
--
-- One row per PERSON, not per guild: no guild_id. A timezone is a fact about
-- the member, not about any house they're in, so a member of two guilds tells
-- us once. backend/tenantDb.js lists member_timezones in GLOBAL_TABLES for that
-- reason, and the app only ever reads or writes the caller's own row.
--
-- `timezone` is an IANA name ("America/Chicago"), validated by the backend
-- before it's written. A member with no row is read on the guild's clock, as
-- before.
--
-- Until this has run, LOAs still work: the website converts in the browser
-- regardless, and /loa falls back to the guild's clock unless its `timezone`
-- option is given. So it can run before or after the deploy.
--
-- Run in the Supabase SQL editor as one script. Safe to re-run.

begin;

create table if not exists public.member_timezones (
  discord_id text primary key,
  timezone   text not null check (length(timezone) between 1 and 64),
  updated_at timestamptz not null default now()
);

-- RLS with no policies, like every other table: only the service role reads
-- it. saas_017's default privileges already keep anon and authenticated off
-- new tables; this is the second lock, and the check below holds both.
alter table public.member_timezones enable row level security;
revoke all on public.member_timezones from anon, authenticated;
grant all on public.member_timezones to service_role;

do $$
begin
  if not exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'member_timezones' and c.relrowsecurity
  ) then
    raise exception 'saas_020 did not take — member_timezones is missing or has RLS off';
  end if;
  if has_table_privilege('anon', 'public.member_timezones', 'SELECT,INSERT,UPDATE,DELETE')
     or has_table_privilege('authenticated', 'public.member_timezones', 'SELECT,INSERT,UPDATE,DELETE') then
    raise exception 'saas_020 did not take — member_timezones is reachable by anon/authenticated';
  end if;
  raise notice 'saas_020: member_timezones is in place, service key only';
end $$;

commit;
