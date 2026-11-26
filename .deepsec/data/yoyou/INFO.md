# yoyou

## What this codebase does

Self-hosted static site hosting and lightweight platform backend on Cloudflare (Workers, R2,
D1, Durable Objects, Cloudflare Access) written in TypeScript with Effect and Hono. Static
folders deploy via CLI/MCP (`packages/cli`) or admin SPA (`apps/admin`) to immutable R2
revisions served at per-site subdomains (`<site>.<BASE_DOMAIN>`) by `workers/delivery` with
per-site/per-path ACLs (`public` / `invited` / `private`). Pages call six fixed same-origin
platform APIs (`/_yoyou/api/*` in `workers/api`: DB, Files, AI proxy, Warehouse DO, WebSocket
rooms/subscriptions, Identity) via `packages/client`; no custom backends or cron exist.

## Auth shape

- **Viewer identity (`packages/access`)**: `identifyViewer` verifies Cloudflare Access RS256
  JWTs from `Cf-Access-Jwt-Assertion` or the host-locked `__Host-yoyou-access` cookie
  (`resolveViewer` rejects conflicts; `CF_Authorization` is never trusted). `identifyLogin`
  accepts only the assertion header for `/_yoyou/auth` (with `matchesLoginState`) and admin
  session exchange, while `sharesAudience` blocks `ADMIN_ACCESS_AUD` / `ACCESS_AUD` overlap.
- **Management API tokens (`workers/api`)**: `/v1/*` middleware authenticates SHA-256-hashed
  Bearer tokens (`authenticate`, `parseBearer`, `hashToken`) into a `Principal` with scopes
  (`deploy`, `share`, `admin`) and `namespaces` (`*`, `foo-*`, exact, or `@invited`). Handlers
  gate on `requireScope`, `requireDeploy`, and `requireShare`, writing `auditStatement` in D1.
- **Admin session & proxy (`apps/admin`, `workers/api`)**: `POST /v1/session` (`exchangeSession`)
  exchanges an `ADMIN_ACCESS_AUD` assertion for a 15-minute `kind: "session"` Bearer token
  scoped by `ADMIN_EMAILS` (`admin` vs `deploy` + `@invited`). `proxyApi` forwards only
  `/api/v1/*` after `isSameOrigin`, stripping cookies and passing `cf-access-jwt-assertion`
  only to `/v1/session`.
- **Site delivery & platform APIs (`workers/delivery`, `workers/api`)**: Per-site subdomains
  enforce origin isolation (`parseSiteSubdomain` / `siteFromHost`). Delivery checks
  `effectiveVisibility`, `previewVisibility` (raising `/rev/<n>/` `public` drafts to `invited`),
  and `invitedRole`; platform APIs enforce `isCrossOriginWrite`, `resolveAccess` (`canRead`
  returns 404 to hide existence), and `requireWrite` (logged-in viewers only) for writes/AI.
- **Agent CLI/MCP boundaries (`packages/cli`)**: `yoyou mcp` calls management APIs with the
  configured Bearer token without elevating privileges, intentionally omits site deletion
  (`deleteSite` is admin CLI/UI only), and confines `deploy` directories via `resolveDirectory`.

## Threat model

Highest-impact risk is management takeover or cross-site theft across subdomains sharing
`BASE_DOMAIN`—via sibling-site `CF_Authorization` cookie tossing, `ADMIN_ACCESS_AUD`/`ACCESS_AUD`
overlap yielding `admin` sessions, or same-site cross-origin CSRF against `/api/v1/*` or
`/_yoyou/api/*`. Next is breaking site/path ACLs or tenant isolation: reading `private`/`invited`
sites or `/rev/<n>/` drafts, accessing another site's D1/R2/DO state or stale data from a
recreated site incarnation, or leaking plaintext API/invite-link tokens (stored as SHA-256).
Secondary risks are unbounded AI proxy spend (`OLLAMA_API_KEY` leakage, model allowlist bypass)
and prompt-injected MCP agents publishing outside the workspace or deleting sites.

## Project-specific patterns to flag

- **Authorizing with `peekViewerEmail`**: `peekViewerEmail` decodes unverified JWT claims only
  to prefetch D1 invitations in parallel; ACL/role decisions must use `identifyViewer` /
  `identifyLogin` and confirm the prefetched email matches.
- **Missing site or incarnation scoping in D1 / R2 / DO**: Platform queries, `sites/<site>/` or
  `uploads/<site>/` keys, and Durable Object stubs (`Room`, `Warehouse`) must scope by
  `access.site`, check `deleting_at IS NULL`, and enforce `incarnation` (`sites.created_at`).
- **Cross-origin same-site mutations or cookie trust**: Any `/_yoyou/api/*`, `/_yoyou/join/*`,
  `/_yoyou/logout`, or `/api/v1/*` handler accepting mutations/WebSockets without
  `isCrossOriginWrite`, `isSameOrigin`, `isTopLevelNavigation`, or `isFirstParty`—or trusting
  `CF_Authorization` directly—exposes sibling-subdomain CSRF or cookie tossing.
- **Management mutations missing scope/namespace/audit**: `/v1/*` mutations must enforce
  `requireScope` / `requireDeploy` / `requireShare` (never letting `@invited` grant `share`, or
  exposing `deleteSite` to non-admins/MCP) and pair writes with `auditStatement` in D1 batches.
- **Unbounded AI, uploads, or redirects**: AI routes must preserve `requireWrite`, `pickModel`
  allowlists (`AI_MODEL`/`AI_MODELS`, `OLLAMA_MODEL`/`OLLAMA_MODELS`), and `AI_MAX_TOKENS` caps;
  uploads outside `INLINE_TYPES` must stay `attachment`; redirects must use `safeNextUrl`.

## Known false-positives

- **Intended-public endpoints**: `GET /health`, `GET /_yoyou/client.js` (shared client bundle,
  skips D1/auth), `GET /_yoyou/login` (pre-Access entry), `public` site delivery and read-only
  `/_yoyou/api/*` reads on `public` sites, and `apps/landing`.
- **Dev-only admin auth shim**: `devSessionPlugin` in `apps/admin/vite.config.ts`
  (`apply: "serve"`) exchanges `YOYOU_DEV_TOKEN` at `/api/v1/session` locally without Access
  and is excluded from production builds (`apps/admin/worker/`).
- **Internal Durable Object trust header**: `workers/api/src/objects/room.ts` trusts
  `ATTACHMENT_HEADER` because Durable Object instances are reachable only via Worker bindings
  from `connectRoom`, never directly from external HTTP.
- **Bootstrap CLI script**: `workers/api/scripts/bootstrap-token.ts` prints an escaped
  `wrangler d1 execute` SQL command for one-time local bootstrap; it never runs in a Worker.
- **Tests and generated client bundle**: `*.test.ts`, `*.test.tsx`, `*.stories.tsx`,
  `**/testing/**`, and `workers/delivery/src/client-script.generated.ts`.
