# yoyou Landing Page

旅のしおり（招待制）、支出グラフ（非公開）、登壇資料（一般公開）を例に、AI エージェントや CLI でページを公開する流れを紹介する。操作できるプレビューはこのページ内で完結する。「はじめる」では AI エージェントにセットアップを頼むプロンプトを、手順書の URL と一緒にコピーできる。

CSS と JavaScript は `public/index.html` にインラインで記述する。構成図は `public/diagram-icons.svg` と `public/flight.svg#fox-face` を参照する。ビルドは不要で、`public/` を Cloudflare Workers Static Assets でそのまま配信できる。

## 手元で確認する

```bash
python3 -m http.server 4321 --directory apps/landing/public
```

ブラウザで `http://localhost:4321/` を開く。

## 紙飛行機のアニメーション

冒頭では最初に `public/flight.webp` を表示する。紙飛行機が画面に入ると無音の `public/flight.mp4` を読み込み、5 秒の飛行を繰り返す。画面外に出ると自動で停止し、再び表示されると再生を再開する。自動再生が許可されない場合は静止画を表示する。端末で動きを減らす設定を有効にしている場合と JavaScript が無効の場合は、静止画だけを読み込む。

[Blender のシーン](../../assets/brand/3d/yoyou.blend) を編集したら、リポジトリのルートから Blender 5.2、`cwebp`、FFmpeg で書き出す。静止画には先頭フレームを使う。動画には同じポーズに戻る 151 フレーム目を含めない。

```bash
mkdir -p dist/mascot
blender -b assets/brand/3d/yoyou.blend -o "$PWD/dist/mascot/flight-" -f 1
cwebp -q 92 -m 6 -sharp_yuv -alpha_q 100 -resize 1240 932 \
  dist/mascot/flight-0001.png -o apps/landing/public/flight.webp

blender -b assets/brand/3d/yoyou.blend --python-exit-code 1 \
  --python-expr 'import bpy
s = bpy.context.scene
s.render.resolution_x, s.render.resolution_y = 1240, 932
s.cycles.samples, s.cycles.max_bounces = 16, 5
s.cycles.use_adaptive_sampling = s.cycles.use_animated_seed = False' \
  -o "$PWD/dist/mascot/flight-" -a
ffmpeg -framerate 30 -start_number 1 -i dist/mascot/flight-%04d.png \
  -filter_complex "color=c=0xfcfaf4:s=1240x932:r=30,format=rgba[paper];[paper][0:v]overlay=shortest=1:format=rgb,scale=out_color_matrix=bt709,format=yuv420p" \
  -an -c:v libx264 -preset slow -crf 18 -colorspace bt709 -color_primaries bt709 \
  -color_trc bt709 -movflags +faststart -frames:v 150 apps/landing/public/flight.mp4
```

背景色を変更するときは `index.html` の `--paper` に合わせて FFmpeg の `color` も変更する。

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
