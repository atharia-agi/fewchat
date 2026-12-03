// Kill switch: one D1 setting that stops every automatic outbound message.
//
// Setting `kill_switch` is "1" (on) or "0" (off, the default). Every automatic send
// path checks it first: comment-to-DM, flow runtime, autopilot drafts, broadcasts,
// follow-ups, and the public fallback replies. Human replies from the Inbox are
// not automatic and are not blocked. Nothing is queued while it is on: a draft or
// flow stopped by the switch is recorded in the audit log as held, never sent later
// on its own. Flip it back off and automations resume from new triggers.

import { getSetting, setSetting } from "./db";

export const KILL_SWITCH_KEY = "kill_switch";

export async function isKillSwitchOn(db: D1Database): Promise<boolean> {
  return (await getSetting(db, KILL_SWITCH_KEY)) === "1";
}

export async function setKillSwitch(db: D1Database, on: boolean): Promise<void> {
  await setSetting(db, KILL_SWITCH_KEY, on ? "1" : "0");
}
