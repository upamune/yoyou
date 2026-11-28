# [HIGH_BUG] Rapid visibility changes can leave a site publicly exposed

**File:** [`apps/admin/src/routes/sites.tsx`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/apps/admin/src/routes/sites.tsx#L80-L82) (lines 80, 82)
**Project:** yoyou
**Severity:** HIGH_BUG  •  **Confidence:** high  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The visibility menu starts an unrestricted mutation for every selection and is not disabled while a previous change is pending. `useSetVisibility` executes these requests concurrently, and the API performs unconditional last-arriving writes. If an administrator selects public and then private before the first request finishes, the public request may commit last, leaving the site public despite the UI's final selection.

## Recommendation

Disable the menu while the site's visibility mutation is pending or serialize mutations by site. Preferably add server-side optimistic concurrency so stale visibility writes cannot overwrite a newer choice.

## Revalidation

**Verdict:** true-positive

The site-list visibility menu disables only the option equal to the current value; it does not use `change.isPending` to disable the menu during a request. `useSetVisibility` has no TanStack mutation scope, and the application-wide mutation defaults add no serialization. Its optimistic cache update makes the new value immediately selectable in the opposite direction, allowing the user to reopen the menu and issue another change before the first completes. Both requests send only the desired visibility, while `previous` remains client-side undo metadata. The API ultimately executes an unconditional `UPDATE sites SET visibility = ... WHERE name = ?`, with no version or expected-value predicate. Consequently, a public request that reaches D1 after a subsequently issued private request leaves the site public, and later cache invalidation faithfully displays that incorrect final state. Same-origin and authorization checks limit the trigger to an authorized administrator but do not enforce request ordering. The relevant code has not changed since its introduction in commit 6866962, so this is a real HIGH_BUG rather than a duplicate of F1, which is in another file.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
