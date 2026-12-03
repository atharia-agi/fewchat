import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { backoffMs, isGetLike, isRetryableMetaError } from "../src/retry";
import { graph, hmacHex, recentMedia, sendText, useMetaState } from "../src/meta";
import { drainComments, handleComment, tellRefused } from "../src/comments";
import { getReconcileSummary, listDeadLetters, reconcileComments } from "../src/reconcile";
import { runBroadcasts } from "../src/broadcast";
import { resumeInbound, runDueFlows } from "../src/flows";
import { setKillSwitch } from "../src/killswitch";
import { listAudit } from "../src/audit";
import { contactsExport } from "../src/contacts";
import worker from "../src/index";
import type { Env } from "../src/setter";
import type { Role } from "../src/admin";

const ME = "17840000000000001";
const MIN = 60_000;
const T = 1_800_000_000_000;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function makeEnv(over: Partial<Env> = {}): Env {
  return {
    DB: makeD1(),
    AI: {} as Ai,
    ANTHROPIC_API_KEY: "k",
    MANYCHAT_API_KEY: "",
    INBOUND_SECRET: "s",
    ADMIN_PASSWORD: "pw",
    REVIEW_PASSWORD: "rpw",
    SKOOL_LINK: "https://www.skool.com/your-community/about",
    AUTOPILOT: "true",
    REPLY_DELAY_MIN_S: "2",
    REPLY_DELAY_MAX_S: "5",
    TRANSPORT: "meta",
    META_IG_APP_ID: "100000000000001",
    META_APP_SECRET: "appsecret",
    META_VERIFY_TOKEN: "vt",
    ...over,
  } as Env;
}

type Call = { url: string; body: any; method: string };
let calls: Call[] = [];
let fail500 = 0;
let throwNext = 0;
let fail429 = false;

beforeEach(() => {
  calls = [];
  fail500 = 0;
  throwNext = 0;
  fail429 = false;
  useMetaState(null, null, null);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      let body: any = null;
      try {
        body = init?.body ? JSON.parse(String(init.body)) : null;
      } catch {
        body = String(init?.body); // ntfy alert bodies are plain text, not JSON
      }
      calls.push({ url, body, method: init?.method ?? "GET" });
      if (throwNext > 0) {
        throwNext--;
        throw new TypeError("fetch failed");
      }
      if (url.includes("ntfy.sh")) return new Response("ok");
      if (fail429) return Response.json({ error: { message: "Application request limit reached", code: 4 } }, { status: 429 });
      if (fail500 > 0) {
        fail500--;
        return Response.json({ error: { message: "boom", code: 1 } }, { status: 500 });
      }
      if (url.endsWith("/me/messages")) return Response.json({ recipient_id: body?.recipient?.comment_id ? "lead-x" : body?.recipient?.id, message_id: `out-${calls.length}` });
      if (url.includes("/comments?")) return Response.json({ data: [] });
      return Response.json({ data: [] });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function seedTrigger(env: Env, keyword = "WEB", mediaId: string | null = "reel1") {
  const t = await env.DB.prepare(
    `INSERT INTO triggers (source, keyword, dm, media_id, enabled, created_at) VALUES ('comment', ?1, 'here you go', ?2, 1, ?3) RETURNING id`,
  )
    .bind(keyword, mediaId, 1)
    .first<{ id: number }>();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'trigger', 'trigger', '{}', 0, 0)`).bind(t!.id),
    env.DB.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'm1', 'message', ?2, 1, 0)`).bind(
      t!.id,
      JSON.stringify({ bubbles: [{ text: "here you go", buttons: [] }], quick_replies: [] }),
    ),
    env.DB.prepare(`INSERT INTO flow_edges (trigger_id, from_id, port, to_id) VALUES (?1, 'trigger', 'next', 'm1')`).bind(t!.id),
  ]);
  return t!.id;
}

const comment = (id: string, text = "WEB", lead = `lead-${id}`) => ({ comment_id: id, lead_id: lead, username: "u", media_id: "reel1", text });
const privateReplies = () => calls.filter((c) => c.url.endsWith("/me/messages") && c.body?.recipient?.comment_id);

