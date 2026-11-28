# [HIGH_BUG] Concurrent ACL changes can commit in the opposite order

**File:** [`apps/admin/src/routes/site/access.tsx`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/apps/admin/src/routes/site/access.tsx#L82-L328) (lines 82, 211, 226, 328)
**Project:** yoyou
**Severity:** HIGH_BUG  •  **Confidence:** high  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The visibility, path-rule, and invitation controls remain usable while their mutations are pending and call mutate independently. The imported mutation hooks do not serialize requests, while the `previous` value is used only for client-side undo and is not an optimistic-concurrency condition sent to the API. Consequently, rapid changes can reach D1 out of order: for example, private→public→private can finish as public, or an outstanding role PUT can recreate an invitation after its DELETE. The final ACL can therefore expose content or preserve access contrary to the administrator's last action. This requires overlapping authorized actions rather than an attacker-controlled request, so it is classified as a major non-security race.

## Recommendation

Serialize mutations per site/resource or disable each control while its mutation is pending. For robust multi-tab and multi-user handling, add a revision/version precondition to sharing updates and reject stale writes, then reconcile the UI to the newest confirmed mutation.

## Revalidation

**Verdict:** true-positive

The existing visibility, path-rule, invitation-role, and invitation-delete controls are not disabled while their mutations are pending. Their hooks call unscoped TanStack Query mutations, and the application supplies no global mutation scope, so repeated calls run concurrently. The `previous` fields are used only to construct undo operations and are never included as API preconditions. Server-side visibility updates, path-rule upserts, invitation upserts, and invitation deletes are unconditional D1 writes without a revision or expected-current-value check. Thus a private→public→private sequence can commit in the opposite order and finish as public, while a delayed role PUT can upsert an invitation after a DELETE has removed it. Query invalidation merely reloads whichever state ultimately reached D1 and cannot recover the administrator's intended ordering. Authentication and sharing-scope checks prevent an external attacker from invoking these operations, but they do not mitigate overlapping authorized actions. Git history shows this behavior was introduced in commit 6866962 and remains unchanged, so the reported high-impact non-security race is real.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
