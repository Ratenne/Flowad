CREATE TABLE IF NOT EXISTS active_relays (
  vin TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  course_name TEXT NOT NULL,
  stops_json TEXT NOT NULL,
  current_order INTEGER NOT NULL,
  sent_orders_json TEXT NOT NULL,
  completed_orders_json TEXT NOT NULL,
  auto_relay_enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  last_result_json TEXT,
  arrival_streak INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_active_relays_status ON active_relays(status, updated_at);
