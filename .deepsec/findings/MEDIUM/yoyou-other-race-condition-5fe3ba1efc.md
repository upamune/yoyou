# [MEDIUM] Revision mutations are not scoped to the authorized site incarnation

**File:** [`workers/api/src/repo.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/repo.ts#L310-L503) (lines 310, 318, 399, 414, 421, 432, 440, 448, 493, 503)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

Several revision statements identify the tenant only by site name and revision number. allocateRevision accepts any currently active site with that name, while setCurrentRevisionStatement, finishRevisionStatement, and abandonRevisionStatement do not require the sites.created_at value observed during authorization. An @invited editor request authorized against an old site's invitation can therefore affect a same-name replacement if deletion and recreation interleave between authorization and allocation. A long-running upload that is treated as stale after the deletion grace period can similarly finish, abandon, or activate a revision belonging to the replacement site. Reused R2 keys of the form sites/<site>/revisions/<number>/ amplify the resulting cross-incarnation corruption.

## Recommendation

Have authorization return the site's created_at incarnation and require it in allocation, finishing, abandonment, rollback, and cleanup statements. Prefer storing incarnation in the revisions key and R2 prefix so a stale operation cannot address replacement-site data even if its final guard races.

## Revalidation

**Verdict:** true-positive

ensureDeployableSite reads the existing SiteRow and checks an @invited editor through findInvitationRole, but it does not carry that row’s createdAt into allocateRevision. If deletion, purge, and same-name recreation complete after the old invitation check, allocateRevision accepts the currently active replacement because its SQL checks only name and deleting_at. The stale editor’s request can consequently allocate, upload, finish, and activate a revision for a site on which that editor has no invitation. finishRevisionStatement and setCurrentRevisionStatement likewise match only site name and revision number, so they do not restore the missing authorization boundary. Rollback has the same defect: it resolves an old active site and ready revision, then updates whichever active site currently has that name and revision number. A deployment surviving beyond the 15-minute stale-upload window further permits finish or abandon operations to collide with a replacement revision, and the reused sites/<site>/revisions/<number>/ prefix compounds the corruption. Commit 0581bda added deleting_at checks but deliberately did not bind these statements to created_at, while only later retention helpers received incarnation checks. This is therefore a distinct, exploitable MEDIUM race rather than a duplicate of F2.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
