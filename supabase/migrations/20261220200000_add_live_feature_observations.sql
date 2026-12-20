-- Append-only archive for verified live feature observations.
-- Design/migration only: do not apply to production until separately approved.
begin;

create table if not exists public.goal_radar_live_observations (
  id uuid primary key default gen_random_uuid(),
  observation_key text not null,
  revision integer not null check (revision > 0),
  payload_hash text not null,
  match_id text not null,
  period smallint not null check (period in (1, 2)),
  minute integer not null check (minute >= 0),
  added_minute integer not null default 0 check (added_minute >= 0),
  home_score integer not null check (home_score >= 0),
  away_score integer not null check (away_score >= 0),
  league text,
  feature_schema_version text not null,
  captured_at timestamptz not null,
  provider_updated_at timestamptz,
  provider_source text,
  is_stale boolean not null default false,
  metric_coverage numeric(5,4) not null
    check (metric_coverage >= 0 and metric_coverage <= 1),
  features jsonb not null,
  forecast_inputs jsonb,
  feature_provenance jsonb not null default '{}'::jsonb,
  forecast_trace jsonb not null default '{}'::jsonb,
  source_metadata jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  constraint goal_radar_live_observations_key_revision_unique
    unique (observation_key, revision),
  constraint goal_radar_live_observations_key_hash_unique
    unique (observation_key, payload_hash),
  constraint goal_radar_live_observations_features_object
    check (jsonb_typeof(features) = 'object'),
  constraint goal_radar_live_observations_sources_array
    check (jsonb_typeof(source_metadata) = 'array')
);

create index if not exists goal_radar_live_observations_match_captured_idx
  on public.goal_radar_live_observations (match_id, captured_at desc);

create index if not exists goal_radar_live_observations_period_minute_idx
  on public.goal_radar_live_observations (period, minute, added_minute);

create index if not exists goal_radar_live_observations_key_idx
  on public.goal_radar_live_observations (observation_key, revision desc);

alter table public.goal_radar_prediction_snapshots
  add column if not exists feature_observation_id uuid;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'goal_radar_prediction_snapshots_feature_observation_fk'
      and conrelid = 'public.goal_radar_prediction_snapshots'::regclass
  ) then
    alter table public.goal_radar_prediction_snapshots
      add constraint goal_radar_prediction_snapshots_feature_observation_fk
      foreign key (feature_observation_id)
      references public.goal_radar_live_observations(id)
      on delete set null;
  end if;
end
$$;

create index if not exists goal_radar_snapshots_feature_observation_idx
  on public.goal_radar_prediction_snapshots (feature_observation_id)
  where feature_observation_id is not null;


-- Serialize revisions per observation key. Identical payload hashes return the
-- existing row; changed payloads receive the next revision without overwrites.
create or replace function public.insert_goal_radar_live_observation(
  p_observation_key text,
  p_payload_hash text,
  p_observation jsonb
)
returns table (
  observation_id uuid,
  revision integer,
  payload_hash text,
  inserted boolean
)
language plpgsql
security invoker
set search_path = public, pg_temp
as $
declare
  existing_row public.goal_radar_live_observations%rowtype;
  next_revision integer;
  source_name text;
begin
  if p_observation_key is null or length(trim(p_observation_key)) = 0
     or p_payload_hash !~ '^[a-f0-9]{64}
revoke all on table public.goal_radar_live_observations from public, anon, authenticated;
grant select, insert on table public.goal_radar_live_observations to service_role;

commit;

     or jsonb_typeof(p_observation) <> 'object' then
    raise exception 'Invalid live observation envelope';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_observation_key, 0));

  select * into existing_row
  from public.goal_radar_live_observations o
  where o.observation_key = p_observation_key
    and o.payload_hash = p_payload_hash;

  if found then
    return query select existing_row.id, existing_row.revision,
      existing_row.payload_hash, false;
    return;
  end if;

  select coalesce(max(o.revision), 0) + 1 into next_revision
  from public.goal_radar_live_observations o
  where o.observation_key = p_observation_key;

  select nullif(item.source->>'provider', '')
    into source_name
  from jsonb_array_elements(coalesce(p_observation->'sources', '[]'::jsonb)) as item(source)
  where nullif(item.source->>'provider', '') is not null
  limit 1;

  insert into public.goal_radar_live_observations (
    observation_key, revision, payload_hash, match_id, period,
    minute, added_minute, home_score, away_score, league,
    feature_schema_version, captured_at, provider_updated_at,
    provider_source, is_stale, metric_coverage, features,
    forecast_inputs, feature_provenance, forecast_trace, source_metadata
  ) values (
    p_observation_key, next_revision, p_payload_hash,
    p_observation->>'matchId',
    (p_observation->>'period')::smallint,
    (p_observation->>'minute')::integer,
    coalesce((p_observation->>'addedMinute')::integer, 0),
    (p_observation->>'homeScore')::integer,
    (p_observation->>'awayScore')::integer,
    nullif(p_observation->>'league', ''),
    p_observation->>'featureSchemaVersion',
    (p_observation->>'capturedAt')::timestamptz,
    nullif(p_observation->>'providerUpdatedAt', '')::timestamptz,
    source_name,
    coalesce((p_observation->>'isStale')::boolean, false),
    (p_observation->>'metricCoverage')::numeric,
    coalesce(p_observation->'features', '{}'::jsonb),
    p_observation->'forecastInputs',
    coalesce(p_observation->'featureProvenance', '{}'::jsonb),
    coalesce(p_observation->'forecastTrace', '{}'::jsonb),
    coalesce(p_observation->'sources', '[]'::jsonb)
  )
  returning id into observation_id;

  revision := next_revision;
  payload_hash := p_payload_hash;
  inserted := true;
  return next;
end
$;

revoke all on function public.insert_goal_radar_live_observation(text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.insert_goal_radar_live_observation(text, text, jsonb)
  to service_role;

alter table public.goal_radar_live_observations enable row level security;
revoke all on table public.goal_radar_live_observations from public, anon, authenticated;
grant select, insert on table public.goal_radar_live_observations to service_role;

commit;
