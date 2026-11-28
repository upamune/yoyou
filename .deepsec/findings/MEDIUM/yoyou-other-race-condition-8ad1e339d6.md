# [MEDIUM] File storage is not scoped to the authorized site incarnation

**File:** [`workers/api/src/platform/files.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/files.ts#L80-L543) (lines 80, 148, 156, 171, 176, 178, 181, 194, 196, 200, 213, 246, 267, 532, 543)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

File metadata and R2 keys are scoped only by the reusable site name; ctx.access.incarnation is never checked. Authorization is resolved before the route reads the multipart body, so a user authorized on an old incarnation can begin an upload, hold or slowly transmit the body while an administrator deletes the site and another owner recreates the same name, then complete it. uploadFile trusts the cached canWrite value, checkQuota observes the recreated site's rows, objectKey writes into its uploads/<site>/ prefix, and recordFile inserts metadata associated with that new site because it does not atomically require sites.created_at to equal the cached incarnation. This permits an old tenant's user to inject files into or consume the quota of the recreated site.

## Recommendation

Scope R2 keys and metadata by incarnation, for example uploads/<site>/<incarnation>/<id>. Make metadata inserts, reads, and deletes atomically verify a live sites row with the expected name, created_at, and deleting_at IS NULL. If that verification fails after an R2 write, remove the object and return 404 or 409.

## Revalidation

**Verdict:** true-positive

The upload route resolves access and applies its rate limit before readForm consumes the multipart body, so a client can keep an old-incarnation request pending across deletion and recreation. uploadFile later checks only the cached canWrite value, while checkQuota queries site_files solely by the reusable site name. objectKey is uploads/<site>/<id>, with no incarnation component, and recordFile inserts metadata using only that same site name. If the replacement sites row exists when recordFile runs, its foreign key is satisfied and the file becomes visible in the replacement site's list and serving routes. Cleanup only removes the R2 object when metadata recording fails; it provides no protection when the insert successfully attaches to the new site. The deletion purge also cannot remove an object written after the purge completed and the name was recreated. This gives a concrete file-injection and quota-consumption attack under the stated race, and MEDIUM is appropriate.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
