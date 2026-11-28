# [MEDIUM] Unbounded management-session exchange can exhaust D1 storage

**File:** [`workers/api/src/app.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/app.ts#L421-L439) (lines 421, 434, 439)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `rate-limit-bypass`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

POST /v1/session intentionally bypasses the Bearer middleware, but it has neither an Origin/Sec-Fetch-Site check nor an issuance rate limit. Every valid Access assertion creates a new tokens row and a permanent session.issue audit entry; session cleanup retains expired rows for a day, while audit entries are never removed. A sibling site can issue simple credentialed cross-origin POST requests so Cloudflare Access attaches the victim's assertion—even though the response is unreadable—or any lower-privileged user admitted by the management Access policy can replay their own assertion directly. Repetition can grow both tables until D1 limits or operational failure are reached.

## Recommendation

Reject browser requests whose Origin differs from the request origin or whose Sec-Fetch-Site is not same-origin, while permitting absent browser headers for the trusted service binding and CLI use case. Rate-limit exchanges by verified email and source, cap concurrent sessions per identity, and define bounded retention for session audit records.

## Revalidation

**Verdict:** true-positive

POST /v1/session is registered before the Bearer middleware and has no request-origin or rate-limit check. exchangeSession verifies the Access assertion correctly, but a valid assertion can be reused repeatedly until it expires. The admin Worker’s isSameOrigin check protects only the admin.<domain>/api/v1/session proxy path. The documented deployment also exposes api.<domain>/v1/session behind the management Access application, so a sibling site can issue a simple credentialed POST directly to that endpoint; Access can attach the victim’s assertion before forwarding it to the Worker. An admitted non-admin user can also repeatedly exchange their own assertion through the same-origin admin UI without needing this CSRF path. Every successful request inserts a fresh session token and a session.issue audit row in one D1 batch. Session cleanup retains rows until roughly one day after expiration, while audit rows have no retention, identity cap, or issuance limit. The code has not changed since the session feature was introduced in d1a103a, so repeated exchanges can exhaust D1 write or storage quotas and the MEDIUM severity is appropriate.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
