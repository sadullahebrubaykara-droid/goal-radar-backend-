-- Permit persisted half-time state markers used to restore second-half baselines.
-- Existing prediction rows remain untouched.
alter table public.goal_radar_prediction_snapshots
  drop constraint if exists goal_radar_prediction_snapshots_half_check;

alter table public.goal_radar_prediction_snapshots
  add constraint goal_radar_prediction_snapshots_half_check
  check (half in (0, 1, 2, 3));

alter table public.goal_radar_prediction_snapshots
  drop constraint if exists goal_radar_prediction_snapshots_prediction_type_check;

alter table public.goal_radar_prediction_snapshots
  add constraint goal_radar_prediction_snapshots_prediction_type_check
  check (prediction_type in (
    'first_half', 'second_half', 'remaining_match',
    'first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away',
    'halftime_state'
  ));
