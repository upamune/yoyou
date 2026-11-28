# [MEDIUM] Arbitrary room names bypass per-room limits and create unbounded Durable Objects

**File:** [`workers/api/src/platform/realtime.ts`](https://github.com/upamune/yoyou/blob/chore/deepsec/blob/chore/workers/api/src/platform/realtime.ts#L34-L231) (lines 34, 36, 47, 48, 60, 65, 212, 220, 221, 228, 231)
**Project:** yoyou
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `expensive-api-abuse`

## Owners

**Suggested assignee:** `info@serizawa.me` _(via last-committer)_

## Finding

The room name is attacker-controlled and is incorporated directly into the Durable Object name. Each distinct name therefore selects and activates a separate Durable Object and can hold a WebSocket for up to the connection TTL. The connection and per-viewer limits enforced by Room are scoped to one object, so choosing a new room name bypasses them. Unlike db/files/warehouse routes, the rooms route is not covered by the platform rate limiter. Anonymous readers of any public site can consequently create and hold an unbounded number of room objects, causing billable Durable Object activity and potentially exhausting account-level connection or resource limits.

## Recommendation

Apply site-wide and viewer-wide rate limits to room handshakes before acquiring the stub, and enforce a bounded number of active rooms or connections across all room names for a site. Include anonymous viewers by their Cloudflare-provided client IP.

## Revalidation

**Verdict:** true-positive

RoomName validates syntax and length but imposes no bound on how many distinct names a viewer or site may use. objectName incorporates that name into idFromName, and connectRoom fetches the resulting stub, so every distinct room activates a separate Durable Object instance. MAX_PEERS and MAX_CONNECTIONS_PER_VIEWER are enforced only against the connections held by that single object and are reset simply by selecting another room name. preparePlatform calls checkPlatformRate only when limitedApiOf returns db, files, or warehouse; the rooms segment is explicitly outside those limits. An anonymous direct WebSocket client can connect to a public site without a JWT, and omission of Origin is accepted for non-browser clients, so same-origin browser protections do not prevent the abuse. There is also no site-wide connection registry, active-room cap, or alarm that proactively enforces the nominal connection expiration across idle objects. This permits unbounded handshake activity and concurrent room objects up to Cloudflare account limits, making the expensive-resource abuse a true positive at MEDIUM severity.

## Recent committers (`git log`)

- Yu SERIZAWA(@upamune) <info@serizawa.me> (2026-11-16)
