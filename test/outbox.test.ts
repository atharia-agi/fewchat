import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { drainOutbox, enqueueSend, outboxBackoffMs, OUTBOX_BASE_DELAY_MS, OUTBOX_MAX_ATTEMPTS } from "../src/outbox";
import type { Env } from "../src/setter";

const LEAD = "990011";

function makeEnv(): Env {
  return {
    DB: makeD1(),
    ANTHROPIC_API_KEY: "test",
    MANYCHAT_API_KEY: "",
    INBOUND_SECRET: "s",
    ADMIN_PASSWORD: "pw",
    REVIEW_PASSWORD: "rv",
    SKOOL_LINK: "https://webiz.id",
    AUTOPILOT: "true",
    REPLY_DELAY_MIN_S: "2",
    REPLY_DELAY_MAX_S: "5",
    TRANSPORT: "meta",
    TYPING: "false",
    META_IG_APP_ID: "100000000000001",
    META_APP_SECRET: "appsecret",
    META_VERIFY_TOKEN: "vt",
  };
}

const rows = async (env: Env) =>
  (await env.DB.prepare(`SELECT * FROM send_queue ORDER BY id`).all<{ id: number; payload: string; status: string; attempts: number; next_at: number }>()).results;

// Satu draft autopilot yang siap kirim, di dalam jendela 24 jam.
async function seedDraft(env: Env, now: number, bubbles = ["hello"]): Promise<number> {
  await db.setSetting(env.DB, "ig_token", "tok");
  await db.recordInbound(env.DB, { subscriber_id: LEAD, username: "lead1", first_name: "Sam", text: "hey", mid: "m1" }, now);
  const mid = (await env.DB.prepare(`SELECT MAX(id) AS id FROM messages`).first<{ id: number }>())!.id;
  const draft = await env.DB.prepare(
    `INSERT INTO drafts (subscriber_id, after_message_id, action, bubbles, stage, note, send_after, created_at)
     VALUES (?1, ?2, 'reply', ?3, 'lead', '', ?4, ?5) RETURNING *`,
  )
    .bind(LEAD, mid, JSON.stringify(bubbles), now, now)
    .first<db.Draft>();
  return draft!.id;
}

let sends: string[] = [];
let failSends = false;

