# [HIGH_BUG] Delayed path-rule deletion can erase subsequent ACL changes

**File:** [`apps/admin/src/components/share-panel.tsx`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/apps/admin/src/components/share-panel.tsx#L139-L162) (lines 139, 152, 162)
**Project:** yoyou
**Severity:** HIGH_BUG  •  **Confidence:** high  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

Removing a path rule at line 152 invokes useDeletePathRule, which optimistically removes the rule but delays the server-side DELETE for five seconds. During that window the visibility selector remains enabled. Selecting a visibility invokes usePutPathRule at line 139 for the same site and path, but does not cancel the pending deletion. The delayed DELETE consequently runs after the newer PUT, removes the updated rule, and deletes every path invitation attached to it. If the inherited site visibility is less restrictive, this can also leave the path more widely accessible than the user's latest selection.

## Recommendation

Track pending deletion per site and path. Disable conflicting controls while deletion is pending, or treat a subsequent edit as cancellation of that deletion. For defense in depth, version path rules and make DELETE conditional on the rule incarnation it originally targeted.

## Revalidation

**Verdict:** true-positive

useDeletePathRule uses deferPatch to remove the rule optimistically while postponing the API DELETE for five seconds. In SharePanel, the visibility Segmented control remains rendered after that optimistic removal and displays the inherited visibility. Selecting a value during the window invokes usePutPathRule, whose PUT is sent immediately and does not locate or cancel the pending deferred commit. The server therefore processes the newer PUT first and the older DELETE when the timer fires. deletePathRule also deletes every site_path_invitations row for the path, so the race loses both the newly selected rule and existing path invitations. pendingPatches only reapplies optimistic cache changes across refetches and provides cancellation to the toast’s undo callback; it has no per-site/path conflict coordination. If the inherited site visibility is less restrictive, the eventual absence of the rule can expose content more broadly than the user’s latest selection. The relevant UI and mutation code remains unchanged since 6866962, making this a genuine HIGH_BUG data-loss and ACL race.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
