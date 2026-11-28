# [MEDIUM] Expired subscription registrations persist indefinitely for unused collections

**File:** [`workers/api/src/platform/realtime.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/realtime.ts#L96-L325) (lines 96, 105, 108, 111, 120, 260, 270, 294, 308, 324, 325)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-storage-exhaustion`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

Every Database WebSocket subscription upserts a db_subscriptions row for the attacker-selected collection name. Expired rows are removed only when publishDbEvent later processes a write to that same collection. An anonymous reader of a public site can repeatedly connect to unique valid collection names and disconnect; because those collections never receive writes, their expired rows are never deleted. The request rate limit slows this attack but does not impose a total row bound, so a single IP can accumulate hundreds of thousands of persistent rows and D1 writes over time, exhausting storage, write quotas, or availability.

## Recommendation

Index expires_at and sweep expired registrations independently of writes to the same collection, such as before each registration or through a bounded site-wide cleanup. Also impose a maximum number of subscription registrations per site and viewer.

## Revalidation

**Verdict:** true-positive

Each successful database WebSocket handshake calls registerSubscription, which upserts one db_subscriptions row keyed by the attacker-selected site and collection. CollectionName permits an enormous number of distinct valid names, and closing the WebSocket does not remove or shorten the corresponding registration. The expires_at column is consulted by publishDbEvent, but dropExpiredSubscription is called only after a write publishes to that exact site and collection. Consequently an expired row for a unique collection that never receives a write has no cleanup path other than deleting the entire site. Anonymous users may create these rows on a public site, and the database limiter's default 300 requests per viewer per minute and 3,000 per site per minute only bounds the rate, not cumulative cardinality. A single IP can therefore accumulate hundreds of thousands of permanent D1 rows over time, with both write and storage costs. The attack is slow but concrete and unbounded at the application level, supporting the stated MEDIUM severity.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
