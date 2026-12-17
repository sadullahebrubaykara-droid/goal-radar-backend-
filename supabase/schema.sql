-- Gol Pusula kalıcı veri şeması
-- Supabase SQL Editor içinde bir kez çalıştırın.

create table if not exists public.goal_radar_prediction_snapshots (
  id text primary key,
  match_id text not null,
  home text not null,
  away text not null,
  league text,
  half integer not null,
  prediction_type text not null,
  minute integer not null default 0,
  added_minute integer not null default 0,
  score text not null,
  goals_so_far integer not null,
  probability numeric(5,2) not null,
  outcome boolean,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create index if not exists goal_radar_snapshots_match_idx
  on public.goal_radar_prediction_snapshots (match_id, prediction_type);
create index if not exists goal_radar_snapshots_created_idx
  on public.goal_radar_prediction_snapshots (created_at desc);

create table if not exists public.goal_radar_results (
  match_id text primary key,
  home text not null,
  away text not null,
  home_score integer,
  away_score integer,
  status text,
  finished_at timestamptz not null default now()
);

create table if not exists public.goal_radar_notification_devices (
  token text primary key,
  enabled boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table public.goal_radar_prediction_snapshots enable row level security;
alter table public.goal_radar_results enable row level security;
alter table public.goal_radar_notification_devices enable row level security;
