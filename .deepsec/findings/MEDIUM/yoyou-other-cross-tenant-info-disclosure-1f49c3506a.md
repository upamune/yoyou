# [MEDIUM] Closing stale sockets broadcasts the previous tenant's identity to the recreated site

**File:** [`workers/api/src/platform/room-protocol.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/room-protocol.ts#L219-L226) (lines 219, 223, 225, 226)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-cross-tenant-info-disclosure`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

`onLeave` sends the departing peer to every supplied peer without requiring their incarnations to match. When a new incarnation connects, `Room.dropStale` closes old sockets. Their later `webSocketClose` callbacks obtain a `rest` list containing the new incarnation and call `onLeave` with the old attachment. Consequently the recreated site's clients receive a `leave` event containing the previous tenant's peer ID and display name; for an invited or private new site, `peerFor` also exposes the previous user's email because the recipient's `showEmails` flag is true.

## Recommendation

Only generate join/leave deliveries between attachments with the same defined incarnation. The Room close handler should also suppress `onLeave` entirely when the departing attachment is stale relative to the remaining connections.

## Revalidation

**Verdict:** true-positive

A new-incarnation connection causes Room.fetch to call dropStale, which closes and removes old-incarnation sockets from the peer set used for the new join. The implementation itself documents that closing these sockets leads to webSocketClose, and the closing handshake can complete after the new socket has been accepted. webSocketClose calls leave, which obtains rest through connections(ws) without passing an expected incarnation. The new site's sockets are therefore included in rest, and onLeave has no incarnation comparison before constructing deliveries. peerFor uses the recipient's showEmails flag, so a recipient on a private or invited replacement site receives the previous participant's email in addition to their peer ID and display name. An old client can ensure the relevant ordering by completing the server-initiated close handshake only after the replacement connection has joined. The old connection is prevented from continuing normal messaging, but the cross-incarnation leave event and identity disclosure remain real, making the stated MEDIUM severity appropriate.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
