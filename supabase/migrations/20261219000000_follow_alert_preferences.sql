create table if not exists public.goal_radar_follow_alert_preferences (
  user_id text not null,
  match_id text not null,
  market_keys text[] not null default '{}',
  thresholds integer[] not null default '{}',
  enabled boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (user_id, match_id),
  constraint goal_radar_follow_alert_preferences_market_keys_check
    check (market_keys <@ array[
      'first_half_total_yes','first_half_total_no','first_half_home_yes','first_half_away_yes',
      'second_half_total_yes','second_half_total_no','second_half_home_yes','second_half_away_yes'
    ]::text[]),
  constraint goal_radar_follow_alert_preferences_thresholds_check
    check (thresholds <@ array[65,70,75,80,85,90,95]::integer[])
);

create table if not exists public.goal_radar_user_notification_devices (
  token text primary key,
  user_id text not null,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.goal_radar_follow_alert_deliveries (
  user_id text not null,
  match_id text not null,
  market_key text not null,
  threshold integer not null,
  probability numeric(5,2) not null,
  created_at timestamptz not null default now(),
  primary key (user_id, match_id, market_key, threshold),
  constraint goal_radar_follow_alert_deliveries_threshold_check
    check (threshold in (65,70,75,80,85,90,95))
);

alter table public.goal_radar_follow_alert_preferences enable row level security;
alter table public.goal_radar_user_notification_devices enable row level security;
alter table public.goal_radar_follow_alert_deliveries enable row level security;

revoke all on public.goal_radar_follow_alert_preferences from anon, authenticated;
revoke all on public.goal_radar_user_notification_devices from anon, authenticated;
revoke all on public.goal_radar_follow_alert_deliveries from anon, authenticated;

grant all on public.goal_radar_follow_alert_preferences to service_role;
grant all on public.goal_radar_user_notification_devices to service_role;
grant all on public.goal_radar_follow_alert_deliveries to service_role;

create index if not exists goal_radar_follow_alert_preferences_match_enabled_idx
  on public.goal_radar_follow_alert_preferences (match_id, enabled);
create index if not exists goal_radar_user_notification_devices_user_enabled_idx
  on public.goal_radar_user_notification_devices (user_id, enabled);
