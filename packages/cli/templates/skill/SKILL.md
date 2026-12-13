---
name: yoyou
description: yoyou（Cloudflare 上の小さなホスティング基盤）にサイトを作って公開する。HTML / CSS / JS のフォルダをデプロイすると https://<site>.<ドメイン>/ の URL が返る。サイトの作成・デプロイ・公開範囲の変更・招待、ページから使う DB / ファイル保存 / AI / Warehouse / WebSocket / 閲覧者情報（Identity）の API（同梱クライアント /_yoyou/client.js）を使うときに読む。Use when building, deploying, or sharing a site on yoyou.
---

# yoyou でサイトを作って公開する

yoyou は「フォルダを投げると URL が返る」ホスティング基盤。
サイト = 静的ファイルのフォルダ 1 つで、`https://<site>.<ドメイン>/` で配信される。
ビルドも設定ファイルも要らない。素の HTML / CSS / JS をそのまま置く。

## 進め方

1. サイト用のフォルダを作り、`index.html` を置く（例: `site/index.html`）
   - フレームワークやビルドは使わない。ライブラリが要るなら CDN から ES モジュールで読む
   - データの保存・ファイルのアップロード・AI・リアルタイム通信・閲覧者の情報が要るなら、
     同梱クライアントを `<script type="module">` で `import { yoyou } from "/_yoyou/client.js"` して
     プラットフォーム API を呼ぶ（[client.md](client.md)）。生の `fetch` で呼ぶ書き方は [platform-api.md](platform-api.md)
2. デプロイする
   - MCP の `deploy` ツール: `{ "site": "lunch", "directory": "site" }`
   - または CLI: `yoyou deploy site lunch`
3. 返ってきた URL を伝える。新しいサイトは `private`（持ち主だけ見える）で作られる
4. 頼まれたら公開範囲を変える・人を招待する（下記）

サイト名は小文字英数とハイフン（先頭末尾は英数、63 文字まで）。`admin`・`api`・`www` は使えない。
同じサイト名にデプロイすると新しいリビジョンになる。前のリビジョンは残り、`rollback` で戻せる。

## 公開範囲と招待

| visibility | 見える人                             |
| ---------- | ------------------------------------ |
| `private`  | 持ち主と editor（既定）              |
| `invited`  | 持ち主と、招待したメールアドレスの人 |
| `public`   | インターネットの誰でも               |

- 公開期間: `set_publication { site, publishFrom, publishUntil }`（各日時は UTC の YYYY-MM-DDTHH:mm:ssZ、制限なしは null）。期間外は全パスが private。
- サイト全体: `set_visibility { site, visibility }`
- パス単位の上書き: `set_path_rule { site, path: "/admin/", visibility: "private" }`
- 招待: `invite { site, email, role: "viewer" | "editor" }`（editor はデプロイもできる）。外すのは `uninvite`
- パス単位の招待: `invite { site, email, role, path: "/docs/" }`。そのパス規則が当たるファイルの配信にだけ効く
  （サイト招待は全体に効き、当たる招待のうち強いロールが勝つ）。先に `set_path_rule` で同じ `path` の規則を作っておく
  （規則を外すとそのパスの招待も消える）。デプロイ権限やプラットフォーム API には効かない
- 招待リンク: `create_invite_link { site, role, path?, expiresAt?, maxUses? }` が `url` を返す（**この結果にしか出ない**）。
  開いた人はログイン（Cloudflare Access）のあとで自動的に招待される。既定は 7 日・1 回。
  URL を知っていれば誰でも入れるので、頼まれたときだけ作り、渡す相手を選ぶ。editor のリンクは特に強力（頼まれない限り viewer）。
  `list_invite_links` で使用状況を見て、`revoke_invite_link` でいつでも失効できる
- **頼まれていないのに `public` にしない。** 共有したい相手がいるなら `invited` ＋招待を使う

## 守ること

- サイトのファイルはすべて配信される。API キー・パスワード・個人情報をファイルに書かない
  （AI などのキーが要る機能はプラットフォーム API がサーバー側で持つ）
- サーバー側のコード・cron・独自のバックエンドは作れない。機能はページの JS とプラットフォーム API で作る
- ドットで始まるファイル・フォルダ（`.env`、`.git` など。`.well-known` は除く）と `node_modules` はアップロードされない
- サイト直下の `rev/` と `_yoyou/` は予約済みで、フォルダとして置けない
- 上限: 1 回 900 ファイル、1 ファイル 25MiB、合計 95MB
- プロジェクトのルート（`.git` / `package.json` があり `index.html` が無いフォルダ）はデプロイできない。サイトのファイルだけを入れたフォルダを作る

## プレビューとロールバック

- `deploy` に `activate: false` を付けると、公開中のサイトを切り替えずにアップロードだけする。
  `https://<site>.<ドメイン>/rev/<n>/` で確かめてから `rollback { site, revision: n }` で切り替える
- 公開後に問題があれば `rollback { site }` で 1 つ前に戻す

## MCP ツール

| ツール | 内容 |
| --- | --- |
| `whoami` | 使っているトークンの名前空間・スコープ |
| `list_sites` / `get_site` | サイトの一覧・詳細（リビジョン・パス規則・招待） |
| `create_site` | サイトを作る（デプロイでも自動で作られる） |
| `deploy` | フォルダ（`directory`）か、パスと中身の組（`files`）をデプロイ |
| `rollback` | 現行のリビジョンを付け替える |
| `set_publication` / `set_visibility` / `set_path_rule` / `delete_path_rule` | 公開範囲 |
| `invite` / `uninvite` | 招待（`path` でパス単位） |
| `create_invite_link` / `list_invite_links` / `revoke_invite_link` | 招待リンク（URL は作成時のみ。期限・回数つき、失効できる） |
| `list_tokens` / `issue_token`（`scopes` は必須） / `revoke_token` | トークン管理（admin のトークンだけ） |
| `audit_log` | 監査ログ（admin のトークンだけ） |

MCP が使えないときは CLI を使う: `yoyou deploy <フォルダ> [サイト名]`。
接続先とトークンは環境変数 `YOYOU_API_URL` / `YOYOU_TOKEN` か `yoyou login` で設定する。
トークンをファイルやコミットに書かないこと。
