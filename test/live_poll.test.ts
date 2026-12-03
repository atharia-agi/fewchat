import { describe, expect, it } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { livePoll } from "../src/dashboard";
import { logAudit } from "../src/audit";
import type { Env } from "../src/setter";

function makeEnv(): Env {
  return {
    DB: makeD1(),
    ANTHROPIC_API_KEY: "test",
    MANYCHAT_API_KEY: "",
    INBOUND_SECRET: "s",
    ADMIN_PASSWORD: "pw",
    REVIEW_PASSWORD: "rv",
    SKOOL_LINK: "https://webiz.id",
    AUTOPILOT: "false",
    REPLY_DELAY_MIN_S: "2",
    REPLY_DELAY_MAX_S: "5",
    TRANSPORT: "meta",
    META_IG_APP_ID: "100000000000001",
    META_APP_SECRET: "appsecret",
    META_VERIFY_TOKEN: "vt",
  };
}

describe("polling inbox /admin/live/poll (pengganti WebSocket LiveHub)", () => {
  it("mengembalikan pesan, draft, dan audit terbaru sejak `since`, terbaru dulu", async () => {
    const env = makeEnv();
    const t = 1_800_000_000_000;
    await db.recordInbound(env.DB, { subscriber_id: "501", username: "sam", first_name: "Sam", text: "hey", mid: "m1" }, t);
    await db.recordInbound(env.DB, { subscriber_id: "501", username: "sam", first_name: "Sam", text: "u there?", mid: "m2" }, t + 1000);
    await env.DB.prepare(
      `INSERT INTO drafts (subscriber_id, after_message_id, action, bubbles, stage, note, send_after, created_at)
       VALUES ('501', 2, 'reply', '["hi"]', 'lead', '', NULL, ?1)`,
    )
      .bind(t + 2000)
      .run();
    await logAudit(env.DB, { subscriber_id: "501", channel: "autopilot", status: "sent" }, t + 3000);

    const all = await livePoll(env, t);
    expect(all.events.map((e) => e.kind)).toEqual(["audit", "draft", "message", "message"]);
    expect(all.events[0]).toMatchObject({ kind: "audit", lead: "501", status: "sent" });
    expect(all.events[2]).toMatchObject({ kind: "message", lead: "501" });

    const afterFirst = await livePoll(env, t + 1500);
    expect(afterFirst.events.map((e) => e.kind)).toEqual(["audit", "draft"]);
    expect(afterFirst.events.every((e) => e.at >= t + 1500)).toBe(true);

    const none = await livePoll(env, t + 999_000);
    expect(none.events).toEqual([]);
  });

  it("dibatasi 50 baris", async () => {
    const env = makeEnv();
    const t = 1_800_000_000_000;
    for (let i = 0; i < 60; i++) {
      await db.recordInbound(env.DB, { subscriber_id: "501", username: "sam", first_name: "Sam", text: `m${i}`, mid: `m-${i}` }, t + i);
    }
    const { events } = await livePoll(env, t);
    expect(events).toHaveLength(50);
    expect(events[0].at).toBe(t + 59);
  });
});
