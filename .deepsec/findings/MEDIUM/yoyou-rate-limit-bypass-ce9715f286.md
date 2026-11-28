# [MEDIUM] Concurrent forged JWTs bypass the JWKS refresh throttle

**File:** [`packages/access/src/index.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/packages/access/src/index.ts#L263-L446) (lines 263, 283, 299, 308, 314, 444, 446)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `rate-limit-bypass`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The JWT header's attacker-controlled `kid` is passed to `getKey` before signature verification. `getKey` reads the cached `attemptedAt` value and starts an asynchronous refresh, but the cache is not updated until that refresh completes. Consequently, concurrent requests on a cold isolate—or requests with unknown kids after the 30-second interval—can all observe the same stale cache entry and each initiate a JWKS fetch. An unauthenticated attacker can reach this path by supplying forged `__Host-yoyou-access` Cookie headers or assertion headers to site/platform routes. A burst can therefore produce one outbound JWKS request per incoming request despite the intended throttle, consuming Worker resources and potentially degrading authentication availability.

## Recommendation

Track an in-flight refresh per `certsUrl` and have concurrent callers await the same operation. Record the attempt atomically before starting the network request, and prevent older overlapping refreshes from overwriting newer cache state. Add a concurrent-request test covering cold-cache and unknown-`kid` refreshes.

## Revalidation

**Verdict:** true-positive

`verifyAccessToken` parses the attacker-controlled JWT header and calls `getKey` with its `kid` before performing signature verification. `getKey` reads the cached entry, decides that a refresh is due, and awaits `refresh`, but neither `attemptedAt` nor an in-flight marker is stored before the asynchronous JWKS fetch begins. Concurrent requests on a cold cache can consequently all observe `NO_KEYS`; the same occurs for unknown kids once the refresh interval has elapsed. Each request then starts its own `fetchJwks`, and the cache is updated only when each independent operation completes, allowing older completions to overwrite later state as well. A valid-shaped but unsigned token is sufficient to reach this point, and regular delivery/platform routes can be reached with a raw assertion header or forged session-cookie header without passing through the Access-protected callback. The existing tests cover sequential refresh throttling but contain no concurrent cold-cache or unknown-kid case. No later commit introduces refresh coalescing or an atomic pre-fetch attempt timestamp, so the outbound-request amplification is real.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
