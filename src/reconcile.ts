// Daily reconciliation: no keyword comment goes without a DM, silently.
//
// FLOW-MAP Flow 1, syarat keras 1: every keyword comment ends in either a DM
// sent or a backlog entry a human reviews the same day. The webhook + the
// comment backfill (src/comment_sync.ts) catch comments as they arrive, but
// three holes stay open and this closes them once a day:
//
//   1. A comment filed 'ignored' because its automation did not exist yet
//      (the trigger was published after the comment arrived). It is matched
//      again against the live triggers and rescued while the 7-day private
//      reply window is still open.
//   2. Matched comments that never got their DM: still 'queued' after hours,
//      'failed' after all 12 tries, or 'expired' past the 7-day window.
//      Those are counted and, when any exist, reported to the owner's phone.
//   3. A summary is saved (setting `reconcile_last`) and shown on the audit
//      page, so the state of the backlog is visible without reading D1.
//
// Runs at most once per UTC day, from the every-minute cron. While Meta's
// rate limit holds it does nothing and tries again next minute, so a held
// day is not marked as done.

import { alert, logError } from "./health";
import { findTrigger, matchComment } from "./comments";
import * as db from "./db";
import { metaHeld } from "./meta";
import { getToken } from "./tokens";
import type { Env } from "./setter";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const STALE_QUEUED_MS = 6 * 60 * 60 * 1000; // queued this long with no DM is a backlog, not a wait
const RESCUE_SCAN = 50; // ignored comments re-checked per run, oldest first
const RESCUE_SENDS = 20; // rescued DMs per run, so a late trigger never bursts

export const RECONCILE_DAY_KEY = "reconcile_last_day";
export const RECONCILE_LAST_KEY = "reconcile_last";

export interface ReconcileCounts {
  sent: number;
  queued: number;
  failed: number;
  expired: number;
  ignored: number;
  repeat: number;
  queuedOld: number; // matched, waiting more than 6 hours
}

export interface ReconcileSummary {
  at: number;
  day: string;
  counts24h: ReconcileCounts;
  rescued: number;
  rescuedIds: string[];
  skippedNoToken: boolean;
  problems: string[];
}

const zeroCounts = (): ReconcileCounts => ({ sent: 0, queued: 0, failed: 0, expired: 0, ignored: 0, repeat: 0, queuedOld: 0 });

export async function getReconcileSummary(d1: D1Database): Promise<ReconcileSummary | null> {
  try {
    return JSON.parse((await db.getSetting(d1, RECONCILE_LAST_KEY)) ?? "null") as ReconcileSummary | null;
  } catch {
    return null;
  }
}

// Comments that got no DM and never will without a human: failed after every
// retry, or expired past the 7-day private-reply window. Newest first.
export interface DeadLetter {
  comment_id: string;
  subscriber_id: string;
  username: string | null;
  text: string;
  status: string;
  error: string | null;
  created_at: number;
}

export async function listDeadLetters(d1: D1Database, limit = 20): Promise<DeadLetter[]> {
  const { results } = await d1
    .prepare(
      `SELECT comment_id, subscriber_id, username, text, status, error, created_at FROM comments
       WHERE status IN ('failed', 'expired') AND created_at > ?1 ORDER BY created_at DESC LIMIT ?2`,
    )
    .bind(Date.now() - WEEK_MS, limit)
    .all<DeadLetter>();
  return results;
}

