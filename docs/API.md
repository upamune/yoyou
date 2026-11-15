# 管理 API

管理 API Worker（`workers/api`）のエンドポイント。サイトの作成・デプロイ・ロールバック、
公開範囲と招待、トークン、監査ログを扱う。サイト内から使うプラットフォーム API
（DB / File / AI / Warehouse / WebSocket / Identity）は [PLATFORM.md](PLATFORM.md) で扱う。
公開範囲と招待が配信でどう効くかは [DELIVERY.md](DELIVERY.md)。

## 認証

すべての `/v1/*` は `Authorization: Bearer <token>` が必要（Cookie は使わない。SPEC 3.6）。
トークンは D1 の `tokens` 表に SHA-256 ハッシュで保存され、失効・期限切れは 401。
`last_used_at`（最終利用時刻）の更新は D1 への書き込みを減らすため、同じトークンで 60 秒に 1 回までにとどめる。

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
| GET | `/v1/sites/:site` | deploy | サイト詳細（リビジョン・パス規則・招待）。招待は share 権限がなければ `null`。削除中なら `deletingAt` に時刻 |
| DELETE | `/v1/sites/:site` | admin | サイトの削除（下記）。消し終えたら 200、R2 に残りがあれば 202 |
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
- 保持数（`REVISION_RETENTION`）を設定していれば、そのあとで古いリビジョンを片付ける（下の「リビジョンの保持」）。
  片付けたリビジョンの番号を `prunedRevisions` で返す（片付けなければ `[]`）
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
  "totalBytes": 1234,
  "prunedRevisions": []
}
```

## リビジョンの保持

API Worker の vars の `REVISION_RETENTION`（0 以上の整数。`.env` に書いて `bun run configure`）で、
デプロイのたびに残すリビジョンの数を決める。既定は `30`。`0` で無制限（何も消さない）。

- 新しい `ready` のリビジョンを N 件と、現行ポインタのリビジョンを残す。それより古い `ready` / `failed` の
  スナップショットを R2 から消し、リビジョンの行も消す（監査ログに `revision.prune`）
- **ロールバックとプレビューができるのは残したリビジョンだけ。** 消したリビジョンへのロールバックは 404
- 現行ポインタのリビジョンは古くても消さない（ロールバックしたまま新しいリビジョンを `?activate=false` で重ねても、
  表示中のサイトは壊れない）
- 消すときは、まず `failed` にして配信とロールバックの対象から外し、R2 から消してから行を消す。R2 で失敗したものは
  `failed` のまま残り、次のデプロイでやり直す。片付けに失敗してもデプロイは成功のまま
- 費用の見積もりは [COST.md](COST.md)

## ロールバック

`POST /v1/sites/:site/rollback` はポインタを既存の `ready` リビジョンへ付け替えるだけで、
ファイルは動かさない。`revision` を省略すると現行の 1 つ前。指定すれば前進にも使える。
本文は空か JSON（壊れた JSON は 400）。
応答は `{ site, revision, previous, url }`（`previous` は切り替える前の現行リビジョン、無ければ `null`）。
付け替え先が `ready` でなければ（保持数を超えて片付けられた・片付けている最中を含む）404 で、ポインタは動かさない
（確かめる文と付け替える文を 1 つにしてあるので、片付けと同時に走っても食い違わない）。

現行ポインタは D1 が正で、配信 Worker も D1 を読む（公開範囲の判定で D1 を引くため）。
R2 の `current.json` は D1 を読み直して書き出す控え。
R2 への書き出しに失敗した（500 が返った）ときは、現行と同じリビジョンを指定して
ロールバックすれば揃え直せる。

## サイトの削除

`DELETE /v1/sites/:site`（admin のみ）は、サイトのデータをすべて消して名前を空ける。

| 置き場 | 消すもの |
| --- | --- |
| D1 | サイト・リビジョン・パス規則・招待・Database の文書・ファイルのメタデータ・表示名（監査ログは残す） |
| R2 | `sites/<site>/`（全リビジョンと現行ポインタ）と `uploads/<site>/`（File uploads の本体） |
| Durable Object | Data warehouse の中身（Durable Object に用意した内部の `clear` をバインディング経由で呼ぶ） |

D1・R2・Durable Object は 1 つのトランザクションでは消せないので、次の順に進める。

1. D1 の `sites.deleting_at` を立てる（監査ログ `site.delete.start`）。以後このサイトは削除中で、
   配信とプラットフォーム API は 404、デプロイ・ロールバック・共有設定の変更・同じ名前での作成は 409
2. 進行中のデプロイ（15 分以内に確保された `uploading` のリビジョン）があれば 409 で止める
3. Data warehouse の中身を消す
4. R2 を消す。1 回の呼び出しで消すのは接頭辞ごとに 20,000 件（一覧 20 ページ）まで。残れば 202。
   アップロード中だったデプロイは仕上げの段階で削除中に気づき、書いたファイルを消して 409 を返す
   （リビジョンは failed になる）。現行ポインタを書いている間に削除が始まったときも、書いたポインタを消す
5. D1 の行をすべて消す（監査ログ `site.delete`）。ここで名前が空く

応答:

```json
{
  "site": "lunch",
  "deleted": true,
  "removedObjects": 42,
  "warehouseCleared": true
}
```

- `deleted: false`（202）なら R2 に残りがある。同じ DELETE をもう一度呼ぶと続きを消す
- `removedObjects` はその呼び出しで R2 から消した数。`warehouseCleared` は Warehouse のバインディングが無ければ `false`

**失敗したとき。** 2〜5 のどこかで失敗したら、サイトは削除中のまま残り（名前は塞がったまま）、
監査ログに `site.delete.failed`（`detail` に失敗した段階 `step`: `begin` / `deploys` / `warehouse` / `objects` / `records`
とエラーの種類 `error`）を書いて、そのエラー（進行中のデプロイなら 409、D1 / R2 / Durable Object の失敗なら 500）を返す。
どの段階も何度やっても同じ結果になるので、**同じ DELETE をやり直せば続きから進む**。
名前が空くのは最後の段階のあとだけなので、同じ名前で作り直したサイトに前の Warehouse の中身やファイルが残ることはない
（Warehouse はさらにサイトの代を覚えていて、作り直したサイトが前の中身を見ない。[PLATFORM.md](PLATFORM.md)）。

## エラー

`{ "error": "<Tag>", "message": "..." }` の形で返す。

| ステータス | error |
| --- | --- |
| 400 | `BadRequest`（入力の検証エラー） |
| 401 | `Unauthorized` |
| 403 | `Forbidden`（スコープ・名前空間の不足） |
| 404 | `NotFound` |
| 409 | `Conflict`（重複・削除中のサイトへの変更・進行中のデプロイがあるときの削除） |
| 413 | `PayloadTooLarge` |
| 500 | `StorageError`（D1 / R2 / Durable Object の失敗。詳細はログのみ） |

## 監査ログの action

`site.create` / `revision.deploy` / `revision.rollback` / `revision.prune` / `site.visibility` / `site.pathRule.put` / `site.pathRule.delete` / `site.invitation.put` / `site.invitation.delete` / `site.delete.start` / `site.delete.failed` / `site.delete` / `token.issue` / `token.revoke`
