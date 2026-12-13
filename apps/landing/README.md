# yoyou Landing Page

AI エージェントでページを公開する流れと公開範囲の選び方を、操作できるサンプルで紹介する。構成図と FAQ、セットアップ手順へのリンクも掲載している。

CSS と JavaScript は `public/index.html` にインラインで記述する。構成図は `public/diagram-icons.svg` と、紙飛行機のイラスト `public/flight.svg` のキツネの顔を参照する。ビルドは不要で、`public/` を Cloudflare Workers Static Assets でそのまま配信できる。

## 手元で確認する

```bash
python3 -m http.server 4321 --directory apps/landing/public
```

ブラウザで `http://localhost:4321/` を開く。

## main からの自動デプロイ

[CI](../../.github/workflows/ci.yml) の `deploy-landing` は、設定を有効にしたリポジトリで、`main` の push または手動実行時に動く。7 つの検査が通り、対象コミットが現在の `main` の先頭であることを確認してから、既存の `yoyou-landing` Worker を更新する。PR とフォークでは公開しない。

`public/` と `wrangler.json` の内容から作った識別子を Cloudflare のデプロイメッセージに記録する。現在のデプロイと一致すればアップロードしない。初回は、すでにマージ済みの LP も公開対象になる。新しいバージョンには実行ごとに固有のタグを付け、同じタグを指定して公開する。ルート、DNS、ほかの Worker は変更しない。

### 初回設定

1. Cloudflare で対象の Worker と本番ドメインの接続を確認する。Workers Builds など、別の仕組みでも同じ Worker を自動公開している場合は、公開経路を一つに絞る。
2. GitHub の **Settings → Environments** に `landing-production` を作成する。**Deployment branches and tags** で **Selected branches and tags** を選び、ブランチ `main` だけを許可する。タグは許可しない。書き込み権限を持つ人が複数いる場合は、`main` のルールセットで PR とコードオーナーのレビューを必須にする。
3. 対象 Cloudflare アカウントに限定した専用 API トークンを作成し、権限は **Account → Workers Scripts → Edit** のみにする。この権限は同一アカウントのほかの Worker にも及ぶ。DNS・ルートの編集権限や Global API Key は使わない。
4. `landing-production` の **Environment secrets** に `LANDING_CLOUDFLARE_ACCOUNT_ID` と `LANDING_CLOUDFLARE_API_TOKEN` を登録する。リポジトリや組織の共通シークレットに同名の値を置かない。
5. **Settings → Secrets and variables → Actions → Variables** の **Repository variables** に `LANDING_AUTO_DEPLOY` を `true` として登録する。停止するときはこの変数を削除する。
6. 初回の反映や失敗後の再試行は **Actions → CI → Run workflow** から `main` を選ぶ。Cloudflare の Deployments と本番ページを確認する。

## 手動での初期構築

既存の Worker がない場合や初めて独自ドメインを設定する場合は、リポジトリのルートからローカル設定を作る。実ドメインは Git 管理外の `wrangler.local.jsonc` にだけ記載する。

```bash
cp apps/landing/wrangler.json apps/landing/wrangler.local.jsonc
```

`apps/landing/wrangler.local.jsonc` で `example.com` を自分のドメインに置き換える。

```jsonc
{
  "assets": {
    "directory": "./public",
    "not_found_handling": "404-page",
  },
  "compatibility_date": "2026-11-01",
  "name": "yoyou-landing",
  "routes": [{ "pattern": "example.com/*", "zone_name": "example.com" }],
  "workers_dev": false,
}
```

Cloudflare の DNS にプロキシ済みのレコードがあることを確認し、ローカル設定を指定して公開する。

```bash
npm ci
./node_modules/.bin/wrangler deploy --config apps/landing/wrangler.local.jsonc
```
