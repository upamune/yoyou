# yoyou Landing Page

AI エージェントでページを公開する流れと公開範囲の選び方を、操作できるサンプルで紹介する。構成図と FAQ、セットアップ手順へのリンクも掲載している。

CSS と JavaScript は `public/index.html` にインラインで記述する。構成図は `public/diagram-icons.svg` と、紙飛行機のイラスト `public/flight.svg` のキツネの顔を参照する。ビルドは不要で、`public/` を Cloudflare Workers Static Assets でそのまま配信できる。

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

The shipped `wrangler.json` intentionally contains no routes, so the OSS release stays domain-agnostic. To serve the landing page on your own domain, copy it to `wrangler.local.jsonc` (git-ignored) and add your routes there, e.g. { "pattern": "example.com/*", "zone_name": "example.com" }, plus "not_found_handling": "404-page" inside `assets` so `404.html` is served for unknown paths.
