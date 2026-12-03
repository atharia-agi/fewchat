import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { setKillSwitch } from "../src/killswitch";
import { listAudit } from "../src/audit";
import { sendDraft, type Env } from "../src/setter";
import { startFlow } from "../src/flows";

const T0 = 1_800_000_000_000;

function makeEnv(): Env {
  return {
    DB: makeD1(),
    AI: {} as Ai,
    ANTHROPIC_API_KEY: "k",
    MANYCHAT_API_KEY: "",
    INBOUND_SECRET: "s",
    ADMIN_PASSWORD: "pw",
    REVIEW_PASSWORD: "rpw",
    SKOOL_LINK: "https://example.com/community",
    AUTOPILOT: "true",
    REPLY_DELAY_MIN_S: "2",
    REPLY_DELAY_MAX_S: "5",
    TRANSPORT: "meta",
    META_IG_APP_ID: "100000000000001",
    META_APP_SECRET: "appsecret",
    META_VERIFY_TOKEN: "vt",
  };
}

let calls: string[] = [];
beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      return Response.json({ recipient_id: "990011", message_id: `out-${calls.length}` });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function seedLead(env: Env) {
  await env.DB.prepare(`INSERT INTO leads (subscriber_id, username, first_name, last_inbound_at, created_at) VALUES ('990011', 'lead.handle', 'Sam', ?1, ?1)`).bind(T0).run();
  await db.setSetting(env.DB, "ig_token", "tok");
}

async function seedDraft(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO drafts (subscriber_id, after_message_id, action, bubbles, stage, note, send_after, created_at) VALUES ('990011', 1, 'reply', '["halo kak"]', 'lead', '', NULL, ?1) RETURNING id`,
  )
    .bind(T0)
    .first<{ id: number }>();
  return row!.id;
}

describe("kill switch stops automatic sends", () => {
  it("sendDraft with autopilot on sends nothing while the switch is on, and logs it held", async () => {
    const env = makeEnv();
    await seedLead(env);
    const id = await seedDraft(env);
    await setKillSwitch(env.DB, true);
    const draft = (await db.getDraft(env.DB, id))!;
    await sendDraft(env, draft, T0 + 1000, undefined, { auto: true });
    expect(calls.filter((u) => u.includes("/messages"))).toEqual([]);
    expect((await db.getDraft(env.DB, id))?.status).toBe("failed");
    const audit = await listAudit(env.DB);
    expect(audit).toHaveLength(1);
    expect(audit[0].status).toBe("held");
    expect(audit[0].channel).toBe("autopilot");
  });

  it("sendDraft with autopilot on sends while the switch is off, and logs it sent", async () => {
    const env = makeEnv();
    await seedLead(env);
    const id = await seedDraft(env);
    const draft = (await db.getDraft(env.DB, id))!;
    await sendDraft(env, draft, T0 + 1000, undefined, { auto: true });
    expect(calls.filter((u) => u.includes("/messages"))).toHaveLength(1);
    expect((await db.getDraft(env.DB, id))?.status).toBe("sent");
    const audit = await listAudit(env.DB);
    expect(audit).toHaveLength(1);
    expect(audit[0].status).toBe("sent");
    expect(audit[0].message_id).toBeTruthy();
  });

  it("a hand send from the Inbox still goes out while the switch is on", async () => {
    const env = makeEnv();
    await seedLead(env);
    const id = await seedDraft(env);
    await setKillSwitch(env.DB, true);
    const draft = (await db.getDraft(env.DB, id))!;
    await sendDraft(env, draft, T0 + 1000);
    expect(calls.filter((u) => u.includes("/messages"))).toHaveLength(1);
    expect((await db.getDraft(env.DB, id))?.status).toBe("sent");
  });

  it("startFlow starts nothing while the switch is on", async () => {
    const env = makeEnv();
    await seedLead(env);
    const t = await env.DB.prepare(
      `INSERT INTO triggers (source, keyword, name, dm, enabled, created_at) VALUES ('dm', 'WEB', 'Web', 'hi', 1, ?1) RETURNING id`,
    )
      .bind(T0)
      .first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'trigger', 'trigger', '{}', 0, 0)`).bind(t!.id).run();
    await env.DB.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'm1', 'message', ?2, 380, 0)`)
      .bind(t!.id, JSON.stringify({ bubbles: [{ text: "halo kak, ini auditnya" }], quick_replies: [] }))
      .run();
    await env.DB.prepare(`INSERT INTO flow_edges (trigger_id, from_id, port, to_id) VALUES (?1, 'trigger', 'next', 'm1')`).bind(t!.id).run();
    await setKillSwitch(env.DB, true);
    expect(await startFlow(env, "tok", t!.id, "990011", T0)).toBe(false);
    expect(calls.filter((u) => u.includes("/messages"))).toEqual([]);
    const audit = await listAudit(env.DB);
    expect(audit).toHaveLength(1);
    expect(audit[0].status).toBe("held");
  });
});
