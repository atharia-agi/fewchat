# Audit log

Every automatic reply FewChat sends, holds, or fails gets one row in the D1
table `audit_log` (migration `migrations/audit_log.sql`), so any DM the
automations sent can be traced back to its trigger and its result.

| Column | Meaning |
|---|---|
| `created_at` | When it happened (ms) |
| `subscriber_id` | Who the reply went to (or would have gone to) |
| `trigger_id` | Automation that sent it, when there is one |
| `channel` | `comment_dm` \| `flow` \| `autopilot` \| `broadcast` \| `follow_up` \| `public_reply` |
| `message_id` | Instagram message id of the sent bubble, when known |
| `status` | `sent` \| `failed` \| `held` |
| `error` | Failure or hold reason, when there is one |

Broadcasts run through the flow runtime, so their sends appear with channel
`flow` and the broadcast automation's `trigger_id`. Hand replies from the
Inbox are the owner's, not automation, and are not logged here. Public
replies under comments (`public_reply`) are logged too: the "DM me the
keyword" reply when Instagram refuses a comment DM, and the catch-up
apology replies.

## Daily comment check

Once a day the cron (`reconcile` step, `src/reconcile.ts`) counts keyword
comments without a DM in the last 24 hours and rescues comments filed
`ignored` before their automation existed, re-matching them against the live
triggers while the 7-day private-reply window is still open (at most 20 a
day, so a late trigger never bursts). The summary is saved in the
`reconcile_last` setting and shown at the top of `/admin/audit`, with the
dead letters: keyword comments that failed every retry or expired past the
7-day window. When any backlog needs a human, the phone is alerted
(`reconcile` alert, at most once a day).

Comments that got no DM in the last 7 days, newest first:

```sql
SELECT datetime(created_at/1000,'unixepoch') at, username, text, status, error
FROM comments WHERE status IN ('failed', 'expired')
AND created_at > (strftime('%s','now')-7*86400)*1000
ORDER BY created_at DESC LIMIT 50;
```

Comments filed ignored that now match a live trigger (what the rescue pass
would pick up):

```sql
SELECT comment_id, username, text FROM comments
WHERE status = 'ignored' AND created_at > (strftime('%s','now')-7*86400)*1000
ORDER BY created_at ASC LIMIT 50;
```

## Lead CRM

`leads.stage` is the AI funnel stage (opener, lead, qualify, pitch,
link_sent, joined, closed). The CRM state is a tag, one of `lead-baru`,
`warm`, `followup`, `menang`, `kalah`, filterable on Contacts. Export every
lead as CSV from Contacts (Export CSV, or `/admin/contacts/export.csv`,
admin only) for the board or a spreadsheet.

## Meta retries

`graph()` retries safe failures with exponential backoff and jitter
(`src/retry.ts`): a 5xx answer from Meta, or a network error on a read.
It never retries a rate limit (the hold waits it out), a POST that timed
out (the send may have gone through), or a deterministic 5xx the caller
answers by changing the request ("reduce the amount of data", code 100).
What the in-call retry does not cover, the durable queues do: the comment
queue retries with backoff (up to 12 tries in 7 days), and a failed draft
or flow send fails loudly in Problems instead of silently sending twice.

## Console

Open **Settings** in the console, then **Audit log** (or go to `/admin/audit`):
the newest 100 rows, newest first.

## Example queries

Run these with `npx wrangler d1 execute fewchat --remote --command "..."`.

What went out today, by channel:

```sql
SELECT channel, status, COUNT(*) FROM audit_log
WHERE created_at > (strftime('%s','now')-86400)*1000
GROUP BY channel, status;
```

Everything held by the kill switch:

```sql
SELECT datetime(created_at/1000,'unixepoch') at, subscriber_id, channel, trigger_id
FROM audit_log WHERE status = 'held' ORDER BY id DESC LIMIT 50;
```

Failures in the last day, newest first:

```sql
SELECT datetime(created_at/1000,'unixepoch') at, subscriber_id, channel, trigger_id, error
FROM audit_log WHERE status = 'failed' AND created_at > (strftime('%s','now')-86400)*1000
ORDER BY id DESC LIMIT 50;
```

Every automatic reply to one person:

```sql
SELECT datetime(created_at/1000,'unixepoch') at, channel, trigger_id, status, message_id
FROM audit_log WHERE subscriber_id = '17840000000000001' ORDER BY id DESC LIMIT 50;
```

## Kill switch

The `kill_switch` setting (Settings in the console) stops every automatic
outbound message at once: comment-to-DM, flow runtime, autopilot drafts,
broadcasts, follow-ups, and the public fallback replies. While it is on,
each stopped send is logged here with status `held` instead of going out.
Hand replies from the Inbox still go out. Turn the switch off and automations
resume from new triggers; nothing held is sent later on its own.

## Token encryption

Instagram tokens in D1 (`ig_token`, `ig_token_previous`, `page_token`,
`review_ig_token`) are encrypted with AES-GCM when the Worker secret
`TOKEN_ENCRYPTION_KEY` is set (32 random bytes, base64: `openssl rand -base64 32`).
Add it to `.env` and run `npm run setup`. Old plaintext tokens are
re-encrypted automatically the next time they are read. Without the secret,
tokens are stored as before, unencrypted.
