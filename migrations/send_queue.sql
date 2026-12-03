-- Outbox antrean kirim di D1 (arsitektur $0: menggantikan Cloudflare Queue).
-- Satu baris per kirim autopilot: fast path dan cron tick menulis ke sini,
-- cron drainOutbox (src/outbox.ts) yang mengirimnya. dedupe_key membuat satu
-- draft hanya punya satu baris antrean, jadi kirim ganda dari dua jalur
-- tidak mungkin. status: queued | claimed | sent | dead.
CREATE TABLE IF NOT EXISTS send_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                        -- 'send' (satu-satunya jenis saat ini)
  payload TEXT NOT NULL,                     -- JSON SendJob: { draft_id, typing_at? }
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,                  -- ms; baru diambil drain bila sudah lewat
  created_at INTEGER NOT NULL,               -- ms
  claimed_by TEXT,                           -- token klaim drain yang sedang memproses baris ini
  last_error TEXT,                           -- kegagalan terakhir, untuk diagnosis
  dedupe_key TEXT UNIQUE                     -- 'draft:<id>': satu draft, satu baris antrean
);
CREATE INDEX IF NOT EXISTS send_queue_due ON send_queue (status, next_at);
CREATE INDEX IF NOT EXISTS send_queue_claim ON send_queue (claimed_by);
