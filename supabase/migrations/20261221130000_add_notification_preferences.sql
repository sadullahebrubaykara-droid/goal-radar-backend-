alter table public.goal_radar_notification_devices
  add column if not exists preferences jsonb not null default '{}'::jsonb;
