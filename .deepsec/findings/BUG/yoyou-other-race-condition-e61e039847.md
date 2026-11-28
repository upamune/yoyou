# [BUG] An in-flight session exchange can authorize operations after logout

**File:** [`apps/admin/src/lib/api/session.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/apps/admin/src/lib/api/session.ts#L60-L113) (lines 60, 68, 72, 74, 104, 108, 113)
**Project:** yoyou
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The generation check only prevents an exchange that began before logout from storing its result. `exchangeOnce` still returns the newly issued session at line 72. Consequently, an API operation waiting on `refresh` receives the new token and can dispatch its management request after logout has cleared the local session. Logout revokes only the previously stored token, so the newly issued token also remains active and orphaned for up to 15 minutes. Additionally, setting `inflight` to null during logout allows the old promise's unconditional `finally` block to clear a newer exchange, defeating exchange deduplication. This contradicts the stated invariant that exchange results begun before logout are not used.

## Recommendation

Mark the store as logging out and reject or cancel all pre-logout exchange results instead of returning them to callers. Best-effort revoke any token issued after its generation becomes stale. Clear `inflight` only when it still refers to the completing promise, and add a regression test asserting that an API call waiting on an exchange cannot reach its endpoint after logout.

## Revalidation

**Verdict:** true-positive

An exchange captures `generation` and conditionally stores its result, but `exchangeOnce` returns the newly issued session even when the generation no longer matches. Callers in `makeApi` consume that returned session directly and can therefore send their original management request with its bearer token after logout has cleared the store. Logout increments the generation, nulls `inflight`, clears the stored session, and revokes only the token that was stored when logout began. A session issued by the already-running exchange is consequently neither stored nor revoked and remains valid in D1 until its normal expiry. A concrete sequence is an API operation receiving 401 and starting a refresh, followed by the user logging out before the exchange completes; the exchange can return a new token and the waiting operation can dispatch with it. There is a second race because the old exchange's unconditional `finally { inflight = null; }` can erase a newer post-logout exchange reference, allowing additional exchanges instead of deduplicating them. The existing regression test checks only that `current()` remains null and does not assert that the stale promise rejects or that its result cannot authorize a request. The code and test remain as introduced in commit 6866962, so both reported race effects are present.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
