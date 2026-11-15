# 管理 API

管理 API Worker（`workers/api`）のエンドポイント。サイトの作成・デプロイ・ロールバック、
公開範囲と招待、トークン、監査ログを扱う。サイト内から使うプラットフォーム API
（DB / File / AI / Warehouse / WebSocket / Identity）は [PLATFORM.md](PLATFORM.md) で扱う。
公開範囲と招待が配信でどう効くかは [DELIVERY.md](DELIVERY.md)。

## 認証

すべての `/v1/*` は `Authorization: Bearer <token>` が必要（Cookie は使わない。SPEC 3.6）。
トークンは D1 の `tokens` 表に SHA-256 ハッシュで保存され、失効・期限切れは 401。

トークンは次の 2 つで権限を絞る。

- **namespaces**: 書けるサイト名のパターン。`*`（全部）、`blog`（完全一致）、`agent-*`（前方一致）、
  `@invited`（後述の招待経由の権限を有効にする予約語）
- **scopes**:
  - `deploy`: サイト作成・デプロイ・ロールバック・閲覧
  - `share`: 公開範囲・パス規則・招待の変更
  - `admin`: 全権（トークン管理・監査ログを含む）

namespaces に `@invited` を持ち、`ownerEmail` 宛てにそのサイトの editor 招待があるトークンは、
名前空間の外でもデプロイ・ロールバックできる（共有設定は変えられない）。
招待された友人に渡すトークンは `namespaces: ["@invited"]` で発行する。
`@invited` を持たないトークン（エージェント用など）は、持ち主のメールアドレスに
招待があっても名前空間の外には書けない。

`admin` は全権で、名前空間にかかわらずトークンの発行（`*` を含む）もできる。

## エンドポイント

| メソッド | パス | 権限 | 内容 |
| --- | --- | --- | --- |
| GET | `/v1/me` | 有効なトークン | トークン自身の情報 |
| GET | `/v1/sites` | deploy | 書けるサイトの一覧 |
| POST | `/v1/sites` | deploy ＋ 名前空間 | サイト作成 `{ name, visibility? }` |
| GET | `/v1/sites/:site` | deploy | サイト詳細（リビジョン・パス規則・招待）。招待は share 権限がなければ `null` |
| POST | `/v1/sites/:site/revisions` | deploy | デプロイ（下記） |
| POST | `/v1/sites/:site/rollback` | deploy | ポインタを戻す `{ revision? }` |
| PUT | `/v1/sites/:site/visibility` | share ＋ 名前空間 | `{ visibility }` |
| PUT | `/v1/sites/:site/path-rules` | share ＋ 名前空間 | `{ path, visibility }`（パス単位の上書き） |
| DELETE | `/v1/sites/:site/path-rules?path=/x/` | share ＋ 名前空間 | パス規則を外す |
| PUT | `/v1/sites/:site/invitations` | share ＋ 名前空間 | `{ email, role: viewer \| editor }` |
| DELETE | `/v1/sites/:site/invitations/:email` | share ＋ 名前空間 | 招待を外す |
| GET | `/v1/tokens` | admin | トークン一覧（ハッシュは返さない） |
| POST | `/v1/tokens` | admin | 発行 `{ name, namespaces, scopes?, ownerEmail?, expiresAt? }`。平文はこの応答でだけ返る |
| DELETE | `/v1/tokens/:id` | admin | 失効 |
| GET | `/v1/audit?site=&limit=` | admin | 監査ログ（新しい順、既定 100・最大 500） |

`visibility` は `public` / `invited` / `private`。新規サイトの既定は `private`。

## デプロイ

`POST /v1/sites/:site/revisions` に `multipart/form-data` でファイルを送る。
**フィールド名がサイト内の相対パス**になる（例: `index.html`、`assets/app.js`）。

```bash
curl -H "Authorization: Bearer $YOYOU_TOKEN" \
  -F "index.html=@site/index.html" \
  -F "assets/app.js=@site/assets/app.js" \
  https://api.example.com/v1/sites/lunch/revisions
```

- サイトが無ければ名前空間の範囲で自動作成する（フォルダを投げるだけで公開まで進む）
- 新しいリビジョン番号を採番し、R2 の `sites/<site>/revisions/<n>/` に不変で保存する
- 既定で現行ポインタ（D1 の `sites.current_revision` と R2 の `sites/<site>/current.json`）を切り替える。
  `?activate=false` ならアップロードだけ行い、`/rev/<n>/` でプレビューできる
- Content-Type は拡張子から決める。`..`・空セグメント・制御文字を含むパスは 400
- サイト直下の `rev/`（プレビュー）と `_yoyou/`（ログイン導線）以下は配信 Worker が使うため置けない（400）
- 上限: 1 回 900 ファイル、1 ファイル 25MiB。本文全体は Workers のリクエスト本体の上限（100MB）に収める（CLI は合計 95MB で断る）

応答例:

```json
{
  "site": "lunch",
  "revision": 3,
  "active": true,
  "url": "https://lunch.example.com/",
  "previewUrl": "https://lunch.example.com/rev/3/",
  "fileCount": 2,
  "totalBytes": 1234
}
```

## ロールバック

`POST /v1/sites/:site/rollback` はポインタを既存の `ready` リビジョンへ付け替えるだけで、
ファイルは動かさない。`revision` を省略すると現行の 1 つ前。指定すれば前進にも使える。
本文は空か JSON（壊れた JSON は 400）。

現行ポインタは D1 が正で、配信 Worker も D1 を読む（公開範囲の判定で D1 を引くため）。
R2 の `current.json` は D1 を読み直して書き出す控え。
R2 への書き出しに失敗した（500 が返った）ときは、現行と同じリビジョンを指定して
ロールバックすれば揃え直せる。

## エラー

`{ "error": "<Tag>", "message": "..." }` の形で返す。

| ステータス | error                                            |
| ---------- | ------------------------------------------------ |
| 400        | `BadRequest`（入力の検証エラー）                 |
| 401        | `Unauthorized`                                   |
| 403        | `Forbidden`（スコープ・名前空間の不足）          |
| 404        | `NotFound`                                       |
| 409        | `Conflict`                                       |
| 413        | `PayloadTooLarge`                                |
| 500        | `StorageError`（D1 / R2 の失敗。詳細はログのみ） |

## 監査ログの action

`site.create` / `revision.deploy` / `revision.rollback` / `site.visibility` / `site.pathRule.put` / `site.pathRule.delete` / `site.invitation.put` / `site.invitation.delete` / `token.issue` / `token.revoke`
