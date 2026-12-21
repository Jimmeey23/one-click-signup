-- One row per person in the submission store.
--
-- Someone who sends the form again inside the repeat window (30 days, set in
-- src/lib/lead-capture.helpers.ts) used to get a row of their own each time, and every one
-- of those rows went on to the PM - Leads sheet. The app now folds a repeat into the
-- person's earlier row instead: the earlier row counts the repeat and keeps its payload,
-- and the repeat's own row is removed.
--
-- Rows already in the tables are left exactly as they are. Nothing here deletes or merges
-- existing data; the function only ever acts on a repeat row the app has just written.

alter table public.signup_submissions
  add column if not exists repeat_count integer not null default 0,
  add column if not exists last_repeat_at timestamptz,
  add column if not exists last_repeat_raw jsonb;

alter table public.partial_submissions
  add column if not exists repeat_count integer not null default 0,
  add column if not exists last_repeat_at timestamptz,
  add column if not exists last_repeat_raw jsonb;

-- Moves the repeat into the earlier row in one transaction. The earlier row is updated
-- first, and the repeat is removed only if that update found it, so a repeat is never lost.
-- Returns true when the fold happened.
create or replace function public.fold_repeat_submission(
  p_table text,
  p_repeat_id uuid,
  p_original_id uuid
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_created_at timestamptz;
  v_raw jsonb;
  v_updated integer;
begin
  if p_table not in ('signup_submissions', 'partial_submissions') then
    raise exception 'fold_repeat_submission: unknown table %', p_table;
  end if;
  if p_repeat_id is null or p_original_id is null or p_repeat_id = p_original_id then
    return false;
  end if;

  execute format('select created_at, raw from public.%I where id = $1 for update', p_table)
    into v_created_at, v_raw
    using p_repeat_id;
  if v_created_at is null then
    return false;
  end if;

  execute format(
    'update public.%I
        set repeat_count = repeat_count + 1,
            last_repeat_at = greatest(coalesce(last_repeat_at, $2), $2),
            last_repeat_raw = case when last_repeat_at is null or $2 >= last_repeat_at
                                   then $3 else last_repeat_raw end
      where id = $1 and created_at <= $2',
    p_table)
    using p_original_id, v_created_at, v_raw;
  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    return false;
  end if;

  execute format('delete from public.%I where id = $1', p_table) using p_repeat_id;
  return true;
end;
$$;

-- Server only, like the tables themselves: the service role calls it, nothing in the
-- browser can.
revoke all on function public.fold_repeat_submission(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.fold_repeat_submission(text, uuid, uuid) to service_role;
