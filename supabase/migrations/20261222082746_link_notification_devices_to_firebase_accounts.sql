ALTER TABLE public.goal_radar_notification_devices
  ADD COLUMN IF NOT EXISTS user_uid text;

CREATE INDEX IF NOT EXISTS idx_goal_radar_notification_devices_user_uid
  ON public.goal_radar_notification_devices (user_uid)
  WHERE user_uid IS NOT NULL;

COMMENT ON COLUMN public.goal_radar_notification_devices.user_uid
  IS 'Firebase Auth UID associated with this device token; used for account data deletion.';
