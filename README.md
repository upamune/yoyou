<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/png/logo-white.png">
    <img src="assets/brand/png/logo-black.png" alt="yoyou" width="120">
  </picture>
</p>

English | [日本語](README.ja.md)

# yoyou

**Drop a folder, get a URL back** — a small personal hosting platform.
Run `yoyou deploy` on a folder containing HTML and JS, and it is published immediately at `https://<site>.<your-domain>/`.
From page JS, you can call APIs for a database, file storage, AI, WebSocket, and more with `fetch("/_yoyou/api/...")`,
so you can build working sites like a voting app or shared notes without writing a server. No keys or config files are needed on the site side.

An open-source project that rebuilds the experience of Shopify's internal platform [Quick](https://shopify.engineering/quick)
on top of your own Cloudflare account (Workers / R2 / D1 / Durable Objects / Access).

## How it works

```text
  yoyou deploy ./site lunch
          │  multipart (folder contents as-is; no build required)
          ▼
  api.example.com ── Management API Worker ──► R2: sites/lunch/revisions/3/… (immutable snapshot)
                                               D1: current revision = 3, visibility, invites, audit log
          │
          └─► returns https://lunch.example.com/

  Browser ──► lunch.example.com/*             Delivery Worker: subdomain → site, checks visibility, serves from R2
         └──► lunch.example.com/_yoyou/api/*  API Worker: site-side API (same-origin; server determines caller site and viewer)
```

- **Deploys** — Just upload a folder as-is. Each deploy increments the revision, and rolling back simply moves the pointer back.
  Older revisions can be previewed at `/rev/<n>/`.
- **Visibility** — Per-site and per-path: `public` (anyone), `invited` (invited email addresses only), or
  `private` (only you and editors). Viewers sign in via Cloudflare Access email authentication (One-time PIN).
- **Site-side APIs** — Strictly a fixed set of 6: Database / File uploads / AI / Data warehouse / WebSocket / Identity
  ([docs/PLATFORM.md](docs/PLATFORM.md)). No custom backends or cron jobs will be added.
  Pages can call them through the bundled client via `import { yoyou } from "/_yoyou/client.js"` (no build required).
- **For agents** — Run `yoyou init` to place the skills and MCP config, then ask an agent to build and publish a site.
  Issue per-agent tokens restricted to specific writable sites, and the audit log records who published what.

Each site is served on its own subdomain and therefore has its own origin, so JavaScript on one site cannot read another site's contents or APIs.
The canonical specification is [docs/SPEC.md](docs/SPEC.md).

## Getting started

See **[docs/SETUP.md](docs/SETUP.md)** for instructions on setting this up with your own Cloudflare account and domain.
It walks through creating R2 / D1, configuring DNS and Access, generating wrangler configs via `.env` and `npm run configure`,
deploying both Workers, and issuing the first admin token, with exact commands for each step.

```bash
mise install && npm install
cp .env.example .env && $EDITOR .env    # domain, D1 ID, Access values
npm run configure                       # → workers/*/wrangler.local.jsonc and apps/admin/wrangler.local.jsonc (not committed)
```

Personal values such as your domain and account ID are never written into the repository; pass them via `.env` (and the generated `wrangler.local.jsonc`).
Both are already in `.gitignore`. Never commit tokens or other secrets to the repository.

## Usage

The CLI is `@upamune/yoyou` on npm (requires [Node.js](https://nodejs.org/) 24, version 24.2 or later).

```bash
npm install -g @upamune/yoyou     # once published; or run without installing via npx @upamune/yoyou <command>
```

It has not been published to npm yet. Until then, run it from the repository (`alias yoyou="node $PWD/packages/cli/src/cli.ts"`;
see [docs/RELEASE.md](docs/RELEASE.md#公開前に手元で使う) for other ways).

```bash
yoyou login --api https://api.example.com    # saves the token to ~/.config/yoyou/config.json
yoyou deploy ./site lunch                     # → https://lunch.example.com/
yoyou init                                    # writes agent skills and .mcp.json
yoyou sites                                   # lists writable sites (also supports show / create / delete)
yoyou rollback lunch                          # rolls back the current revision by one
yoyou visibility set lunch invited            # changes visibility
yoyou invites add lunch alice@example.com     # invites a user
yoyou tokens issue ci --scope deploy --namespace 'ci-*'   # issues a token (admin)
```

To manage from a browser, use the Admin Web UI at `https://admin.example.com/` (sites, revisions, visibility, invites, invite links,
tokens, and audit logs, with ⌘K and keyboard shortcuts). Just sign in with Access — no token required
(Step 9 of [docs/SETUP.md](docs/SETUP.md)).

You can also configure the CLI via environment variables (`YOYOU_API_URL` / `YOYOU_TOKEN`). See [docs/CLI.md](docs/CLI.md) for details
(including the mapping between management commands and MCP tools), and [docs/API.md](docs/API.md) for the Management API
(visibility, invites, tokens, and rollbacks).
See [docs/COST.md](docs/COST.md) for per-request D1 / R2 / Durable Object call counts and cost estimates.

## Structure

| Package | Role |
| --- | --- |
| `workers/delivery` | Delivery Worker. Resolves subdomains to R2 sites/revisions and enforces visibility ([docs/DELIVERY.md](docs/DELIVERY.md)) |
| `workers/api` | Management API Worker. Site, revision, and token management plus the platform APIs ([docs/PLATFORM.md](docs/PLATFORM.md)) |
| `apps/admin` | Admin Web UI (React + Vite SPA) and the Worker that serves it on `admin.<domain>`. Uses Access sign-in (Step 9 of [docs/SETUP.md](docs/SETUP.md)) |
| `packages/access` | Cloudflare Access JWT verification and login cookies (shared by the Delivery Worker and API Worker) |
| `packages/client` | Bundled client for use from pages, served by the Delivery Worker at `/_yoyou/client.js` ([docs/PLATFORM.md](docs/PLATFORM.md)) |
| `packages/cli` | `@upamune/yoyou` CLI (`yoyou deploy` / `init` and management commands) and the MCP server for agents ([docs/CLI.md](docs/CLI.md)) |

## Development

```bash
mise run dev          # API Worker dev server
mise run dev:admin    # Admin Web UI dev server (set YOYOU_DEV_TOKEN to a local admin token)
mise run ci           # full format / lint / typecheck / test / build suite
mise run release:check  # pre-publish CLI check (pack → install → run; see docs/RELEASE.md for publishing)
```

Task tracking uses backlog (`npm:backlog`). Run `backlog task list` to list tasks,
and `backlog task add --title "..." --priority P2` to add one.

## License

MIT