beforeEach(() => {
  sends = [];
  failSends = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).endsWith("/me/messages")) {
        if (failSends) return new Response("boom", { status: 500 });
        sends.push(`out-${sends.length + 1}`);
        return Response.json({ recipient_id: LEAD, message_id: `out-${sends.length}` });
      }
      return Response.json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("D1 outbox (pengganti Cloudflare Queue)", () => {
  it("enqueue lalu drain: terkirim sekali, dan drain kedua tidak mengirim ulang", async () => {
    const env = makeEnv();
    const now = Date.now();
    const draftId = await seedDraft(env, now);
    await enqueueSend(env, { draft_id: draftId }, now);
    const out = await drainOutbox(env, now);
    expect(out).toEqual({ claimed: 1, sent: 1, failed: 0, dead: 0 });
    expect(sends).toHaveLength(1);
    expect((await rows(env))[0].status).toBe("sent");
    expect((await env.DB.prepare(`SELECT status FROM drafts WHERE id = ?1`).bind(draftId).first<{ status: string }>())?.status).toBe("sent");
    await drainOutbox(env, now);
    expect(sends).toHaveLength(1);
  });

  it("enqueue dua kali untuk draft yang sama: tetap satu baris (dedupe_key)", async () => {
    const env = makeEnv();
    const now = Date.now();
    const draftId = await seedDraft(env, now);
    await enqueueSend(env, { draft_id: draftId, typing_at: now }, now);
    await enqueueSend(env, { draft_id: draftId }, now);
    expect(await rows(env)).toHaveLength(1);
  });

  it("hanya baris due yang diambil, maksimal 10 per drain", async () => {
    const env = makeEnv();
    const now = Date.now();
    for (let i = 0; i < 12; i++) await enqueueSend(env, { draft_id: 100 + i }, now);
    await enqueueSend(env, { draft_id: 200 }, now);
    await env.DB.prepare(`UPDATE send_queue SET next_at = ?2 WHERE payload LIKE '%200%'`).bind(null, now + 60_000).run();
    const out = await drainOutbox(env, now);
    expect(out.claimed).toBe(10);
    expect(out.sent).toBe(10);
    const rest = await rows(env);
    expect(rest.filter((r) => r.status === "queued")).toHaveLength(3); // 2 sisa + 1 belum due
  });

  it("dua drain yang tumpang tindih tidak mengirim ganda", async () => {
    const env = makeEnv();
    const now = Date.now();
    const draftId = await seedDraft(env, now);
    await enqueueSend(env, { draft_id: draftId }, now);
    const [a, b] = await Promise.all([drainOutbox(env, now), drainOutbox(env, now)]);
    expect(a.claimed + b.claimed).toBe(1);
    expect(sends).toHaveLength(1);
    // Baris yang sudah diklaim drain lain tidak diambil.
    await enqueueSend(env, { draft_id: draftId + 1 }, now);
    await env.DB.prepare(`UPDATE send_queue SET status = 'claimed', claimed_by = 'other' WHERE status = 'queued'`).run();
    expect(await drainOutbox(env, now)).toEqual({ claimed: 0, sent: 0, failed: 0, dead: 0 });
    expect(sends).toHaveLength(1);
  });

  it("gagal kirim: retry dengan backoff eksponensial, dead sesudah 5 percobaan dan tercatat di audit log", async () => {
    const env = makeEnv();
    const now = Date.now();
    const draftId = await seedDraft(env, now);
    await enqueueSend(env, { draft_id: draftId }, now);
    failSends = true;
    const zero = () => 0;
    let t = now;
    // Percobaan 1-4: gagal, mundur 30 dtk, 60 dtk, 120 dtk, 240 dtk.
    const waits = [OUTBOX_BASE_DELAY_MS, 60_000, 120_000, 240_000];
    for (let i = 0; i < 4; i++) {
      const out = await drainOutbox(env, t, zero);
      expect(out).toEqual({ claimed: 1, sent: 0, failed: 1, dead: 0 });
      const [row] = await rows(env);
      expect(row.status).toBe("queued");
      expect(row.attempts).toBe(i + 1);
      expect(row.next_at).toBe(t + waits[i]);
      // Belum due: drain tidak mengambilnya.
      expect(await drainOutbox(env, t + waits[i] - 1, zero)).toEqual({ claimed: 0, sent: 0, failed: 0, dead: 0 });
      t += waits[i];
    }
    // Percobaan ke-5: dead, dan ada jejaknya di audit log.
    const out = await drainOutbox(env, t, zero);
    expect(out).toEqual({ claimed: 1, sent: 0, failed: 0, dead: 1 });
    const [row] = await rows(env);
    expect(row.status).toBe("dead");
    expect(row.attempts).toBe(OUTBOX_MAX_ATTEMPTS);
    const audit = await env.DB.prepare(`SELECT * FROM audit_log WHERE error LIKE '%dead%'`).all<{ error: string }>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results[0].error).toContain(`draft ${draftId}`);
    // Dead tidak diambil drain lagi.
    expect(await drainOutbox(env, t + 60_000, zero)).toEqual({ claimed: 0, sent: 0, failed: 0, dead: 0 });
  }, 30_000); // tiap percobaan gagal me-retry 500 dari Meta dengan backoff, jadi tes ini lambat

  it("backoff naik dua kali lipat tiap percobaan, plus jitter", () => {
    expect(outboxBackoffMs(1, () => 0)).toBe(30_000);
    expect(outboxBackoffMs(2, () => 0)).toBe(60_000);
    expect(outboxBackoffMs(3, () => 0)).toBe(120_000);
    expect(outboxBackoffMs(1, () => 1)).toBe(40_000);
    expect(outboxBackoffMs(1, () => 0.5)).toBe(35_000);
  });
});
