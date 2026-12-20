-- Prevent late workers from overwriting newer durable match results.
begin;

alter table public.goal_radar_result_write_queue
  add column if not exists generation bigint not null default 0
  check (generation >= 0);

alter table public.goal_radar_results
  add column if not exists write_generation bigint not null default 0
  check (write_generation >= 0);

create or replace function public.enqueue_goal_radar_result(
  p_match_id text,
  p_payload jsonb
)
returns table (
  match_id text,
  payload jsonb,
  attempt_count integer,
  next_attempt_at timestamptz,
  revision text,
  lease_until timestamptz,
  generation bigint
)
language plpgsql
security invoker
set search_path = public, pg_temp
as $function$
begin
  if nullif(trim(p_match_id), '') is null
     or jsonb_typeof(p_payload) is distinct from 'object'
     or nullif(trim(p_payload->>'matchId'), '') is distinct from p_match_id then
    raise exception 'Invalid durable result payload';
  end if;

  return query
  insert into public.goal_radar_result_write_queue as current_queue (
    match_id, payload, attempt_count, next_attempt_at, last_error,
    updated_at, revision, generation
  ) values (
    p_match_id, p_payload, 0, now(), null, now(), gen_random_uuid()::text,
    coalesce((select r.write_generation from public.goal_radar_results r where r.match_id = p_match_id), 0) + 1
  )
  on conflict on constraint goal_radar_result_write_queue_pkey do update set
    payload = excluded.payload,
    attempt_count = 0,
    next_attempt_at = now(),
    last_error = null,
    updated_at = now(),
    revision = gen_random_uuid()::text,
    generation = greatest(
      current_queue.generation,
      coalesce((select r.write_generation from public.goal_radar_results r where r.match_id = p_match_id), 0)
    ) + 1
  returning current_queue.match_id, current_queue.payload,
    current_queue.attempt_count, current_queue.next_attempt_at,
    current_queue.revision, current_queue.lease_until, current_queue.generation;
end
$function$;

create or replace function public.write_goal_radar_result_if_newer(
  p_generation bigint,
  p_result jsonb
)
returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $function$
declare
  changed_rows integer;
  match_key text;
begin
  match_key := nullif(trim(p_result->>'matchId'), '');
  if p_generation < 1 or match_key is null
     or jsonb_typeof(p_result) is distinct from 'object' then
    raise exception 'Invalid versioned result envelope';
  end if;

  insert into public.goal_radar_results (
    match_id, home, away, home_score, away_score, status,
    statistics, events, finished_at, write_generation
  ) values (
    match_key,
    coalesce(p_result->>'home', ''),
    coalesce(p_result->>'away', ''),
    nullif(p_result->>'homeScore', '')::integer,
    nullif(p_result->>'awayScore', '')::integer,
    p_result->>'status',
    p_result->'statistics',
    case when jsonb_typeof(p_result->'events') = 'array' then p_result->'events' else '[]'::jsonb end,
    coalesce(nullif(p_result->>'finishedAt', '')::timestamptz, now()),
    p_generation
  )
  on conflict (match_id) do update set
    home = excluded.home,
    away = excluded.away,
    home_score = excluded.home_score,
    away_score = excluded.away_score,
    status = excluded.status,
    statistics = excluded.statistics,
    events = excluded.events,
    finished_at = excluded.finished_at,
    write_generation = excluded.write_generation
  where public.goal_radar_results.write_generation < excluded.write_generation;

  get diagnostics changed_rows = row_count;
  return changed_rows = 1;
end
$function$;

-- SECURITY INVOKER functions need explicit table privileges for their caller.
-- Keep these worker-only grants away from anon/authenticated roles.
grant select, insert, update, delete
  on table public.goal_radar_result_write_queue to service_role;
grant select, insert, update
  on table public.goal_radar_results to service_role;

revoke all on function public.enqueue_goal_radar_result(text, jsonb)
  from public, anon, authenticated;
revoke all on function public.write_goal_radar_result_if_newer(bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.enqueue_goal_radar_result(text, jsonb)
  to service_role;
grant execute on function public.write_goal_radar_result_if_newer(bigint, jsonb)
  to service_role;

commit;
