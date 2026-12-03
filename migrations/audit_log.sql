-- Audit log: one row per automatic reply (src/audit.ts). Written by every send path
-- (comment-to-DM, flow runtime, autopilot drafts, broadcasts, follow-ups) so any DM
-- the automations sent, held, or failed can be traced to its trigger and its result.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,               -- ms
  subscriber_id TEXT NOT NULL,               -- who the reply went to (or would have gone to)
  trigger_id INTEGER,                        -- automation that sent it, when there is one
  channel TEXT NOT NULL,                     -- comment_dm | flow | autopilot | broadcast | follow_up
  message_id TEXT,                           -- messages.id of the sent bubble, when known
  status TEXT NOT NULL,                      -- sent | failed | held
  error TEXT                                 -- failure or hold reason, when there is one
);
CREATE INDEX IF NOT EXISTS audit_log_by_lead ON audit_log (subscriber_id, created_at);
CREATE INDEX IF NOT EXISTS audit_log_by_time ON audit_log (created_at);
