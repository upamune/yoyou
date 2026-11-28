# [BUG] Revoking the current session does not log the user out

**File:** [`apps/admin/src/routes/tokens.tsx`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/apps/admin/src/routes/tokens.tsx#L374-L420) (lines 374, 375, 381, 418, 420)
**Project:** yoyou
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-session-logic-bug`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The UI explicitly says that revoking the current session will log the user out, but it sends the same generic deferred token-revocation mutation used for other rows. After revocation, the mutation invalidates the active token query while the revoked session remains in the in-memory session store. The next query receives 401, and the API client automatically exchanges the still-valid Cloudflare Access login for a new session and retries. The old bearer token is correctly invalidated, but the browser silently obtains a replacement and remains logged in.

## Recommendation

Handle the current session separately: clear the local session state and follow the full logout flow, including navigation to `/cdn-cgi/access/logout`, after revocation. Prevent query invalidation or automatic refresh from issuing a replacement session first.

## Revalidation

**Verdict:** true-positive

The current session ID is used only to change the tooltip text; the revoke button still invokes the same generic `useRevokeToken` path as every other row. After the undo delay, that path sends `DELETE /v1/tokens/:id`, and the server authenticates the current bearer before revoking that token successfully. Nothing clears the in-memory `SessionStore` or invokes the dedicated logout routine. The mutation then invalidates the active session-token query, whose refetch first uses the still-cached but revoked bearer and receives 401. `makeApi` explicitly handles that 401 by calling `session.refresh`, exchanging the still-valid Cloudflare Access login for a new session, storing it, and retrying the query. Even if immediate invalidation did not refetch, the next authenticated operation would follow the same refresh path. The actual `logout` helper clears local session state, revokes via `/v1/session`, and navigates to `/cdn-cgi/access/logout`, but the token-row action never calls it. This unchanged behavior dates to commit 6866962 and concretely contradicts the UI's promise that revoking the current session logs the user out.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
