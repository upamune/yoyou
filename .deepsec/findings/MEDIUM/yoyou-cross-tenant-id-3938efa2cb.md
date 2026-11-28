# [MEDIUM] Document operations do not bind requests to the resolved site incarnation

**File:** [`workers/api/src/platform/documents.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/documents.ts#L107-L330) (lines 107, 153, 171, 199, 227, 257, 274, 297, 330)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `cross-tenant-id`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

resolveAccess records sites.created_at as ctx.access.incarnation, but every document query authorizes only by ctx.access.site. A request can resolve access to an old site incarnation, remain in flight while an administrator deletes that site and recreates the same name, and then operate on the replacement site's rows. Body-bearing write and query endpoints provide a practical point at which an old authorized client can keep the request pending. Once the replacement site exists, the name-only foreign key and predicates allow the stale request to create, replace, patch, delete, list, or query its documents without satisfying the replacement site's ACL. This can cause cross-incarnation data disclosure or modification.

## Recommendation

Bind ctx.access.incarnation into every document SQL statement and atomically require an active sites row with the same name and created_at and deleting_at IS NULL. For inserts, use INSERT ... SELECT from that matching sites row; apply an equivalent EXISTS or join predicate to reads, updates, deletes, quota checks, and generated queries. Alternatively, include site_incarnation in document keys with an appropriate schema migration.

## Revalidation

**Verdict:** true-positive

`resolveAccess` correctly reads `sites.created_at` into `ctx.access.incarnation` and rejects a site already marked for deletion, but that check occurs only once before route execution. Every document operation subsequently predicates on `ctx.access.site` alone, including direct reads, existence and quota checks, inserts, updates, deletes, collection listing, and SQL produced by `buildQuery`. The database schema reinforces the problem because `db_documents` has only a name-based foreign key to `sites(name)` and stores no incarnation. Site deletion purges the old child rows and site row, after which `createSite` can insert a new row with the same name and a different `created_at`. A concrete disclosure attack is to begin a body-bearing query while the old site is public, allow `preparePlatform` to resolve it, hold the request body incomplete, and finish it after an administrator deletes the old site, recreates the name as private, and adds documents. The stale query then reads the replacement site's rows without checking its ACL; similarly, an identified old-site viewer can complete a delayed create, set, or patch because the captured `canWrite` value and `requireWrite` are not revalidated. The name-based foreign key merely confirms that some current site owns the name, so it does not prevent the stale request from binding to the replacement. Commit `0581bda` added incarnation defenses for deployment pointers and delayed realtime notifications, but no equivalent condition was added to document SQL. The race requires deletion and same-name recreation during an in-flight request, which supports the reported MEDIUM severity but does not make it non-exploitable.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
