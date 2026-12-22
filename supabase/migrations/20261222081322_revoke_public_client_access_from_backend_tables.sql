-- These tables are accessed only by the Goal Radar backend using service_role.
-- Keep browser/mobile publishable roles from using TRUNCATE or other direct privileges.
REVOKE ALL PRIVILEGES ON TABLE
  public.goal_radar_notification_devices,
  public.goal_radar_prediction_snapshots,
  public.goal_radar_results,
  public.goal_radar_support_tickets
FROM anon, authenticated, PUBLIC;
