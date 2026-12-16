-- saas_021_shard_weapon_ranking.sql — each guild's weapon ranking for shards.
--
-- The Shards page now links each member's needs to the weapons, armor and
-- accessories they're working toward. Loot officers can rank those weapons
-- guild-wide: #1's shards go out first. This table holds that order: an
-- ordered list of "boss|weapon" keys, one row per guild.
--
-- The wishlists themselves need no migration. They stay in shard_counts.shards
-- (jsonb), and rows in the old per-type shape are converted when read, not
-- rewritten; see backend/shardWishlist.js.
--
-- Until this has run, the rest of the new Shards page works. Only the officer
-- ranking fails to load or save, with an error on the page. So it can run
-- before or after the deploy.
--
-- Run in the Supabase SQL editor as one script. Safe to re-run.

begin;

create table if not exists public.shard_weapon_ranking (
  guild_id   uuid primary key references public.guilds (id) on delete cascade,
  weapons    text[] not null default '{}',
  updated_at timestamptz not null default now(),
  updated_by text
);

-- RLS with no policies, like every other table: only the service role reads
-- it. saas_017's default privileges already keep anon and authenticated off
-- new tables; this is the second lock, and the check below holds both.
alter table public.shard_weapon_ranking enable row level security;
revoke all on public.shard_weapon_ranking from anon, authenticated;
grant all on public.shard_weapon_ranking to service_role;

do $$
begin
  if not exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'shard_weapon_ranking' and c.relrowsecurity
  ) then
    raise exception 'saas_021 did not take — shard_weapon_ranking is missing or has RLS off';
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.shard_weapon_ranking'::regclass and contype = 'p'
      and pg_get_constraintdef(oid) = 'PRIMARY KEY (guild_id)'
  ) then
    raise exception 'saas_021 did not take — shard_weapon_ranking is not keyed by guild_id';
  end if;
  if has_table_privilege('anon', 'public.shard_weapon_ranking', 'SELECT,INSERT,UPDATE,DELETE')
     or has_table_privilege('authenticated', 'public.shard_weapon_ranking', 'SELECT,INSERT,UPDATE,DELETE') then
    raise exception 'saas_021 did not take — shard_weapon_ranking is reachable by anon/authenticated';
  end if;
  raise notice 'saas_021: shard_weapon_ranking is in place, one row per guild, service key only';
end $$;

commit;
