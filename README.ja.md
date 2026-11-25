<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/png/logo-white.png">
    <img src="assets/brand/png/logo-black.png" alt="yoyou" width="120">
  </picture>
</p>

[English](README.md) | 日本語

# yoyou

**フォルダを投げると URL が返ってくる**、自分用の小さなホスティング基盤。
HTML と JS を入れたフォルダを `yoyou deploy` すると、その場で `https://<site>.<自分のドメイン>/` として公開される。
ページの JS からは DB・ファイル保存・AI・WebSocket などの API を `fetch("/_yoyou/api/...")` で呼べるので、
サーバーを書かずに「投票アプリ」や「共有メモ」のような動くサイトが作れる。キーも設定ファイルもサイト側には要らない。

Shopify の社内基盤 [Quick](https://shopify.engineering/quick) の体験を、自分の Cloudflare アカウント
（Workers / R2 / D1 / Durable Objects / Access）の上に再構成した OSS。

## どう動くか

```text
  yoyou deploy ./site lunch
          │  multipart（フォルダの中身そのまま。ビルド不要）
          ▼
  api.example.com ── 管理 API Worker ──► R2: sites/lunch/revisions/3/…（不変のスナップショット）
                                          D1: 現行リビジョン = 3、公開範囲、招待、監査ログ
          │
          └─► https://lunch.example.com/ を返す

  ブラウザ ──► lunch.example.com/*             配信 Worker: サブドメイン → サイト、公開範囲を判定して R2 から返す
          └──► lunch.example.com/_yoyou/api/*  API Worker: サイト側 API（同一オリジン。呼び出し元サイトと閲覧者はサーバーが決める）
```

- **デプロイ** — フォルダをそのまま送るだけ。デプロイごとにリビジョンが増え、ロールバックはポインタを戻すだけ。
  旧版は `/rev/<n>/` でプレビューできる
- **公開範囲** — サイト単位・パス単位で `public`（誰でも）／ `invited`（招待したメールアドレスだけ）／
  `private`（自分と editor だけ）。閲覧者は Cloudflare Access のメール認証（One-time PIN）でログインする
- **サイト側 API** — 固定の 6 点だけ: Database / File uploads / AI / Data warehouse / WebSocket / Identity
  （[docs/PLATFORM.md](docs/PLATFORM.md)）。カスタムバックエンドや cron は足さない。
  ページからは `import { yoyou } from "/_yoyou/client.js"` で読める同梱クライアントで呼べる（ビルド不要）
- **エージェント向け** — `yoyou init` でスキルと MCP の定義を置けば、エージェントに「作って公開して」と頼める。
  エージェントごとに書けるサイトを絞ったトークンを発行し、誰が何を公開したかを監査ログに残す

サイトはサブドメインごとに別オリジンになるので、あるサイトの JS が別のサイトの中身や API を読むことはできない。
仕様の正は [docs/SPEC.md](docs/SPEC.md)。

## はじめる

自分の Cloudflare アカウントとドメインで立てる手順は **[docs/SETUP.md](docs/SETUP.md)**。
R2 / D1 の作成、DNS、Access の設定、`.env` と `npm run configure` による wrangler の設定、
両 Worker のデプロイ、最初の管理トークンの発行までをコマンド付きでたどれる。

```bash
mise install && npm install
cp .env.example .env && $EDITOR .env    # ドメイン、D1 の ID、Access の値
npm run configure                       # → workers/*/wrangler.local.jsonc・apps/admin/wrangler.local.jsonc（コミットしない）
```

ドメインやアカウント ID などの個人値はリポジトリに書かず、`.env`（と生成される `wrangler.local.jsonc`）で与える。
どちらも `.gitignore` 済み。トークンなどの秘密はリポジトリに絶対にコミットしない。

## 使う

CLI は npm の `@upamune/yoyou`（実行には [Node.js](https://nodejs.org/) 24（24.2 以上）が要る）。

```bash
npm install -g @upamune/yoyou     # 公開後。入れずに使うなら npx @upamune/yoyou <コマンド>
```

npm にはまだ公開していない。それまではリポジトリから動かす（`alias yoyou="node $PWD/packages/cli/src/cli.ts"`、
ほかの方法は [docs/RELEASE.md](docs/RELEASE.md#公開前に手元で使う)）。

```bash
yoyou login --api https://api.example.com    # トークンを ~/.config/yoyou/config.json に保存
yoyou deploy ./site lunch                     # → https://lunch.example.com/
yoyou init                                    # エージェント用のスキルと .mcp.json を置く
yoyou sites                                   # 書けるサイトの一覧（show / create / delete もある）
yoyou rollback lunch                          # 現行リビジョンを 1 つ前に戻す
yoyou visibility set lunch invited            # 公開範囲を変える
yoyou invites add lunch alice@example.com     # 招待する
yoyou tokens issue ci --scope deploy --namespace 'ci-*'   # トークンを発行する（admin）
```

ブラウザから管理するなら、`https://admin.example.com/` の管理 Web UI（サイト・リビジョン・公開範囲・招待・招待リンク・
トークン・監査ログ。⌘K とキーボードショートカット付き）を使う。Access でログインするだけで、トークンは要らない
（[docs/SETUP.md](docs/SETUP.md) の手順 9）。

環境変数（`YOYOU_API_URL` / `YOYOU_TOKEN`）でも設定できる。詳細（管理コマンドと MCP ツールの対応を含む）は [docs/CLI.md](docs/CLI.md)、
管理 API（公開範囲・招待・トークン・ロールバック）は [docs/API.md](docs/API.md)。
1 リクエストあたりの D1 / R2 / Durable Object の呼び出し回数と費用の見積もりは [docs/COST.md](docs/COST.md)。

## 構成

| パッケージ | 役割 |
| --- | --- |
| `workers/delivery` | 配信 Worker。サブドメインを R2 のサイト／リビジョンへ解決し、公開範囲を判定する（[docs/DELIVERY.md](docs/DELIVERY.md)） |
| `workers/api` | 管理 API Worker。サイト・リビジョン・トークン管理とプラットフォーム API（[docs/PLATFORM.md](docs/PLATFORM.md)） |
| `apps/admin` | 管理 Web UI（React + Vite の SPA）と、それを `admin.<ドメイン>` で配る Worker。Access のログインで使う（[docs/SETUP.md](docs/SETUP.md) の手順 9） |
| `packages/access` | Cloudflare Access の JWT 検証とログイン Cookie（配信 Worker と API Worker で共有） |
| `packages/client` | ページから使う同梱クライアント。配信 Worker が `/_yoyou/client.js` で配る（[docs/PLATFORM.md](docs/PLATFORM.md)） |
| `packages/cli` | `@upamune/yoyou` CLI（`yoyou deploy` / `init` と管理コマンド）とエージェント向け MCP サーバー（[docs/CLI.md](docs/CLI.md)） |

## 開発

```bash
mise run dev          # API Worker の dev サーバ
mise run dev:admin    # 管理 Web UI の dev サーバ（YOYOU_DEV_TOKEN に手元の admin トークン）
mise run ci           # format / lint / typecheck / test / build の一式
mise run release:check  # CLI の公開前の確認（パック → インストール → 起動。公開手順は docs/RELEASE.md）
```

タスク管理は backlog（`npm:backlog`）で行う。`backlog task list` で一覧、
作業の追加は `backlog task add --title "..." --priority P2`。

## ライセンス

MIT
