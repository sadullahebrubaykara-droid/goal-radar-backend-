-- Gol Pusula kalıcı veri tabloları
-- Supabase SQL Editor'de bir kez çalıştırın.
-- Backend yalnızca Render'daki SUPABASE_SERVICE_ROLE_KEY ile erişmelidir.
-- Service role anahtarını uygulamaya veya GitHub deposuna koymayın.

create table if not exists public.goal_radar_prediction_snapshots (
  id text primary key,
  match_id text not null,
  home text not null default '',
  away text not null default '',
  league text not null default '',
  half smallint not null check (half in (1, 2, 3)),
  prediction_type text not null check (prediction_type in ('first_half', 'second_half', 'remaining_match', 'first_half_total', 'first_half_home', 'first_half_away', 'second_half_total', 'second_half_home', 'second_half_away')),
  minute integer,
  added_minute integer,
  score text,
  goals_so_far integer not null default 0,
  probability numeric(5,2) not null check (probability >= 0 and probability <= 100),
  outcome boolean,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

-- Mevcut kurulumlarda da yeni bağımsız takım pazarlarına izin ver.
alter table public.goal_radar_prediction_snapshots
  drop constraint if exists goal_radar_prediction_snapshots_prediction_type_check;

alter table public.goal_radar_prediction_snapshots
  add constraint goal_radar_prediction_snapshots_prediction_type_check
  check (prediction_type in (
    'first_half', 'second_half', 'remaining_match',
    'first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away'
  ));

create index if not exists goal_radar_snapshots_match_type_idx
  on public.goal_radar_prediction_snapshots (match_id, prediction_type);

create index if not exists goal_radar_snapshots_created_idx
  on public.goal_radar_prediction_snapshots (created_at desc);

create table if not exists public.goal_radar_results (
  match_id text primary key,
  home text not null default '',
  away text not null default '',
  home_score integer,
  away_score integer,
  status text,
  finished_at timestamptz not null default now()
);

create index if not exists goal_radar_results_finished_idx
  on public.goal_radar_results (finished_at desc);

create table if not exists public.goal_radar_notification_devices (
  token text primary key,
  enabled boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table public.goal_radar_prediction_snapshots enable row level security;
alter table public.goal_radar_results enable row level security;
alter table public.goal_radar_notification_devices enable row level security;

-- RLS politikası eklemiyoruz: istemci erişimi kapalı kalır.
-- Backend'in service_role anahtarı RLS'yi güvenli biçimde aşar.


-- Kullanıcı destek talepleri
create table if not exists public.goal_radar_support_tickets (
  id uuid primary key,
  name text not null,
  email text not null,
  subject text not null,
  message text not null,
  match_id text,
  status text not null default 'open' check (status in ('open', 'in_progress', 'closed')),
  created_at timestamptz not null default now()
);

create index if not exists goal_radar_support_tickets_created_idx
  on public.goal_radar_support_tickets (created_at desc);

alter table public.goal_radar_support_tickets enable row level security;
