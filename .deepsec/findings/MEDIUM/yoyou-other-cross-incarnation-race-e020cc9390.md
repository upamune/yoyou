# [MEDIUM] R2 reads are not bound to the site incarnation used for authorization

**File:** [`workers/delivery/src/handler.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/delivery/src/handler.ts#L280-L404) (lines 280, 282, 338, 339, 375, 402, 404)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-cross-incarnation-race`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The handler authorizes content using a D1 SiteRecord containing sites.created_at, and includes that incarnation in the edge-cache key. On a cache miss, however, it reads R2 using only the site name, revision number, and file path. Revision numbering restarts when a deleted site name is reused. A request that passes the ACL check against an old public incarnation can therefore race deletion and recreation, then read the same revision/path from a new private incarnation. Cross-service cleanup or upload operations from the old incarnation can similarly affect the reused key. Blocking name reuse until deletion finishes does not invalidate requests or cleanup operations that already passed their D1 checks.

## Recommendation

Include an immutable incarnation identifier in every R2 snapshot prefix, for example sites/<site>/<incarnation>/revisions/<revision>/..., and pass it through all upload, delivery, pruning, and deletion operations. Migrate existing objects or retain a versioned legacy lookup only for the matching original incarnation.

## Revalidation

**Verdict:** true-positive

`loadSite` returns the site's `created_at` incarnation and the handler performs the ACL decision against that record before accessing R2. The incarnation is included in the Cache API key, which prevents ordinary edge-cache collisions, but `serveObject` calls `objectKey` using only site, revision, and file path. The corresponding upload and deletion code also uses `sites/<site>/revisions/<number>/` without an incarnation component, while revision numbers restart after a site's D1 records are deleted. On an edge-cache miss, an in-flight request authorized against an old public incarnation can therefore linearize its R2 read after the same key has been recreated for a new private incarnation. Site deletion blocks name reuse until its purge completes, but it cannot revoke delivery requests or asynchronous cleanup/upload work that already passed an earlier D1 check. The pruning and failed-deploy cleanup paths similarly validate incarnation in D1 separately from deleting a name-based R2 prefix, leaving another cross-service race window. The current history has not changed these R2 key formats, so the underlying cross-incarnation isolation failure remains present.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
