-- Each prediction snapshot has its own id and market type.
-- A match can therefore persist several market snapshots at the same minute.
alter table public.goal_radar_prediction_snapshots
  drop constraint if exists goal_radar_prediction_snapsho_match_id_half_minute_added_mi_key;
