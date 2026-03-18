-- bunrun: Logic-as-Data Orchestrator
-- Schema for versioned, hot-swappable server actions stored as JS bundles.

CREATE TABLE IF NOT EXISTS server_actions (
  action_id   TEXT    NOT NULL,
  version_id  TEXT    NOT NULL,
  js_bundle   BLOB    NOT NULL,
  is_active   INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),

  PRIMARY KEY (action_id, version_id)
);

-- Partial unique index: enforces exactly one active version per action_id.
-- SQLite evaluates the WHERE clause at write-time, so any INSERT/UPDATE that
-- would create a second is_active=1 row for the same action_id is rejected.
CREATE UNIQUE INDEX IF NOT EXISTS idx_active_action
  ON server_actions (action_id)
  WHERE is_active = 1;
