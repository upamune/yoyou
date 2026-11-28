# [HIGH] Sibling-site cookie tossing can substitute the login identity

**File:** [`workers/delivery/src/handler.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/delivery/src/handler.ts#L447-L487) (lines 447, 449, 463, 468, 486, 487)
**Project:** yoyou
**Severity:** HIGH  •  **Confidence:** high  •  **Slug:** `auth-bypass`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The login endpoint deletes parent-domain CF_Authorization cookies and then redirects to the Access-protected callback. A malicious sibling site can re-create its attacker-controlled Domain=<BASE_DOMAIN> cookie between those requests. The callback validates only the victim's legitimate state cookie, accepts the Access assertion generated from the newly tossed cookie, and promotes that JWT into the target host's __Host-yoyou-access session cookie. An attacker with a valid JWT for the shared Access application can therefore log the victim into another site as the attacker. If next points to an invitation link, the subsequent join operation grants the invitation to the attacker's email, providing access to a site the attacker was not invited to; other state-changing operations are attributed to the attacker. The state token binds the redirect to the browser but does not bind the expected Access identity.

## Recommendation

Handle Access authentication on an origin outside the registrable domain containing untrusted sites. Return a short-lived, single-use authorization code bound to the destination origin and login state, then exchange it before issuing the host-only session cookie. Do not rely on deleting a parent-domain cookie immediately before a redirect, because sibling pages can recreate it concurrently.

## Revalidation

**Verdict:** true-positive

The current login flow sets a host-only random state cookie and deletes known parent-domain `CF_Authorization` cookies before redirecting to `/_yoyou/auth`. A malicious sibling can recreate a `Domain=<BASE_DOMAIN>` cookie after that response, and the documented wildcard Access application shares an audience across site hosts. The callback verifies that the browser retained the state, but the state contains no expected email or other binding to the Access identity. `identifyLogin` deliberately reads only the Access assertion, so an attacker-controlled but otherwise valid Access JWT can be promoted into `__Host-yoyou-access` without comparison to a prior identity. `safeNextUrl` prevents an external redirect but does not mitigate this identity substitution. When `next` is an invitation URL, `joinLink` subsequently resolves the attacker email from the new session and `join.ts` writes that email into the invitation table. This requires timing the cookie replacement and an attacker already allowed by the shared Access policy, but `docs/DELIVERY.md` explicitly acknowledges this remaining weakness, and no subsequent commit has patched it.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
