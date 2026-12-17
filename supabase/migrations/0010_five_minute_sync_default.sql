-- New accounts default to the requested five-minute Gmail sync interval.
alter table public.user_preferences
  alter column sync_interval_minutes set default 5;
