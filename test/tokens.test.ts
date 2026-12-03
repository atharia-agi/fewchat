import { describe, expect, it } from "vitest";
import { makeD1 } from "./d1shim";
import { decryptToken, decryptTokenValue, encryptToken, getToken, isEncrypted, setToken } from "../src/tokens";

// 32 zero bytes, base64. A test key only, never a real secret.
const KEY = Buffer.alloc(32).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 7).toString("base64");

describe("token encryption", () => {
  it("roundtrips a token through AES-GCM", async () => {
    const stored = await encryptToken(KEY, "IGQVJtesttoken123");
    expect(isEncrypted(stored)).toBe(true);
    expect(stored.startsWith("v1:")).toBe(true);
    expect(await decryptToken(KEY, stored)).toBe("IGQVJtesttoken123");
    expect(stored).not.toContain("IGQVJtesttoken123");
  });

  it("a different key cannot decrypt it", async () => {
    const stored = await encryptToken(KEY, "secret-token");
    await expect(decryptToken(OTHER_KEY, stored)).rejects.toThrow();
  });

  it("rejects a key that is not 32 bytes", async () => {
    await expect(encryptToken(Buffer.alloc(16).toString("base64"), "x")).rejects.toThrow(/32 bytes/);
  });

  it("stores encrypted and reads back plaintext when a key is set", async () => {
    const db = makeD1();
    await setToken(db, "ig_token", "IGQVJabc", KEY);
    const raw = await db.prepare(`SELECT value FROM settings WHERE key = 'ig_token'`).first<{ value: string }>();
    expect(isEncrypted(raw?.value)).toBe(true);
    expect(raw?.value).not.toContain("IGQVJabc");
    expect(await getToken(db, "ig_token", KEY)).toBe("IGQVJabc");
  });

  it("lazy migration: a plaintext token is used once, then stored encrypted", async () => {
    const db = makeD1();
    await db.prepare(`INSERT INTO settings (key, value) VALUES ('ig_token', 'IGQVJold')`).run();
    expect(await getToken(db, "ig_token", KEY)).toBe("IGQVJold");
    const raw = await db.prepare(`SELECT value FROM settings WHERE key = 'ig_token'`).first<{ value: string }>();
    expect(isEncrypted(raw?.value)).toBe(true);
    expect(await getToken(db, "ig_token", KEY)).toBe("IGQVJold");
  });

  it("without a key, values pass through unencrypted", async () => {
    const db = makeD1();
    await setToken(db, "page_token", "EAAGplain");
    expect(await getToken(db, "page_token")).toBe("EAAGplain");
    expect(await decryptTokenValue("EAAGplain")).toBe("EAAGplain");
    expect(await decryptTokenValue(null)).toBeNull();
  });

  it("an encrypted value with no key configured reads as null, never plaintext", async () => {
    const db = makeD1();
    await setToken(db, "ig_token", "IGQVJabc", KEY);
    expect(await getToken(db, "ig_token")).toBeNull();
  });
});
