CREATE TABLE tesla_waypoints_runs (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  vehicle_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ciphertext TEXT NOT NULL,
  attempted INTEGER NOT NULL DEFAULT 0,
  lock_until INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX tesla_waypoints_runs_active_vehicle ON tesla_waypoints_runs(vehicle_key,lock_until) WHERE lock_until>0;
