-- saas_019_loa_one_offs.sql — an LOA for one one-off event.
--
-- A weekly event's LOA is scoped by its schedule id. A one-off event (a signup
-- with no event_schedule_id) has none, so there was no way to file an LOA for
-- it: the LOA page offered only weekly events, and the workaround — a time
-- window at its start time — broke if the one-off's time was edited, and
-- couldn't tell two one-offs at the same time apart. Worse, asked about a
-- one-off, the app had no event to compare against and counted EVERY event LOA
-- that night: out for the 8pm raid read as out for the 6pm one-off too.
--
-- signup_id points the LOA at the occurrence itself. Set, it covers that
-- one-off and nothing else; asked about the whole night with no event picked,
-- it counts like any other event-scoped LOA. See loaInScope in backend/loa.js
-- (and its copy in frontend/src/timeUtils.js).
--
-- Cascade: deleting the one-off deletes its LOA, which was only ever about it.
-- Only written for one-offs: a night of a weekly event keeps filing against
-- its schedule id, as before.
--
-- RUN THIS BEFORE DEPLOYING the code that reads it: loa.js selects signup_id
-- by name, so without it every "who's out" lookup fails.
--
-- Run in the Supabase SQL editor as one script. Safe to re-run.

begin;

alter table public.loa_entries
  add column if not exists signup_id uuid references public.event_signups (id) on delete cascade;

create index if not exists loa_entries_signup_idx
  on public.loa_entries (signup_id) where signup_id is not null;

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'loa_entries'
      and column_name = 'signup_id' and data_type = 'uuid'
  ) then
    raise exception 'saas_019 did not take — loa_entries.signup_id is missing';
  end if;
  raise notice 'saas_019: loa_entries.signup_id is in place';
end $$;

commit;
