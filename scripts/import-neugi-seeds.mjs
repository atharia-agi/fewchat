#!/usr/bin/env node
// Import the NeuGI seed automations (seeds/neugi-automations.json) as DRAFTS through the
// console's own endpoints, the same way scripts/fc.mjs does: create from the blank
// template, save the seed graph as a draft, rename it. Nothing here publishes or
// switches anything on: every seed stays OFF until a human fills its [isi]
// placeholders, binds its post id, and publishes it from the editor.
//
//   node scripts/import-neugi-seeds.mjs [seeds/neugi-automations.json]
//
// Needs ADMIN_PASSWORD in .env and the Worker's address in src/brand.ts (ORIGIN) or
// FEWCHAT_URL in .env, same as fc.mjs. Run it against the test install first.
import { readFileSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const readFileOr = (f) => { try { return readFileSync(root + f, "utf8"); } catch { return ""; } };
const env = { ...Object.fromEntries(readFileOr(".env").split("\n").map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].replace(/^[\"']|[\"']$/g, "")])), ...process.env };
const BASE = (env.FEWCHAT_URL ?? readFileOr("src/brand.ts").match(/ORIGIN\s*=\s*"([^"]+)"/)?.[1] ?? "").replace(/\/$/, "");
const die = (msg) => (console.error(msg), process.exit(1));
if (!/^https:\/\/[^<]+$/.test(BASE) || BASE.includes("REPLACE") || !env.ADMIN_PASSWORD) die("Finish setup first: needs ORIGIN in src/brand.ts (or FEWCHAT_URL in .env) and ADMIN_PASSWORD in .env");

const auth = { Authorization: "Basic " + Buffer.from("cli:" + env.ADMIN_PASSWORD).toString("base64"), "User-Agent": "curl/8 fewchat-seeds" };
async function call(path, body, isForm = false) {
  const r = await fetch(BASE + path, {
    method: "POST",
    redirect: "manual",
    headers: { ...auth, "Content-Type": isForm ? "application/x-www-form-urlencoded" : "application/json", Accept: "application/json" },
    body: isForm ? new URLSearchParams(body).toString() : JSON.stringify(body ?? {}),
  });
  const text = await r.text();
  if (r.status >= 400) die(`${path}: ${r.status} ${text.slice(0, 300)}`);
  return { status: r.status, location: r.headers.get("Location"), body: text };
}

const file = process.argv[2] ?? "seeds/neugi-automations.json";
const seeds = JSON.parse(readFileSync(root + file, "utf8"));
const folder = seeds.folder ?? "NeuGI";

for (const seed of seeds.automations ?? []) {
  const created = await call("/admin/automations/new", { template: "blank", folder }, true);
  const id = Number(created.location?.match(/\/admin\/flows\/(\d+)/)?.[1] ?? 0);
  if (!id) die(`could not create automation for "${seed.name}": no id in ${created.location ?? "(no redirect)"}`);
  await call(`/admin/flows/${id}/draft`, { graph: seed.graph });
  await call(`/admin/automations/${id}/rename`, { name: seed.name });
  const placeholders = JSON.stringify(seed.graph).match(/\[isi:[^\]]*\]/g) ?? [];
  console.log(`#${id} DRAFT (off): ${seed.name}`);
  if (placeholders.length) console.log(`  fill before publishing: ${[...new Set(placeholders)].join(" | ")}`);
}
console.log(`\n${(seeds.automations ?? []).length} seed automations imported as drafts. None is live.`);
