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
  half smallint not null check (half in (0, 1, 2, 3)),
  prediction_type text not null check (prediction_type in (
    'first_half', 'second_half', 'remaining_match',
    'first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away',
    'halftime_state'
  )),
  minute integer,
  added_minute integer,
  score text,
  goals_so_far integer not null default 0,
  prediction_phase text not null default 'pre_goal' check (prediction_phase in ('pre_goal', 'post_goal')),
  probability numeric(5,2) not null check (probability >= 0 and probability <= 100),
  outcome boolean,
  resolved boolean not null default false,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

-- Existing deployments: keep the persisted resolution flag aligned with backend writes.
alter table public.goal_radar_prediction_snapshots
  add column if not exists resolved boolean not null default false;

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
  statistics jsonb,
  events jsonb,
  finished_at timestamptz not null default now()
);

create index if not exists goal_radar_results_finished_idx
  on public.goal_radar_results (finished_at desc);

-- Existing deployments: add event history without dropping any saved results.
alter table public.goal_radar_results
  add column if not exists events jsonb;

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

-- Kalıcı maç sonucu yazma kuyruğu.
-- Yalnızca Render backend'i SUPABASE_SERVICE_ROLE_KEY ile erişir.
-- Public istemcilere erişim politikası/grant verilmez.
create table if not exists public.goal_radar_result_write_queue (
  match_id text primary key,
  payload jsonb not null,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revision text not null default gen_random_uuid()::text,
  lease_until timestamptz
);

create index if not exists goal_radar_result_write_queue_due_idx
  on public.goal_radar_result_write_queue (next_attempt_at asc);

alter table public.goal_radar_result_write_queue enable row level security;
revoke all on table public.goal_radar_result_write_queue from public, anon, authenticated;
grant select, insert, update, delete on table public.goal_radar_result_write_queue to service_role;