describe("retry helpers", () => {
  it("backoff grows exponentially with jitter and caps", () => {
    expect(backoffMs(0, () => 0.5)).toBe(375);
    expect(backoffMs(1, () => 0.5)).toBe(750);
    expect(backoffMs(2, () => 0.5)).toBe(1500);
    expect(backoffMs(10, () => 1)).toBe(8000);
    expect(backoffMs(0, () => 0)).toBe(250);
    expect(backoffMs(0, () => 1)).toBe(500);
  });

  it("only transient failures are retryable, never a rate limit or a plain error", () => {
    const timeout = new Error("The operation timed out");
    timeout.name = "TimeoutError";
    expect(isRetryableMetaError(timeout)).toBe(true);
    expect(isRetryableMetaError(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryableMetaError(new Error("instagram 429 code 4: Application request limit reached"))).toBe(false);
    expect(isRetryableMetaError(new Error("The comment was deleted"))).toBe(false);
    expect(isGetLike(undefined)).toBe(true);
    expect(isGetLike({ method: "POST" })).toBe(false);
  });
});

describe("graph() retries safe failures only", () => {
  it("a GET retried after network errors and 5xx answers, then succeeds", async () => {
    throwNext = 1;
    fail500 = 1;
    const media = await recentMedia("tok", 5);
    expect(media).toEqual([]);
    expect(calls.filter((c) => c.url.includes("/me/media"))).toHaveLength(3);
  });

  it("a POST retried after a 5xx answer (Meta refused it, nothing was sent)", async () => {
    fail500 = 1;
    expect(await sendText("tok", "990011", "halo")).toBe("out-2");
    expect(calls.filter((c) => c.url.endsWith("/me/messages"))).toHaveLength(2);
  });

  it("a POST that throws is never retried: its outcome is unknown", async () => {
    throwNext = 1;
    await expect(sendText("tok", "990011", "halo")).rejects.toThrow("fetch failed");
    expect(calls.filter((c) => c.url.endsWith("/me/messages"))).toHaveLength(1);
  });

  it("a deterministic 5xx the caller answers by changing the request is never retried", async () => {
    // sync.ts steps the page size down on this one; retrying the identical
    // request would only burn the budget and delay the step-down.
    vi.mocked(fetch).mockImplementationOnce(async (url: string | URL | Request) => {
      calls.push({ url: String(url), body: null, method: "GET" });
      return Response.json({ error: { message: "Please reduce the amount of data you're asking for, then retry your request", code: 1 } }, { status: 500 });
    });
    await expect(recentMedia("tok", 5)).rejects.toThrow(/reduce the amount of data/);
    expect(calls.filter((c) => c.url.includes("/me/media"))).toHaveLength(1);
  });

  it("a rate limit is never retried: the hold waits it out instead", async () => {
    fail429 = true;
    await expect(graph("/me/media?fields=id", { headers: { Authorization: "Bearer tok" } })).rejects.toThrow("429");
    expect(calls.filter((c) => c.url.includes("/me/media"))).toHaveLength(1);
  });
});

describe("kill switch now covers every automatic send", () => {
  async function seedBroadcast(env: Env) {
    const a = await seedTrigger(env, "WEB", null);
    // A second automation is the broadcast itself; the lead ran A but not B.
    const b = await env.DB.prepare(
      `INSERT INTO triggers (source, keyword, dm, enabled, created_at) VALUES ('dm', 'BUNDLE', 'bundle', 1, ?1) RETURNING id`,
    )
      .bind(1)
      .first<{ id: number }>();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'trigger', 'trigger', '{}', 0, 0)`).bind(b!.id),
      env.DB.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'm1', 'message', ?2, 1, 0)`).bind(
        b!.id,
        JSON.stringify({ bubbles: [{ text: "bundle info", buttons: [] }], quick_replies: [] }),
      ),
      env.DB.prepare(`INSERT INTO flow_edges (trigger_id, from_id, port, to_id) VALUES (?1, 'trigger', 'next', 'm1')`).bind(b!.id),
    ]);
    await env.DB.prepare(`INSERT INTO leads (subscriber_id, username, status, last_inbound_at, created_at) VALUES ('990011', 'lead.handle', 'active', ?1, ?1)`).bind(T).run();
    await env.DB.prepare(`INSERT INTO flow_starts (trigger_id, subscriber_id, status, created_at, via) VALUES (?1, '990011', 'sent', ?2, 'main')`).bind(a, T).run();
    await db.setSetting(env.DB, "ig_token", "tok");
    await db.setSetting(env.DB, `broadcast:${b!.id}`, JSON.stringify({ from: [a], per_min: 5, cap: 10, status: "running" }));
    return b!.id;
  }

  it("broadcasts send nothing while the switch is on, and send once it is off", async () => {
    const env = makeEnv();
    const id = await seedBroadcast(env);
    await setKillSwitch(env.DB, true);
    await runBroadcasts(env, T);
    expect(await env.DB.prepare(`SELECT 1 FROM flow_starts WHERE trigger_id = ?1`).bind(id).first()).toBeNull();
    expect(calls.filter((c) => c.url.endsWith("/me/messages"))).toEqual([]);
    await setKillSwitch(env.DB, false);
    await runBroadcasts(env, T);
    expect(await env.DB.prepare(`SELECT 1 FROM flow_starts WHERE trigger_id = ?1`).bind(id).first()).not.toBeNull();
    expect(calls.filter((c) => c.url.endsWith("/me/messages"))).toHaveLength(1);
  });

  it("parked flow runs and pending inbound DMs wait out the switch instead of sending", async () => {
    const env = makeEnv();
    const t = await seedTrigger(env, "WEB", null);
    await db.setSetting(env.DB, "ig_token", "tok");
    await env.DB.prepare(`INSERT INTO leads (subscriber_id, username, status, last_inbound_at, created_at) VALUES ('990011', 'lead.handle', 'active', ?1, ?1)`).bind(T).run();
    await env.DB.prepare(
      `INSERT INTO flow_runs (trigger_id, subscriber_id, after_position, node_id, after_msg_id, run_at, created_at) VALUES (?1, '990011', 0, 'trigger', 999, ?2, ?2)`,
    )
      .bind(t, T - 1000)
      .run();
    await env.DB.prepare(
      `INSERT INTO messages (subscriber_id, role, text, created_at, mid, flow_pending) VALUES ('990011', 'lead', 'WEB', ?1, 'm1', ?2)`,
    )
      .bind(T - 200_000, JSON.stringify({ at: T - 200_000, text: "WEB", isNew: false }))
      .run();
    await setKillSwitch(env.DB, true);
    await runDueFlows(env, T);
    await resumeInbound(env, T);
    expect((await env.DB.prepare(`SELECT status FROM flow_runs WHERE trigger_id = ?1`).bind(t).first<{ status: string }>())?.status).toBe("scheduled");
    expect((await env.DB.prepare(`SELECT flow_pending FROM messages WHERE mid = 'm1'`).first<{ flow_pending: string }>())?.flow_pending).not.toBeNull();
    expect(calls.filter((c) => c.url.endsWith("/me/messages"))).toEqual([]);
    await setKillSwitch(env.DB, false);
    await runDueFlows(env, T);
    await resumeInbound(env, T);
    expect(calls.filter((c) => c.url.endsWith("/me/messages")).length).toBeGreaterThan(0);
  });
});

