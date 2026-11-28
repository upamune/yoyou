# [MEDIUM] Stale connection leave events leak identities to a recreated site

**File:** [`workers/api/src/objects/room.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/objects/room.ts#L89-L308) (lines 89, 283, 290, 298, 301, 308)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-cross-tenant-info-disclosure`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

When a new site incarnation connects, dropStale closes connections belonging to the previous incarnation. The resulting webSocketClose or webSocketError event calls leave(), which obtains the current connections without restricting them to the departing connection's incarnation and passes them to onLeave(). Consequently, participants in the recreated site can receive a leave event containing the previous site's participant ID and display name. If the recreated site is invited or private, peerFor() also includes the previous participant's email address because the new recipient has showEmails enabled. An old connection may remain alive for up to one hour after deletion, making this leak possible when the site name is recreated during that window.

## Recommendation

Only emit leave notifications to connections from the same site incarnation as the departing connection. Before calling onLeave(), filter recipients by exact incarnation equality, treating legacy undefined incarnations as a separate generation, or suppress the event entirely when the departing attachment is stale relative to the newest live incarnation.

## Revalidation

**Verdict:** true-positive

Room Durable Object names include the site name but not its incarnation, so a recreated site reaches the same object and room name. When the first new-incarnation connection arrives, connections(..., newIncarnation) calls dropStale and closes old-incarnation sockets. Their subsequent webSocketClose or webSocketError event calls leave with the old attachment intact. leave then obtains this.connections(ws) without passing the departing attachment’s incarnation, so it can return the replacement site’s live connections. onLeave treats those connections as ordinary recipients and constructs the departing peer through peerFor. For an invited or private replacement site, showEmails is true, so the event includes the old participant’s email as well as their display name and peer ID. A participant can remain attached for the one-hour CONNECTION_TTL_MS, giving a concrete window in which deletion, recreation, and a connection to the same room disclose the identity. Commit 0581bda introduced stale-incarnation closing and publish filtering but left the leave path unfiltered, so this remains a real MEDIUM cross-tenant disclosure.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
