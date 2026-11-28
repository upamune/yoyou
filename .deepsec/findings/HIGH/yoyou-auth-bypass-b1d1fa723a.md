# [HIGH] Stale authorization survives site deletion and name reuse

**File:** [`workers/api/src/platform/viewer.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/viewer.ts#L196-L212) (lines 196, 198, 205, 209, 212)
**Project:** yoyou
**Severity:** HIGH  •  **Confidence:** high  •  **Slug:** `auth-bypass`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

`resolveAccess` checks the site's visibility, invitation and `deleting_at` state only once and returns an authorization snapshot. Platform middleware performs this check before route handlers read or parse request bodies. Although the snapshot contains `site.created_at` as `incarnation`, the traced D1 document, profile and file operations authorize and query by site name alone and do not atomically verify that the current site still has that incarnation. An attacker can begin and hold a body-bearing request against an old site, allow it to be deleted and the same hostname recreated, and then complete the body. A delayed `POST /db/:collection/query` from an anonymous public old site can consequently read documents from a newly private site; authenticated old-site requests can inject or overwrite documents, profiles or uploaded files belonging to the replacement tenant. The repository documentation also acknowledges that D1 writes do not currently include the site incarnation.

## Recommendation

Bind every tenant-sensitive D1 read and mutation to both the site name and `ctx.access.incarnation`, with an atomic `EXISTS` check requiring the matching `sites.created_at` and `deleting_at IS NULL`. Partition R2 upload keys by incarnation or atomically revalidate the incarnation when recording the object, deleting any object on mismatch. Rechecking only before the operation is insufficient unless the check and mutation are atomic.

## Revalidation

**Verdict:** true-positive

The platform middleware calls resolveAccess once, stores the resulting SiteAccess snapshot, and only then invokes the route handler. Body-bearing handlers subsequently await c.req.json(), c.req.formData(), or c.req.text(), leaving a controllable interval after authorization but before the tenant-sensitive operation. Site deletion marks the row, purges its children and R2 prefixes, removes the sites row, and only then permits the same name to be recreated with a different created_at value. Although resolveAccess records the original created_at as incarnation, the document, profile, and file operations use only ctx.access.site and never compare that incarnation with the live sites row. A request authorized while the old site was public can consequently finish a query after a private replacement exists and read its documents; an authenticated old-site request can similarly write documents, profiles, or files under the replacement site's foreign key. Origin checking prevents sibling-origin CSRF but does not invalidate a same-host request already authorized before recreation, and the database/file rate limiter also runs before the handler reads the body. docs/PLATFORM.md explicitly lists this deletion-and-recreation race as an unimplemented limitation, and the inspected history contains no later patch. The result is a genuine cross-tenant confidentiality and integrity failure with broad platform impact, so the original HIGH severity is defensible despite the race and administrative lifecycle prerequisite.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