describe("kill switch holds a comment DM as queued, not repeat", () => {
  it("the comment waits and is sent once the switch is off", async () => {
    const env = makeEnv();
    await seedTrigger(env);
    await db.setSetting(env.DB, "ig_token", "tok");
    await setKillSwitch(env.DB, true);
    await handleComment(env.DB, "tok", env.SKOOL_LINK, comment("c1"), T);
    expect((await env.DB.prepare(`SELECT status FROM comments WHERE comment_id = 'c1'`).first<{ status: string }>())?.status).toBe("queued");
    const audit = await listAudit(env.DB);
    expect(audit).toHaveLength(1);
    expect(audit[0].status).toBe("held");
    expect(audit[0].channel).toBe("comment_dm");
    await setKillSwitch(env.DB, false);
    expect(await drainComments(env.DB, "tok", env.SKOOL_LINK, T + 11 * MIN)).toBe(1);
    expect((await env.DB.prepare(`SELECT status FROM comments WHERE comment_id = 'c1'`).first<{ status: string }>())?.status).toBe("sent");
  });
});

describe("one broken comment never stops the queue", () => {
  it("drain continues past a comment whose read throws", async () => {
    const env = makeEnv();
    const t = await seedTrigger(env);
    await db.setSetting(env.DB, "ig_token", "tok");
    for (const id of ["c1", "c2"]) {
      await env.DB.prepare(
        `INSERT INTO comments (comment_id, subscriber_id, username, media_id, text, status, trigger_id, created_at, retry_at) VALUES (?1, ?2, 'u', 'reel1', 'WEB', 'queued', ?3, ?4, ?4)`,
      )
        .bind(id, `lead-${id}`, t, T - MIN)
        .run();
    }
    const origPrepare = env.DB.prepare.bind(env.DB);
    let threw = false;
    env.DB.prepare = ((sql: string) => {
      if (!threw && sql.includes("comment_id != ?3")) {
        threw = true;
        throw new Error("boom");
      }
      return origPrepare(sql);
    }) as D1Database["prepare"];
    expect(await drainComments(env.DB, "tok", env.SKOOL_LINK, T)).toBe(2);
    env.DB.prepare = origPrepare;
    expect(privateReplies().map((c) => c.body.recipient.comment_id)).toEqual(["c2"]);
    expect((await env.DB.prepare(`SELECT status FROM comments WHERE comment_id = 'c1'`).first<{ status: string }>())?.status).toBe("queued");
    expect((await env.DB.prepare(`SELECT status FROM comments WHERE comment_id = 'c2'`).first<{ status: string }>())?.status).toBe("sent");
  });

  it("a webhook batch with two comments answers both", async () => {
    const env = makeEnv();
    await seedTrigger(env);
    await db.setSetting(env.DB, "ig_token", "tok");
    const payload = {
      object: "instagram",
      entry: [
        {
          id: ME,
          changes: [
            { field: "comments", value: { id: "c1", text: "WEB", from: { id: "lead-1", username: "a" }, media: { id: "reel1" } } },
            { field: "comments", value: { id: "c2", text: "WEB", from: { id: "lead-2", username: "b" }, media: { id: "reel1" } } },
          ],
        },
      ],
    };
    const body = JSON.stringify(payload);
    const req = new Request("https://x/meta", { method: "POST", body, headers: { "X-Hub-Signature-256": `sha256=${await hmacHex("appsecret", body)}` } });
    expect((await worker.fetch(req, env, ctx)).status).toBe(200);
    expect(privateReplies().map((c) => c.body.recipient.comment_id).sort()).toEqual(["c1", "c2"]);
  });
});

