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

alter table public.goal_radar_live_observations enable row level security;
revoke all on table public.goal_radar_live_observations from public, anon, authenticated;
grant select, insert on table public.goal_radar_live_observations to service_role;

commit;
