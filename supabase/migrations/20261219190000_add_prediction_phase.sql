-- Preserve pre-goal/post-goal calibration segments across backend restarts.
-- Existing rows are classified from their saved goal count without deleting data.
alter table public.goal_radar_prediction_snapshots
  add column if not exists prediction_phase text;

update public.goal_radar_prediction_snapshots
set prediction_phase = case
  when coalesce(goals_so_far, 0) > 0 then 'post_goal'
  else 'pre_goal'
end
where prediction_phase is null;

alter table public.goal_radar_prediction_snapshots
  alter column prediction_phase set default 'pre_goal',
  alter column prediction_phase set not null;

alter table public.goal_radar_prediction_snapshots
  drop constraint if exists goal_radar_prediction_snapshots_prediction_phase_check;

alter table public.goal_radar_prediction_snapshots
  add constraint goal_radar_prediction_snapshots_prediction_phase_check
  check (prediction_phase in ('pre_goal', 'post_goal'));
