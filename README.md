# yoyou

フォルダを投げると URL が返る、小さなホスティング基盤の Cloudflare 実装。
Shopify の社内基盤 Quick の体験（デプロイの手軽さと、サイト側が使える固定の
プラットフォーム API）を、Cloudflare Workers / R2 / D1 の上に再構成する。

- サイトは `https://<site>.<BASE_DOMAIN>/` のサブドメインで配信される
- サイト側 API は固定の 6 点（Database / File uploads / AI / Data warehouse / Websockets / Identity）
- ページ単位の公開範囲（public / invited / private）と、メールアドレス単位の招待（viewer / editor）
- デプロイごとのリビジョン管理（不変スナップショット＋ポインタ切替）

仕様の正は [docs/SPEC.md](docs/SPEC.md)。

## 構成

| パッケージ | 役割 |
| --- | --- |
| `workers/delivery` | 配信 Worker。サブドメインを R2 のサイト／リビジョンへ解決し、公開範囲を判定する（[docs/DELIVERY.md](docs/DELIVERY.md)） |
| `workers/api` | 管理 API Worker。サイト・リビジョン・トークン管理とプラットフォーム API（[docs/PLATFORM.md](docs/PLATFORM.md)） |
| `packages/access` | Cloudflare Access の JWT 検証（配信 Worker と API Worker で共有） |
| `packages/cli` | `@upamune/yoyou` CLI（`yoyou deploy` / `init`）とエージェント向け MCP サーバー（[docs/CLI.md](docs/CLI.md)） |

## 前提

- [mise](https://mise.jdx.dev/)（ツールとタスクの管理）
- 自分の Cloudflare アカウントと、配信に使うドメイン

## セットアップ

```bash
mise install
bun install
```

Cloudflare 側に R2 バケット（`yoyou-sites`）と D1 データベース（`yoyou`）を作り、
`workers/api/wrangler.jsonc` の `database_id` を自分の ID に差し替える。
プラットフォーム API（サイトのページから使う DB / File / AI / Warehouse / WebSocket / Identity）で
閲覧者を同定するため、API Worker には Cloudflare Access のチームドメインと AUD
（`ACCESS_TEAM_DOMAIN` / `ACCESS_AUD`）を与え、ルート `*.<BASE_DOMAIN>/_yoyou/api/*` を API Worker に向ける
（[docs/PLATFORM.md](docs/PLATFORM.md)）。AI は Workers AI（モデルは `AI_MODEL`）、Warehouse と WebSocket は
Durable Objects を使う。どちらも `workers/api/wrangler.jsonc` に定義済みで、初回の `wrangler deploy` で作られる
（AI を使わないなら `AI_MODEL` を空にする）。
ドメインやアカウント ID などの個人値はコードに書かず、wrangler の設定と
環境変数（`.env.example` 参照）で与える。シークレットは `wrangler secret` で入れ、
リポジトリには絶対にコミットしない。

D1 にスキーマを入れ、最初の管理トークンを作る:

```bash
cd workers/api
bunx wrangler d1 migrations apply yoyou --remote   # ローカルは --local
bun run token:bootstrap -- --email you@example.com
# 表示された wrangler d1 execute コマンドを実行して登録する
```

トークンの平文は手元で生成して一度だけ表示し、D1 にはハッシュだけを保存する。
2 本目以降（エージェント用など）は、このトークンで `POST /v1/tokens`（MCP なら `issue_token`）から発行する。
管理 API の一覧は [docs/API.md](docs/API.md)。

## 使う

```bash
yoyou login --api https://api.<BASE_DOMAIN>    # トークンを ~/.config/yoyou/config.json に保存
yoyou deploy ./site lunch                       # → https://lunch.<BASE_DOMAIN>/
yoyou init                                      # エージェント用のスキルと .mcp.json を置く
```

環境変数（`YOYOU_API_URL` / `YOYOU_TOKEN`）でも設定できる。詳細は [docs/CLI.md](docs/CLI.md)。

## 開発

```bash
mise run dev          # API Worker の dev サーバ
mise run ci           # format / lint / typecheck / test / build の一式
```

タスク管理は backlog（`npm:backlog`）で行う。`backlog task list` で一覧、
作業の追加は `backlog task add --title "..." --priority P2`。

## ライセンス

MIT
