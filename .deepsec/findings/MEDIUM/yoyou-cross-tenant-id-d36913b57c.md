# [MEDIUM] Platform authorization snapshot can survive deletion and same-name recreation

**File:** [`workers/api/src/app.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/app.ts#L409-L415) (lines 409, 415)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `cross-tenant-id`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The mounted platform application resolves site authorization once before individual handlers consume their request bodies. Although SiteAccess records sites.created_at as an incarnation, downstream document, profile, and file operations generally address D1 rows and R2 objects using only access.site. A viewer authorized on an old incarnation can begin a slow body-bearing request, such as POST /db/:collection/query or a write, wait while an administrator deletes the site and another tenant recreates the same name, and then complete the body. The handler continues with the old canRead/canWrite decision but operates on the recreated site's rows, allowing cross-incarnation disclosure or modification. The initial deleting_at check is not sufficient because it is not revalidated atomically with the storage operation.

## Recommendation

Bind every platform read and write to both access.site and access.incarnation, with an atomic EXISTS/JOIN requiring sites.created_at to match and deleting_at IS NULL. Add incarnation to platform-table keys and R2 upload prefixes where necessary; do not rely on a second non-atomic middleware check.

## Revalidation

**Verdict:** true-positive

The platform middleware calls resolveAccess once, stores the resulting SiteAccess, and then invokes the route handler. Body-bearing handlers such as POST /db/:collection/query, document writes, profile updates, and file uploads read their request bodies only after that authorization snapshot has been created. SiteAccess includes sites.created_at, but document and profile SQL, file metadata SQL, and uploads/<site>/<id> R2 keys use only access.site. An authorized viewer can therefore begin a streaming request on the old site, pause the body, and let an administrator delete and recreate the same hostname before completing it. The continued query can then read the replacement site’s documents, while a continued write or upload can modify its D1 rows or R2 namespace using the old canRead/canWrite result. The same-origin check does not help because both incarnations have the identical origin, and requireWrite only checks the cached canWrite boolean. Warehouse operations do pass the incarnation to their Durable Object, but that protection is not present for the affected D1 and R2 operations. The deletion-race changes in 0581bda did not add platform-table incarnation guards, making this a real MEDIUM cross-tenant TOCTOU.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
