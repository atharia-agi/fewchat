// Audit log: one row per automatic reply, so any DM the automations sent (or held,
// or failed) can be traced back to its trigger and its result. Table audit_log is
// created by migrations/audit_log.sql. Logging never breaks a send: a failed insert
// is swallowed and reported on the console only.

export type AuditChannel = "comment_dm" | "flow" | "autopilot" | "broadcast" | "follow_up" | "public_reply";
export type AuditStatus = "sent" | "failed" | "held";

export interface AuditEntry {
  subscriber_id: string;
  trigger_id?: number | null;
  channel: AuditChannel;
  message_id?: string | null;
  status: AuditStatus;
  error?: string | null;
}

export async function logAudit(db: D1Database, e: AuditEntry, now = Date.now()): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_log (created_at, subscriber_id, trigger_id, channel, message_id, status, error)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    )
    .bind(now, e.subscriber_id, e.trigger_id ?? null, e.channel, e.message_id ?? null, e.status, e.error ?? null)
    .run()
    .catch((err) => console.error("audit_log insert:", err));
}

export interface AuditRow {
  id: number;
  created_at: number;
  subscriber_id: string;
  trigger_id: number | null;
  channel: string;
  message_id: string | null;
  status: string;
  error: string | null;
}

export async function listAudit(db: D1Database, limit = 100): Promise<AuditRow[]> {
  const { results } = await db.prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ?1`).bind(limit).all<AuditRow>();
  return results;
}