describe("public replies are audit-logged", () => {
  it("tellRefused logs each public reply as sent", async () => {
    const env = makeEnv();
    await seedTrigger(env);
    await env.DB.prepare(`UPDATE triggers SET public_reply = 'gotchu, sent'`).run();
    await db.setSetting(env.DB, "ig_token", "tok");
    fail500 = 0;
    // Refuse the DM with the too-many-conversations error, then tell them to DM the keyword.
    const origFetch = fetch;
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ url, body, method: init?.method ?? "GET" });
        if (url.endsWith("/me/messages") && n++ === 0) {
          return Response.json({ error: { message: "The thread owner has archived or deleted this conversation, or the thread does not exist.", code: 100 } }, { status: 400 });
        }
        return Response.json({ recipient_id: "lead-x", message_id: `out-${calls.length}` });
      }),
    );
    try {
      await handleComment(env.DB, "tok", env.SKOOL_LINK, comment("c1"), T);
      expect(await tellRefused(env.DB, "tok", T + MIN)).toBe(1);
    } finally {
      vi.stubGlobal("fetch", origFetch as never);
    }
    const audit = await listAudit(env.DB);
    expect(audit.some((r) => r.channel === "public_reply" && r.status === "sent")).toBe(true);
  });
});

describe("daily reconciliation", () => {
  it("rescues a comment filed ignored before its automation existed", async () => {
    const env = makeEnv();
    await seedTrigger(env);
    await db.setSetting(env.DB, "ig_token", "tok");
    await env.DB.prepare(
      `INSERT INTO comments (comment_id, subscriber_id, username, media_id, text, status, created_at) VALUES ('c-old', 'lead-old', 'u', 'reel1', 'WEB please', 'ignored', ?1)`,
    )
      .bind(T - 60 * MIN)
      .run();
    const summary = await reconcileComments(env, T, true);
    expect(summary?.rescued).toBe(1);
    expect(summary?.rescuedIds).toEqual(["c-old"]);
    expect((await env.DB.prepare(`SELECT status FROM comments WHERE comment_id = 'c-old'`).first<{ status: string }>())?.status).toBe("sent");
    expect(privateReplies().map((c) => c.body.recipient.comment_id)).toEqual(["c-old"]);
    // Same UTC day: it does not run twice.
    expect(await reconcileComments(env, T + 1000)).toBeNull();
    expect(await getReconcileSummary(env.DB)).toMatchObject({ day: summary!.day, rescued: 1 });
  });

  it("counts the backlog, lists dead letters, and alerts the phone", async () => {
    const env = makeEnv({ ALERT_TOPIC: "test-topic" } as Partial<Env>);
    await db.setSetting(env.DB, "ig_token", "tok");
    await env.DB.prepare(
      `INSERT INTO comments (comment_id, subscriber_id, text, status, created_at, error) VALUES ('c-fail', 'lead-1', 'WEB', 'failed', ?1, 'boom')`,
    )
      .bind(T - 60 * MIN)
      .run();
    await env.DB.prepare(`INSERT INTO comments (comment_id, subscriber_id, text, status, created_at) VALUES ('c-exp', 'lead-2', 'WEB', 'expired', ?1)`).bind(T - 60 * MIN).run();
    const summary = await reconcileComments(env, T, true);
    expect(summary?.counts24h.failed).toBe(1);
    expect(summary?.counts24h.expired).toBe(1);
    expect(summary?.problems).toHaveLength(2);
    expect(calls.some((c) => c.url.includes("ntfy.sh/test-topic"))).toBe(true);
    expect((await listDeadLetters(env.DB)).map((d) => d.comment_id).sort()).toEqual(["c-exp", "c-fail"]);
  });

  it("with nothing wrong, no alert goes out", async () => {
    const env = makeEnv({ ALERT_TOPIC: "test-topic" } as Partial<Env>);
    await db.setSetting(env.DB, "ig_token", "tok");
    const summary = await reconcileComments(env, T, true);
    expect(summary?.problems).toEqual([]);
    expect(calls.some((c) => c.url.includes("ntfy.sh"))).toBe(false);
  });
});

describe("contacts CSV export", () => {
  it("returns one row per lead with stage, status, and tags", async () => {
    const env = makeEnv();
    await env.DB.prepare(`INSERT INTO leads (subscriber_id, username, first_name, stage, status, created_at, last_inbound_at) VALUES ('1', 'ana', 'Ana', 'warm', 'active', ?1, ?1)`).bind(T).run();
    await env.DB.prepare(`INSERT INTO leads (subscriber_id, username, first_name, stage, status, created_at, last_inbound_at) VALUES ('2', 'bo, "the"', 'Bo', 'opener', 'paused', ?1, ?1)`).bind(T).run();
    await env.DB.prepare(`INSERT INTO lead_tags (subscriber_id, tag, created_at) VALUES ('1', 'warm', ?1)`).bind(T).run();
    const res = await contactsExport(env, "admin" as Role);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    const text = await res.text();
    expect(text.split("\r\n")[0]).toBe("subscriber_id,username,first_name,stage,status,tags,created_at,last_inbound_at,messages");
    expect(text).toContain("1,ana,Ana,warm,active,warm,");
    expect(text).toContain('"bo, ""the"""');
  });
});
