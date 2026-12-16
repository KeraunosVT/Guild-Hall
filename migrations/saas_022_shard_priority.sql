-- saas_022_shard_priority.sql — the Shards page's Priority tab: one combined
-- list of who gets shards next, the officers' order for the request tables
-- beside it, and their "still needs this many" confirmations. Per guild.
--
-- ── shard_priority ──────────────────────────────────────────────────────────
-- One row per guild, like shard_weapon_ranking (saas_021). `requests` holds
-- "discordId|boss|weapon" keys — one member wanting one weapon — first gets the
-- next shard. Separate from shard_weapon_ranking, which orders WEAPONS across
-- every boss for the By Weapon tab; this orders PEOPLE across every shard.
--
-- weapon_order ({ boss: [weapon, ...] }) and boss_order are only how the
-- request tables are laid out. They decide nothing about who is paid.
--
-- posted_* is a copy of the list as it stood when it was last posted to
-- Discord, so the page can say "changed since" without guessing.
--
-- ── shard_need_confirmations ────────────────────────────────────────────────
-- A loot officer has checked with the member that they still need `need`
-- shards for that weapon. `need` is the figure confirmed, kept so a later
-- change to the wishlist shows the confirmation as stale rather than vouching
-- for a number nobody checked. A row per request, not a column on
-- shard_counts: members save their own wishlist rows, and an officer's tick
-- must survive that save untouched.
--
-- Members and weapons aren't foreign keys: a member leaving or unlinking a
-- weapon should make the page drop the entry, not fail a delete elsewhere.
-- The guild is: deleting a guild takes its rows with it.
--
-- The Priority tab says it isn't set up until this has run; the rest of the
-- Shards page is unaffected. So it can run before or after the deploy.
--
-- Run in the Supabase SQL editor as one script. Safe to re-run.

begin;

create table if not exists public.shard_priority (
  guild_id          uuid primary key references public.guilds (id) on delete cascade,
  requests          text[] not null default '{}',
  weapon_order      jsonb not null default '{}'::jsonb,
  boss_order        text[] not null default '{}',
  posted_requests   text[],
  posted_at         timestamptz,
  posted_by         text,
  posted_by_name    text,
  posted_channel_id text,
  updated_at        timestamptz not null default now(),
  updated_by        text
);

create table if not exists public.shard_need_confirmations (
  guild_id          uuid not null references public.guilds (id) on delete cascade,
  discord_id        text not null,
  boss              text not null,
  weapon            text not null,
  need              int not null check (need >= 0),
  confirmed_by      text not null,
  confirmed_by_name text,
  confirmed_at      timestamptz not null default now(),
  primary key (guild_id, discord_id, boss, weapon)
);

-- RLS with no policies, like every other table: only the service role reads
-- them. saas_017's default privileges already keep anon and authenticated off
-- new tables; this is the second lock, and the check below holds both.
alter table public.shard_priority enable row level security;
alter table public.shard_need_confirmations enable row level security;
revoke all on public.shard_priority, public.shard_need_confirmations from anon, authenticated;
grant all on public.shard_priority, public.shard_need_confirmations to service_role;

do $$
declare t text;
begin
  foreach t in array array['shard_priority', 'shard_need_confirmations'] loop
    if not exists (
      select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = t and c.relrowsecurity
    ) then
      raise exception 'saas_022 did not take — % is missing or has RLS off', t;
    end if;
    if has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       or has_table_privilege('authenticated', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE') then
      raise exception 'saas_022 did not take — % is reachable by anon/authenticated', t;
    end if;
  end loop;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.shard_priority'::regclass and contype = 'p'
      and pg_get_constraintdef(oid) = 'PRIMARY KEY (guild_id)'
  ) then
    raise exception 'saas_022 did not take — shard_priority is not one row per guild';
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.shard_need_confirmations'::regclass and contype = 'p'
      and pg_get_constraintdef(oid) = 'PRIMARY KEY (guild_id, discord_id, boss, weapon)'
  ) then
    raise exception 'saas_022 did not take — shard_need_confirmations is not keyed by guild';
  end if;
  raise notice 'saas_022: shard_priority and shard_need_confirmations are in place, per guild, service key only';
end $$;

commit;
