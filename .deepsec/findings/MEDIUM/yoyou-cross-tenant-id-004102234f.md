# [MEDIUM] Document queries can cross into a recreated site's namespace

**File:** [`workers/api/src/platform/query.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/query.ts#L249-L272) (lines 249, 250, 251, 256, 257, 272)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `cross-tenant-id`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

buildQuery receives and filters by only the reusable site name and collection. It does not include the SiteAccess incarnation or verify that the current sites row still has that incarnation and is not deleting. POST /db/:collection/query resolves access before reading its body, allowing a former user to hold a request authorized against the old site, let that site be deleted and recreated, then complete the body. The resulting SQL can return documents belonging to the new incarnation even when that user could not pass resolveAccess for the recreated private or invited site.

## Recommendation

Pass the authorized incarnation into buildQuery and add an atomic condition or join requiring sites.name to match, sites.created_at to equal that incarnation, and deleting_at IS NULL. Apply the same incarnation condition to every D1 document read and mutation.

## Revalidation

**Verdict:** true-positive

POST /db/:collection/query authorizes the request in preparePlatform before readBody waits for and parses QueryBody. buildQuery then generates a db_documents query constrained only by site and collection; it receives neither SiteAccess.incarnation nor a live-site predicate. After deletion cascades away the old documents and the same name is recreated, the delayed SQL therefore selects the replacement site's rows. An anonymous request authorized while the old site was public can use this to query a newly private or invited replacement without satisfying its ACL. isCrossOriginWrite does not help because a direct client may omit Origin, and an already loaded page retains the same hostname origin across tenant recreation. No subsequent middleware or D1 condition revalidates created_at or deleting_at, so this is a real MEDIUM-severity cross-tenant read.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-15)
