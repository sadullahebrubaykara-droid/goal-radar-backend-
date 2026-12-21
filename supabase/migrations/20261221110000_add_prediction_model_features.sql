-- Capture point-in-time model inputs so signal proportions can be
-- selected with chronological backtesting instead of guessed fixed weights.
alter table public.goal_radar_prediction_snapshots
  add column if not exists model_features jsonb;
