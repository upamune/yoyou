# [MEDIUM] Failed concurrent uploads can leave unbounded orphaned R2 objects

**File:** [`workers/api/src/snapshot.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/snapshot.ts#L83-L225) (lines 83, 88, 164, 180, 192, 195, 220, 225)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-resource-exhaustion`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

writeSnapshot starts up to eight R2 puts concurrently and fails as soon as one put rejects. The promise wrapper does not pass Effect's AbortSignal to bucket.put, so interrupted puts continue running. sites.ts then immediately calls deleteSnapshot, which only deletes objects visible during that listing; a slower put can complete afterward and leave an object belonging to an unreachable failed revision. A deploy-scoped attacker can trigger a predictable early failure by supplying a multibyte path that passes the 512-JavaScript-character check but makes the complete UTF-8 R2 key exceed R2's 1,024-byte key limit, alongside large valid files whose puts finish later. Repeating this bypasses revision retention and can consume shared R2 storage indefinitely.

## Recommendation

Validate the UTF-8 byte length of the complete R2 key before allocating a revision. Capture individual put failures and wait for every started put to settle before running cleanup, then delete the prefix after no writes remain in flight. Also deterministically remove or prune failed revision rows and consider per-site storage quotas.

## Revalidation

**Verdict:** true-positive

normalizePath limits JavaScript string length rather than the UTF-8 byte length of the final R2 key. For example, 256 non-BMP characters occupy 512 UTF-16 code units and pass validation while already consuming 1,024 UTF-8 bytes before the sites/<site>/revisions/<number>/ prefix is added, causing R2 to reject that put. writeSnapshot starts up to eight puts concurrently, so an attacker can place this predictably invalid entry alongside several large valid files in the first group. Effect 4.1.4 short-circuits concurrent forEach on the first failure and interrupts sibling fibers. The local r2 wrapper supplies a zero-argument tryPromise callback, for which Effect allocates no AbortController; interruption stops awaiting those puts but cannot cancel their underlying promises. uploadRevision immediately runs abandonRevision, whose prefix listing can finish before a slower valid put becomes visible, after which that put can create an unreachable object. Deployments that fail at this stage never reach pruneRevisions, so repeating only failed deployments avoids normal revision retention until the entire site is deleted. A deploy-scoped attacker is required, but the resulting unbounded shared-R2 consumption supports the reported MEDIUM verdict.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
