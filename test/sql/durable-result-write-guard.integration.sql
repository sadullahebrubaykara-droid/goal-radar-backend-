set role service_role;

do $$
declare
  queued_old record;
  queued_new record;
  queued_after_delete record;
  old_write_applied boolean;
  new_write_applied boolean;
  result_generation bigint;
  result_score integer;
  old_payload jsonb := jsonb_build_object(
    'matchId', 'race-fixture-1', 'home', 'Home', 'away', 'Away',
    'homeScore', 1, 'awayScore', 0, 'status', 'finished',
    'statistics', '{}'::jsonb, 'events', '[]'::jsonb,
    'finishedAt', '2026-12-20T20:00:00Z'
  );
  new_payload jsonb := jsonb_build_object(
    'matchId', 'race-fixture-1', 'home', 'Home', 'away', 'Away',
    'homeScore', 2, 'awayScore', 0, 'status', 'finished',
    'statistics', '{}'::jsonb, 'events', '[]'::jsonb,
    'finishedAt', '2026-12-20T20:00:05Z'
  );
begin
  select * into queued_old
  from public.enqueue_goal_radar_result('race-fixture-1', old_payload);

  select * into queued_new
  from public.enqueue_goal_radar_result('race-fixture-1', new_payload);

  if queued_old.generation <> 1 or queued_new.generation <> 2 then
    raise exception 'enqueue generations did not increase monotonically';
  end if;

  -- Simulate worker B writing the newer generation before delayed worker A.
  select public.write_goal_radar_result_if_newer(queued_new.generation, new_payload)
    into new_write_applied;
  select public.write_goal_radar_result_if_newer(queued_old.generation, old_payload)
    into old_write_applied;

  select write_generation, home_score into result_generation, result_score
  from public.goal_radar_results
  where match_id = 'race-fixture-1';

  if new_write_applied is distinct from true
     or old_write_applied is distinct from false
     or result_generation <> 2
     or result_score <> 2 then
    raise exception 'late stale worker overwrote the newer result';
  end if;

  -- Repeating the same generation is idempotently rejected.
  if public.write_goal_radar_result_if_newer(queued_new.generation, new_payload) then
    raise exception 'duplicate generation unexpectedly rewrote the result';
  end if;

  -- A processed queue row is deleted in production. A later re-enqueue
  -- must continue from the result table generation rather than restart at 1.
  delete from public.goal_radar_result_write_queue where match_id = 'race-fixture-1';
  select * into queued_after_delete
  from public.enqueue_goal_radar_result(
    'race-fixture-1',
    jsonb_set(new_payload, '{homeScore}', '3'::jsonb)
  );
  if queued_after_delete.generation <> 3 then
    raise exception 'generation reset after queue deletion';
  end if;
  if not public.write_goal_radar_result_if_newer(
    queued_after_delete.generation,
    jsonb_set(new_payload, '{homeScore}', '3'::jsonb)
  ) then
    raise exception 'next generation was not accepted after queue deletion';
  end if;

end
$$;
