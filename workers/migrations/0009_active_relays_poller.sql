ALTER TABLE active_relays ADD COLUMN next_poll_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE active_relays ADD COLUMN consecutive_errors INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_active_relays_poll
  ON active_relays(status, auto_relay_enabled, next_poll_at);