export async function reconcileComments(env: Env, now: number, force = false): Promise<ReconcileSummary | null> {
  const day = new Date(now).toISOString().slice(0, 10);
  if (!force && (await db.getSetting(env.DB, RECONCILE_DAY_KEY)) === day) return null; // already ran today
  if (metaHeld(now)) return null; // Meta's rate limit: try again next minute, do not mark the day done

  const since24h = now - DAY_MS;
  const { results: byStatus } = await env.DB.prepare(
    `SELECT status, COUNT(*) n FROM comments WHERE created_at > ?1 GROUP BY status`,
  )
    .bind(since24h)
    .all<{ status: string; n: number }>();
  const counts = zeroCounts();
  for (const r of byStatus) if (r.status in counts) counts[r.status as keyof ReconcileCounts] = r.n;
  counts.queuedOld =
    (
      await env.DB.prepare(
        `SELECT COUNT(*) n FROM comments WHERE status = 'queued' AND created_at > ?1 AND created_at < ?2`,
      )
        .bind(now - WEEK_MS, now - STALE_QUEUED_MS)
        .first<{ n: number }>()
    )?.n ?? 0;

  // Rescue pass: comments filed 'ignored' before their automation existed.
  // Only while a token is available; without one every send would fail and
  // the comment would be filed 'failed' instead of staying rescuable.
  const token = await getToken(env.DB, "ig_token", env.TOKEN_ENCRYPTION_KEY);
  const rescuedIds: string[] = [];
  let skippedNoToken = false;
  if (!token) {
    skippedNoToken = true;
  } else {
    const { results: ignored } = await env.DB.prepare(
      `SELECT comment_id, subscriber_id, username, media_id, text, created_at FROM comments
       WHERE status = 'ignored' AND created_at > ?1 ORDER BY created_at ASC LIMIT ?2`,
    )
      .bind(now - WEEK_MS, RESCUE_SCAN)
      .all<{ comment_id: string; subscriber_id: string; username: string | null; media_id: string | null; text: string; created_at: number }>();
    for (const c of ignored) {
      if (rescuedIds.length >= RESCUE_SENDS) break;
      try {
        const trigger = await findTrigger(env.DB, { comment_id: c.comment_id, lead_id: c.subscriber_id, username: c.username, media_id: c.media_id, text: c.text });
        if (!trigger) continue;
        // Back to 'new' so matchComment treats it like a fresh comment: the
        // budget check, the one-DM-per-person rule, and the retry queue all apply.
        await env.DB.prepare(`UPDATE comments SET status = 'new' WHERE comment_id = ?1 AND status = 'ignored'`).bind(c.comment_id).run();
        await matchComment(env.DB, token, env.SKOOL_LINK, { comment_id: c.comment_id, lead_id: c.subscriber_id, username: c.username, media_id: c.media_id, text: c.text }, now);
        const after = await env.DB.prepare(`SELECT status FROM comments WHERE comment_id = ?1`).bind(c.comment_id).first<{ status: string }>();
        if (after && after.status !== "ignored") rescuedIds.push(c.comment_id);
      } catch (e) {
        await logError(env.DB, "reconcile", c.comment_id, e, now);
      }
    }
  }

  const problems: string[] = [];
  if (counts.failed > 0) problems.push(`${counts.failed} keyword comment(s) failed every retry in the last 24h (see dead letters below)`);
  if (counts.expired > 0) problems.push(`${counts.expired} keyword comment(s) expired past the 7-day reply window in the last 24h`);
  if (counts.queuedOld > 0) problems.push(`${counts.queuedOld} keyword comment(s) waiting more than 6 hours for their DM`);
  if (skippedNoToken) problems.push("rescue pass skipped: Instagram is not connected, so ignored comments could not be re-checked");

  const summary: ReconcileSummary = { at: now, day, counts24h: counts, rescued: rescuedIds.length, rescuedIds, skippedNoToken, problems };
  await db.setSetting(env.DB, RECONCILE_LAST_KEY, JSON.stringify(summary));
  await db.setSetting(env.DB, RECONCILE_DAY_KEY, day);
  if (problems.length) {
    await alert(
      env,
      "reconcile",
      "comment backlog needs a human",
      [`Daily comment check (${day}):`, ...problems, rescuedIds.length ? `${rescuedIds.length} late comment(s) rescued and answered.` : ""]
        .filter(Boolean)
        .join("\n"),
      now,
      DAY_MS,
    );
  }
  return summary;
}
