// Retry with backoff for Meta Graph API calls (src/meta.ts).
//
// What the research says (Dec 2026): Meta answers rate limits with 429 / code 4
// and an estimated_time_to_regain_access, and the fix for those is to stop and
// wait (the hold in src/meta.ts), never to retry. What IS safe to retry is a
// transient failure where the send provably did not happen: a 5xx answer from
// Meta, or a network error on a read. A POST that times out is never retried
// here: the request may have gone through, so retrying could double-send.
// Those surface to the caller instead: the comment queue retries them with
// backoff (and Meta itself refuses a second private reply to one comment),
// while a failed draft or flow send fails loudly in Problems instead of
// silently sending twice.

// Exponential backoff with jitter: attempt 0 waits ~250-500 ms, attempt 1
// ~500-1000 ms, attempt 2 ~1-2 s, capped. Jitter stops a burst of failures
// from all retrying on the same second.
export function backoffMs(attempt: number, rand: () => number = Math.random, baseMs = 500, capMs = 8000): number {
  const exp = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(exp * (0.5 + rand() * 0.5));
}

// A fetch that threw (no response at all): network down, DNS, a reset socket,
// or our own timeout. Retryable on reads only; a POST that threw is an
// unknown outcome, so the caller decides.
export function isRetryableMetaError(e: unknown): boolean {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return true;
  return /network|fetch failed|timed out|timeout|ECONNRESET|EAI_AGAIN|socket hang up|connection (lost|reset|closed)/i.test(String(e));
}

// A 5xx answer that is not transient: the request itself is wrong, and the
// caller answers it by changing the request (src/sync.ts steps the page size
// down on "reduce the amount of data", and drops the rich fields on code 100).
// Retrying the identical call only burns the budget and delays the fix.
export const DETERMINISTIC_META_ERROR = /reduce the amount of data|code 100\b/i;

// GET-like requests are safe to retry: they change nothing on Meta's side.
export const isGetLike = (init?: RequestInit): boolean => {
  const m = (init?.method ?? "GET").toUpperCase();
  return m === "GET" || m === "HEAD";
};
