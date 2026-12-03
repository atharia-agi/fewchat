// Instagram tokens at rest: AES-GCM (WebCrypto) over the D1 `settings` table.
//
// A stored token looks like `v1:<base64 IV>:<base64 ciphertext>` (IV 12 random bytes).
// The key is the Worker secret TOKEN_ENCRYPTION_KEY: 32 random bytes, base64 encoded.
// Generate one with: openssl rand -base64 32
// The key itself is never written to a file, a log, or the database.
//
// Reads are lazy-migrating: a plaintext token left from before encryption is used
// as-is once, then rewritten encrypted, so old installs upgrade without a manual step.
// When no key is configured the wrappers behave exactly like plain get/setSetting,
// so an install without the secret keeps working (unencrypted) instead of breaking.

export const TOKEN_KEYS = ["ig_token", "ig_token_previous", "page_token", "review_ig_token"] as const;
export type TokenKey = (typeof TOKEN_KEYS)[number];
export const isTokenKey = (key: string): key is TokenKey => (TOKEN_KEYS as readonly string[]).includes(key);

const PREFIX = "v1:";
const b64 = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function importKey(raw: string): Promise<CryptoKey> {
  const bytes = unb64(raw.trim());
  if (bytes.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
  return crypto.subtle.importKey("raw", bytes.buffer as ArrayBuffer, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptToken(encKey: string, plaintext: string): Promise<string> {
  const key = await importKey(encKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv.buffer as ArrayBuffer }, key, new TextEncoder().encode(plaintext));
  return `${PREFIX}${b64(iv)}:${b64(new Uint8Array(cipher))}`;
}

export async function decryptToken(encKey: string, stored: string): Promise<string> {
  const key = await importKey(encKey);
  const [, ivB64, cipherB64] = stored.split(":");
  if (!ivB64 || !cipherB64) throw new Error("bad encrypted token format");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(ivB64).buffer as ArrayBuffer }, key, unb64(cipherB64).buffer as ArrayBuffer);
  return new TextDecoder().decode(plain);
}

export const isEncrypted = (value: string | null | undefined): boolean => Boolean(value?.startsWith(PREFIX));

// Decrypt one stored value when a key is configured, else return it untouched.
// A wrong key or corrupt value throws, so a caller that must not fail wraps this.
export async function decryptTokenValue(stored: string | null | undefined, encKey?: string | null): Promise<string | null> {
  if (stored == null) return null;
  if (!isEncrypted(stored)) return stored;
  if (!encKey) return null;
  return decryptToken(encKey, stored);
}

async function readRaw(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = ?1`).bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function writeRaw(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(key, value).run();
}

// Read a token, decrypting it when encrypted. A plaintext value found while a key
// is configured is rewritten encrypted on the spot (lazy migration) and returned.
export async function getToken(db: D1Database, key: TokenKey, encKey?: string | null): Promise<string | null> {
  const stored = await readRaw(db, key);
  if (stored == null || stored === "") return stored;
  if (!isEncrypted(stored)) {
    if (encKey) await writeRaw(db, key, await encryptToken(encKey, stored)).catch(() => {});
    return stored;
  }
  if (!encKey) return null;
  return decryptToken(encKey, stored);
}

// Store a token, encrypted when a key is configured. An empty value stays empty.
export async function setToken(db: D1Database, key: TokenKey, value: string, encKey?: string | null): Promise<void> {
  await writeRaw(db, key, value && encKey ? await encryptToken(encKey, value) : value);
}
