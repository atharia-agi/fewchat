// Antrean kirim di D1 (outbox), pengganti Cloudflare Queue supaya arsitektur
// tetap $0: Worker Free + D1 saja, tanpa Queue, tanpa Durable Object.
// Fast path (src/fastpath.ts) dan cron tick (src/setter.ts) menulis ke sini;
// cron drainOutbox di bawah yang mengirimnya, satu menit sekali.
// Semantik at-least-once: klaim atomik per baris (status + claimed_by) supaya
// dua cron yang tumpang tindih tidak mengirim ganda, dan tidak ada job yang
// hilang diam-diam: gagal 5 kali jadi 'dead' dan tercatat di audit log.

import { logAudit } from "./audit";
import { logError } from "./health";
import { runSendJobs, type Env, type SendJob } from "./setter";

export const OUTBOX_BATCH = 10; // baris due per drain, supaya satu cron tidak kehabisan CPU
export const OUTBOX_MAX_ATTEMPTS = 5; // sesudah ini: dead, bukan retry selamanya
export const OUTBOX_BASE_DELAY_MS = 30_000; // percobaan 1 mundur 30 dtk, lalu 60, 120, 240
export const OUTBOX_MAX_DELAY_MS = 15 * 60_000;

export function outboxBackoffMs(attempts: number, rand: () => number = Math.random): number {
  const base = Math.min(OUTBOX_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1), OUTBOX_MAX_DELAY_MS);
  return Math.round(base + rand() * 10_000); // jitter sampai 10 dtk
}

interface SendRow {
  id: number;
  payload: string;
  attempts: number;
}

// Satu draft, satu baris antrean: INSERT OR IGNORE atas dedupe_key membuat
// fast path dan tick yang sama-sama mengantre draft yang sama tidak ganda.
export async function enqueueSend(env: Env, job: SendJob, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO send_queue (kind, payload, status, attempts, next_at, created_at, dedupe_key)
     VALUES ('send', ?1, 'queued', 0, ?2, ?2, ?3)`,
  )
    .bind(JSON.stringify(job), now, `draft:${job.draft_id}`)
    .run();
}

async function failRow(env: Env, row: SendRow, job: SendJob, now: number, rand: () => number, error: string): Promise<"failed" | "dead"> {
  const attempts = row.attempts + 1;
  if (attempts >= OUTBOX_MAX_ATTEMPTS) {
    await env.DB.prepare(`UPDATE send_queue SET status = 'dead', attempts = ?2, last_error = ?3, claimed_by = NULL WHERE id = ?1`)
      .bind(row.id, attempts, error)
      .run();
    // Dead letter tercatat di audit log, jadi tidak ada kirim yang hilang diam-diam.
    const draft = await env.DB.prepare(`SELECT subscriber_id FROM drafts WHERE id = ?1`).bind(job.draft_id).first<{ subscriber_id: string }>();
    await logAudit(
      env.DB,
      { subscriber_id: draft?.subscriber_id ?? "send_queue", channel: "autopilot", status: "failed", error: `send_queue job ${row.id} (draft ${job.draft_id}) dead after ${attempts} attempts: ${error}` },
      now,
    );
    return "dead";
  }
  await env.DB.prepare(`UPDATE send_queue SET status = 'queued', attempts = ?2, next_at = ?3, last_error = ?4, claimed_by = NULL WHERE id = ?1`)
    .bind(row.id, attempts, now + outboxBackoffMs(attempts, rand), error)
    .run();
  return "failed";
}

// Klaim maksimal OUTBOX_BATCH baris due, kirim tiap baris lewat jalur kirim
// yang sama dengan queue handler dulu (runSendJobs), lalu tandai sent atau
// jadwalkan ulang dengan backoff. Mengembalikan hitungan untuk observasi cron.
export async function drainOutbox(env: Env, now = Date.now(), rand: () => number = Math.random): Promise<{ claimed: number; sent: number; failed: number; dead: number }> {
  const out = { claimed: 0, sent: 0, failed: 0, dead: 0 };
  const claim = crypto.randomUUID();
  // Satu UPDATE atomik: baris yang sudah diklaim tidak diambil drain lain.
  const claimed = await env.DB.prepare(
    `UPDATE send_queue SET status = 'claimed', claimed_by = ?2 WHERE id IN (
       SELECT id FROM send_queue WHERE status = 'queued' AND next_at <= ?1 ORDER BY next_at ASC LIMIT ?3
     )`,
  )
    .bind(now, claim, OUTBOX_BATCH)
    .run();
  if (!claimed.meta.changes) return out;
  const { results: rows } = await env.DB.prepare(`SELECT id, payload, attempts FROM send_queue WHERE claimed_by = ?1 ORDER BY id`)
    .bind(claim)
    .all<SendRow>();
  out.claimed = rows.length;
  for (const row of rows) {
    let job: SendJob;
    try {
      job = JSON.parse(row.payload) as SendJob;
    } catch (e) {
      // Payload rusak tidak bisa dikirim selamanya: matikan langsung, jangan retry.
      out[(await failRow(env, { ...row, attempts: OUTBOX_MAX_ATTEMPTS - 1 }, { draft_id: -1 }, now, rand, `bad payload: ${e}`)) === "dead" ? "dead" : "failed"]++;
      continue;
    }
    try {
      // Gagal kirim menandai draft 'failed'; kembalikan ke 'pending' supaya
      // percobaan ulang ini benar-benar mengirim lagi (runSendJobs hanya
      // memproses draft pending, dan sendDraft sendiri mengklaim draft
      // pending/failed secara atomik, jadi tidak ada kirim ganda).
      await env.DB.prepare(`UPDATE drafts SET status = 'pending' WHERE id = ?1 AND status = 'failed'`).bind(job.draft_id).run();
      await runSendJobs(env, [job], now);
    } catch (e) {
      // runSendJobs menelan gagal kirim sendiri, jadi ini hanya untuk gagal yang tak terduga.
      await logError(env.DB, "send outbox", `draft ${job.draft_id}`, e, now);
    }
    const draft = await env.DB.prepare(`SELECT status FROM drafts WHERE id = ?1`).bind(job.draft_id).first<{ status: string }>();
    if (draft?.status === "failed") {
      // Kirim gagal (mis. Meta menolak): retry dengan backoff, atau dead sesudah 5 kali.
      out[(await failRow(env, row, job, now, rand, "send failed")) === "dead" ? "dead" : "failed"]++;
    } else {
      // sent, expired, superseded, atau masih pending karena pengirim lain
      // yang memilikinya: job ini sudah dikonsumsi, jangan dikirim ulang.
      await env.DB.prepare(`UPDATE send_queue SET status = 'sent', claimed_by = NULL WHERE id = ?1`).bind(row.id).run();
      out.sent++;
    }
  }
  return out;
}
