# yoyou Landing Page

yoyou の概要・エージェント連携（スキルと MCP）・公開範囲・固定 6 点のプラットフォーム API・仕組み・はじめ方を 1 ページで伝える OSS ランディングページ。

`public/index.html` 単体（CSS / JS インライン、依存ゼロ、ビルド不要）で構成しており、Cloudflare Workers Static Assets でそのまま配信できる。

## 手元で確認する

```bash
python3 -m http.server 4321 --directory apps/landing/public
```

ブラウザで `http://localhost:4321/` を開く。

## デプロイ手順

リポジトリの `wrangler.jsonc` には実ドメインを書かない。`apps/landing/wrangler.local.jsonc`（`.gitignore` 済み）を作り、自分のドメインのルートを設定してデプロイする。

```bash
cp apps/landing/wrangler.jsonc apps/landing/wrangler.local.jsonc
```

`apps/landing/wrangler.local.jsonc` に実ルートを追加する（例: `example.com` を自分のドメインへ置き換える）:

```jsonc
{
  "assets": {
    "directory": "./public",
  },
  "compatibility_date": "2026-11-01",
  "name": "yoyou-landing",
  "routes": [{ "pattern": "example.com/*", "zone_name": "example.com" }],
  "workers_dev": false,
}
```

設定できたら `wrangler.local.jsonc` を指定してデプロイする:

```bash
cd apps/landing
npx wrangler deploy --config wrangler.local.jsonc
```

apex ドメインにリクエストを届けるには、Cloudflare の DNS にプロキシ済みのレコード（例: Type `AAAA` / Name `@` / Content `100::` / Proxied）を置いておく。

## Routes

The shipped `wrangler.json` intentionally contains no routes, so the OSS
release stays domain-agnostic. To serve the landing page on your own domain,
copy it to `wrangler.local.jsonc` (git-ignored) and add your routes there,
e.g. { "pattern": "example.com/*", "zone_name": "example.com" }, plus
"not_found_handling": "404-page" inside `assets` so `404.html` is served
for unknown paths.
