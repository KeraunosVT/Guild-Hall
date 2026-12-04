-- saas_018_loa_skip_dates.sql — remove one night from a recurring LOA.
--
-- A recurring LOA is a standing rule ("out every Tuesday"), and until now the
-- only thing you could do to it was delete it. The LOA board shows that rule
-- under every matching night, each with its own X — and the X on one Tuesday
-- cancelled every Tuesday, for good, with no warning and nothing to undo it
-- with. "I can actually make it this week" is the most ordinary thing a member
-- can say about a standing absence, and the page's only answer was to destroy
-- the rule and make them file it again.
--
-- The removed nights live on the row, not in a side table:
--   * unavailableOn() already reads every loa_entries row and matches in JS —
--     recurring entries have no date to filter on — so carrying the exceptions
--     on the row costs that hot path nothing. A side table would add a second
--     paged read to the party builder, the night page and the signup reminder
--     sweep, to answer a question the row can answer itself.
--   * Nothing ever queries BY a removed date, so an index on one has no caller.
--   * Cancelling the series takes its exceptions with it, because they were
--     never anywhere else.
--
-- Never pruned of past dates. unavailableOn() is asked about finished nights
-- too, and a pruned exception would turn "they were here that night" back
-- into "they were on LOA". A few dozen dates on a row is not a size problem; a
-- night that changes its own history is a correctness one.
--
-- Only meaningful for type = 'recurring'. The app writes it for nothing else
-- and ignores it everywhere else.
--
-- RUN THIS BEFORE DEPLOYING the code that uses it: the party builder's LOA
-- read selects skip_dates, and fails until the column exists.
--
-- Run in the Supabase SQL editor as one script. Safe to re-run.

begin;

alter table public.loa_entries
  add column if not exists skip_dates date[] not null default '{}';

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'loa_entries'
      and column_name = 'skip_dates' and data_type = 'ARRAY' and is_nullable = 'NO'
  ) then
    raise exception 'saas_018 did not take — loa_entries.skip_dates is missing or nullable';
  end if;
  raise notice 'saas_018: loa_entries.skip_dates is in place';
end $$;

commit;
