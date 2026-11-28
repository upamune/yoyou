# [MEDIUM] Legacy WebSocket connections can survive site recreation and join the new tenant

**File:** [`workers/api/src/platform/room-protocol.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/room-protocol.ts#L77-L395) (lines 77, 364, 369, 391, 395)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `auth-bypass`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The serialized attachment makes `incarnation` optional for connections created before incarnation tracking was introduced. `isStaleConnection` only rejects a connection when that field is present, so an attachment without it is never considered stale. When a site is deleted and recreated within the connection's one-hour lifetime, `Room.fetch` calls `dropStale` with the new incarnation but retains the legacy connection in `existing`; `onJoin` then mixes it with the new site's peers. The old connection can receive the new site's joins and messages and, if its persisted `canSend` flag is true, send messages into the new tenant. This requires a live pre-migration connection, but the schema and comments explicitly preserve such connections across Durable Object hibernation.

## Recommendation

When a current incarnation is known, treat attachments without an incarnation as stale and close them before constructing the peer list. Alternatively, make the field mandatory and explicitly close undecodable legacy sockets during migration rather than silently retaining them.

## Revalidation

**Verdict:** true-positive

The Attachment schema deliberately accepts serialized connections without an incarnation, and isStaleConnection returns false whenever that field is absent. During an upgrade from the pre-incarnation implementation, such a hibernated socket therefore survives dropStale even when a connection carrying the recreated site's newer incarnation arrives. Room.fetch includes the legacy attachment in existing, so onJoin exposes the new and legacy peers to each other. Subsequent webSocketMessage handling also retains the legacy socket because connections() computes the newest defined incarnation but still does not reject attachments without one; a persisted canSend value then permits messages into the replacement site's room. The internal attachment header cannot be forged externally, and current attachmentFor always supplies an incarnation, so exploitation is limited to genuine pre-migration sockets. Such sockets also have a nominal one-hour lifetime, requiring the code upgrade and site deletion/recreation to occur in that window. This is a real authorization failure under the explicitly supported migration state, but those substantial temporal prerequisites make MEDIUM more appropriate than HIGH.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
