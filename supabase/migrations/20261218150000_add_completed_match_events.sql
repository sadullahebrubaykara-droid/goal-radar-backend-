-- Preserve completed-match timeline events across backend restarts.
-- Safe for existing installations and keeps previously saved results intact.
alter table public.goal_radar_results
  add column if not exists events jsonb;
