set role service_role;

do $$
declare
  first_result record;
  retry_result record;
  revised_result record;
  invalid_rejected boolean := false;
  base_payload jsonb := jsonb_build_object(
    'matchId', 'integration-fixture-1',
    'period', 2,
    'minute', 67,
    'addedMinute', 0,
    'homeScore', 1,
    'awayScore', 0,
    'featureSchemaVersion', 'live-features-v1',
    'capturedAt', '2026-12-20T17:00:00Z',
    'providerUpdatedAt', null,
    'isStale', false,
    'metricCoverage', 1,
    'features', jsonb_build_object('xg', 1.2, 'shotsOnTarget', 4),
    'forecastInputs', null,
    'featureProvenance', '{}'::jsonb,
    'forecastTrace', '{}'::jsonb,
    'sources', '[]'::jsonb
  );
begin
  select * into first_result
  from public.insert_goal_radar_live_observation(
    'integration-fixture-1:2:13:1-0:live-features-v1',
    repeat('a', 64),
    base_payload
  );

  if first_result.inserted is distinct from true or first_result.revision <> 1 then
    raise exception 'first insert did not create revision 1';
  end if;

  select * into retry_result
  from public.insert_goal_radar_live_observation(
    'integration-fixture-1:2:13:1-0:live-features-v1',
    repeat('a', 64),
    base_payload
  );

  if retry_result.inserted is distinct from false
     or retry_result.revision <> 1
     or retry_result.observation_id <> first_result.observation_id then
    raise exception 'idempotent retry did not return the original row';
  end if;

  select * into revised_result
  from public.insert_goal_radar_live_observation(
    'integration-fixture-1:2:13:1-0:live-features-v1',
    repeat('b', 64),
    jsonb_set(base_payload, '{features,xg}', '1.3'::jsonb)
  );

  if revised_result.inserted is distinct from true or revised_result.revision <> 2 then
    raise exception 'changed payload did not create revision 2';
  end if;

  begin
    perform *
    from public.insert_goal_radar_live_observation(
      'invalid-fixture',
      repeat('c', 64),
      base_payload - 'matchId'
    );
  exception when others then
    invalid_rejected := true;
  end;

  if not invalid_rejected then
    raise exception 'payload missing matchId was not rejected';
  end if;

  if (select count(*) from public.goal_radar_live_observations
      where observation_key = 'integration-fixture-1:2:13:1-0:live-features-v1') <> 2 then
    raise exception 'expected exactly two append-only revisions';
  end if;

  if has_function_privilege(
       'anon',
       'public.insert_goal_radar_live_observation(text,text,jsonb)',
       'EXECUTE'
     ) then
    raise exception 'anon unexpectedly has RPC execute permission';
  end if;

  if not has_function_privilege(
       'service_role',
       'public.insert_goal_radar_live_observation(text,text,jsonb)',
       'EXECUTE'
     ) then
    raise exception 'service_role is missing RPC execute permission';
  end if;

  if not (
    select c.relrowsecurity
    from pg_class c
    where c.oid = 'public.goal_radar_live_observations'::regclass
  ) then
    raise exception 'RLS is not enabled on observation table';
  end if;
end
$$;
