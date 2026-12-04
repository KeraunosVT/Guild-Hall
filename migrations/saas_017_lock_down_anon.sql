-- saas_017_lock_down_anon.sql — nothing in the database is reachable with the
-- public anon key. Only the service key (this app, its scripts and the market
-- scraper) can read, write or call anything.
--
-- WHY. Supabase exposes every table and function in `public` over its REST
-- API, and which requests succeed depends on the key: the service key bypasses
-- row-level security, the anon key is meant to be public and is limited by it.
-- This app never uses the anon key, but the anon key is the one most often
-- pasted into a tool or a client by mistake, and it shows in the dashboard to
-- every project member.
--
-- WHAT THE LIVE DATABASE LOOKED LIKE (checked 2026-12-03, read-only):
--   - anon and authenticated held no privileges on any table — someone had
--     already revoked them by hand, though no migration records it.
--   - RLS was on everywhere except threat_alliances. threat_guilds and
--     threat_clusters had been fixed by hand; saas_006/007 never enable it.
--   - All 18 functions were EXECUTE-able by anon and authenticated, through
--     PUBLIC, including billing_apply_subscription, onboard_claim_guild and
--     save_match. None is SECURITY DEFINER, so each runs as its caller, and the
--     table revokes above made every such call fail — one layer, holding.
--   - Postgres's global default still grants EXECUTE on every NEW function to
--     PUBLIC, so the next function added would be callable by anon too.
-- So this closes no door known to be open. It makes the protection two layers
-- instead of one, puts the hand-made fixes in a migration where a fresh
-- project (the test project, a self-host) gets them, and stops new functions
-- arriving open.
--
-- WHAT IT DOES, all idempotent:
--   1. RLS on for every table in `public`. No policies are added, so anon and
--      authenticated get nothing; the service role bypasses RLS.
--   2. Revokes every table, sequence and function privilege in `public` from
--      anon and authenticated (and EXECUTE from PUBLIC), now and for objects
--      created later.
--   3. Re-grants EXECUTE to service_role explicitly, since revoking from
--      PUBLIC would otherwise take it from a role that relied on it.
--   4. Pins search_path on any SECURITY DEFINER function (none today).
--   5. Checks all of the above and raises if anything is still open, so a
--      run that didn't take rolls back instead of reporting success.
--
-- Objects that belong to an installed extension are skipped: they aren't this
-- app's, and their owner may not be the role running this.
--
-- Trigger functions (fill_claims_leader_limit) and pg_cron jobs are unaffected:
-- EXECUTE isn't checked when a trigger fires, and cron runs as the owner.
--
-- IF THE BROWSER EVER TALKS TO SUPABASE DIRECTLY (it doesn't today — it only
-- loads public storage images), grant what it needs back to anon/authenticated
-- deliberately, with a policy. This makes that an explicit decision.
--
-- Run in the Supabase SQL editor as one script. Safe to re-run.
--
-- Applied to live 2026-12-03; a read-only catalog check afterwards found RLS
-- on every table, nothing reachable by anon/authenticated, and every function
-- callable by service_role.

-- Explicit, so step 5's "nothing applied" holds wherever this is run — not
-- only where the client happens to wrap a pasted script in one transaction.
begin;

-- ── 1. RLS on every app table ───────────────────────────────────────────────
do $$
declare t record;
begin
  for t in
    select c.oid, c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and not c.relrowsecurity
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
  loop
    execute format('alter table public.%I enable row level security', t.relname);
    raise notice 'RLS enabled on %', t.relname;
  end loop;
end $$;

-- ── 2. No privileges for anon or authenticated ──────────────────────────────
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;

-- ...including on anything created later by the role running migrations.
alter default privileges in schema public revoke all on tables    from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke execute on functions from anon, authenticated;
-- Postgres gives EXECUTE on every new function to PUBLIC as a GLOBAL default,
-- and a per-schema default can only add to the global one, never take away —
-- so this one has to be global to stick.
alter default privileges revoke execute on functions from public;

-- ── 3. The app keeps everything ─────────────────────────────────────────────
grant usage on schema public to service_role;
grant all on all tables    in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
alter default privileges in schema public grant execute on functions to service_role;

-- ── 4. Fixed search_path on SECURITY DEFINER functions ──────────────────────
do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.prosecdef
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('alter function %s set search_path = public, pg_temp', f.sig);
    raise notice 'search_path pinned on %', f.sig;
  end loop;
end $$;

-- ── 5. Check, and refuse to commit if anything is still open ────────────────
do $$
declare
  problems text[] := '{}';
  r record;
begin
  for r in
    select c.relname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
      and (not c.relrowsecurity
           or has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           or has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
  loop
    problems := problems || format('table %s: RLS off or reachable by anon/authenticated', r.relname);
  end loop;

  for r in
    select p.oid::regprocedure::text as sig, p.oid
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    if has_function_privilege('anon', r.oid, 'EXECUTE') or has_function_privilege('authenticated', r.oid, 'EXECUTE') then
      problems := problems || format('function %s: executable by anon/authenticated', r.sig);
    end if;
    if not has_function_privilege('service_role', r.oid, 'EXECUTE') then
      problems := problems || format('function %s: NOT executable by service_role — the app would break', r.sig);
    end if;
  end loop;

  if array_length(problems, 1) > 0 then
    raise exception 'saas_017 did not take — nothing applied:%', E'\n  ' || array_to_string(problems, E'\n  ');
  end if;
  raise notice 'saas_017: every table has RLS, anon/authenticated reach nothing, service_role can call everything';
end $$;

commit;
