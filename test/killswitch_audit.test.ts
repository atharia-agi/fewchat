import { describe, expect, it } from "vitest";
import { makeD1 } from "./d1shim";
import { isKillSwitchOn, setKillSwitch } from "../src/killswitch";
import { listAudit, logAudit } from "../src/audit";

describe("kill switch", () => {
  it("is off by default, flips on and off", async () => {
    const db = makeD1();
    expect(await isKillSwitchOn(db)).toBe(false);
    await setKillSwitch(db, true);
    expect(await isKillSwitchOn(db)).toBe(true);
    await setKillSwitch(db, false);
    expect(await isKillSwitchOn(db)).toBe(false);
  });
});

describe("audit log", () => {
  it("records one row per automatic reply, newest first", async () => {
    const db = makeD1();
    await logAudit(db, { subscriber_id: "111", trigger_id: 3, channel: "flow", message_id: "m1", status: "sent" }, 1000);
    await logAudit(db, { subscriber_id: "222", channel: "autopilot", status: "held", error: "kill switch on" }, 2000);
    await logAudit(db, { subscriber_id: "111", trigger_id: 3, channel: "comment_dm", status: "failed", error: "instagram 429" }, 3000);
    const rows = await listAudit(db);
    expect(rows.map((r) => r.status)).toEqual(["failed", "held", "sent"]);
    expect(rows[0].subscriber_id).toBe("111");
    expect(rows[0].channel).toBe("comment_dm");
    expect(rows[1].error).toBe("kill switch on");
    expect(rows[2].message_id).toBe("m1");
  });
});
