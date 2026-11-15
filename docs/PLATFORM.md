# プラットフォーム API（サイト側から使う API）

サイトのページの JS から `fetch`（と `WebSocket`）で呼ぶ API。固定の 6 点（SPEC 1.3）の
**Database / File uploads / AI / Data warehouse / WebSocket / Identity** をここで扱う。
サイト作者はキーも設定ファイルも持たない。ページから相対パスで呼ぶだけで、
呼び出し元サイトと閲覧者はサーバー側が決める。

## 置き場所

API はサイトと**同一オリジン**の `/_yoyou/api/` 以下にある。

```
https://<site>.<BASE_DOMAIN>/_yoyou/api/...
```

- 実体は管理 API と同じ API Worker（`workers/api`）。Workers のルート
  `*.<BASE_DOMAIN>/_yoyou/api/*` をこの Worker に向ける（配信 Worker の `*.<BASE_DOMAIN>/*` より
  具体的なので、このパスだけが API Worker に来る）。`workers/api/wrangler.jsonc` の例を参照
- サイト直下の `_yoyou/` はデプロイで置けない（管理 API が 400 を返す）ので、サイトのファイルと衝突しない
- 同一オリジンなので、ページからは `fetch("/_yoyou/api/db/posts")` のように相対パスで呼べ、
  ログイン済みのブラウザが送る `__Host-yoyou-access` Cookie（ホスト限定）もそのまま届く

## 呼び出し元サイトと閲覧者の同定

| 何を | どう決めるか |
| --- | --- |
| 呼び出し元サイト | リクエストの Host（`<site>.<BASE_DOMAIN>` の `<site>`）。ベースドメイン直下の 1 ラベルで、予約名（`api` / `www`）以外 |
| 閲覧者 | 配信 Worker と同じ Cloudflare Access の JWT。`Cf-Access-Jwt-Assertion` ヘッダか、配信 Worker がログイン導線で発行する `__Host-yoyou-access` Cookie を検証してメールアドレスを得る。Access の `CF_Authorization` は別サイトから押し込めるので使わない（[DELIVERY.md](DELIVERY.md) の「閲覧者の同定」と同じ規則。共通実装は `packages/access`） |

サイトの名前空間は Host で決まり、ページの JS からは変えられない。別サイトの JS は
オリジンが違うので、このサイトの API の応答を読めない（SPEC 3.6 のオリジン分離）。

Access の設定（`ACCESS_TEAM_DOMAIN` / `ACCESS_AUD`）は配信 Worker と同じ値を API Worker にも与える。
未設定なら閲覧者を同定せず、public のサイトを読むことだけができる（安全側に倒れる）。

## 読み書きの可否

サイトの公開範囲（`sites.visibility`）で決める。

| 公開範囲 | 読める（DB の取得・検索・購読、ファイルの取得・一覧、Warehouse の取得・一覧、ルームへの参加と受信、Identity） | 書ける（DB の作成・更新・削除、ファイルのアップロード・削除、Warehouse の書き込み、ルームへの送信、AI、表示名の登録） |
| --- | --- | --- |
| `public` | 誰でも（匿名を含む） | ログインしている人なら誰でも |
| `invited` | 所有者と、viewer / editor として招待された人 | 同左 |
| `private` | 所有者と editor | 同左 |

- 「書ける」は「読めて、かつ Access で同定できた人」。public のサイトでも匿名は読むだけで、
  インターネットからの匿名の書き込みは受けない（書き込みは 401。ページは `/_yoyou/login` に誘導する）。
  AI は費用がかかるので「書ける」と同じ扱いにする
- 読めない・サイトが無いは同じ 404（配信 Worker と同じく、サイトの存在を漏らさない）
- **パス単位の規則（`site_path_rules`）は API には効かない。** API の呼び出しはページのパスに
  結びつかない（閲覧者は開発者ツールから直接呼べる）ため。DB とファイルは、サイト全体の公開範囲で
  読める人全員に見える前提でデータを置くこと。招待した人にだけ DB を使わせたいなら、サイトを
  `invited` にして、見せたくないページをパス規則で `private` にする
- 文書・ファイル単位の権限（「作った人だけ消せる」など）は持たない（Quick と同じく、サイトの
  中は信頼した人どうしの共有空間）

## 別オリジンからの書き込み（CSRF）の拒否

全サイトが同じ親ドメインの下にあるため、別サイトのページからの `fetch` は same-site で、
閲覧者の Cookie（`__Host-yoyou-access`。`SameSite=Lax` は same-site のリクエストを止めない）が付いて届きうる。そこで書き込みのメソッド（GET / HEAD / OPTIONS 以外）と
WebSocket の接続（GET だが、繋がれると別サイトから閲覧者の立場で送受信できてしまう）は

- `Origin` が付いていて、自分のオリジン（`https://<site>.<BASE_DOMAIN>`）と違えば 403
- `Sec-Fetch-Site` が付いていて、`same-origin` でなければ 403

とする。どちらのヘッダも無いのはブラウザ以外のクライアントなので通す。
応答にはすべて `Cross-Origin-Resource-Policy: same-origin`（別オリジンのページに `<img>` などで
埋め込ませない）、`X-Content-Type-Options: nosniff`、`X-Robots-Tag: noindex` を付け、
JSON の応答は `Cache-Control: private, no-store` にする。

## Identity

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/_yoyou/api/identity` | 閲覧者の身元とこのサイトでの立場 |
| PUT | `/_yoyou/api/identity/profile` | 自分の表示名を登録 `{ displayName }`（1〜64 文字、前後の空白は落とす）。サイトごと |

```json
{
  "site": "lunch",
  "email": "friend@example.com",
  "displayName": "ともだち",
  "role": "viewer",
  "canWrite": true,
  "loginUrl": "/_yoyou/login"
}
```

- `email` は Access の JWT のメールアドレス（小文字）。匿名なら `email` / `displayName` / `role` は `null`
- `role` は `owner` / `editor` / `viewer` / `null`（招待されていないログイン済みの人を含む）
- Access の JWT（OTP ログイン）は氏名を持たないので、表示名は本人が登録したものを返す
  （SPEC 2 の「自前プロフィール表で補完」）。表示名はサイトごとに持つ: 全サイト共通にすると、
  どのサイトのページの JS からでも閲覧者の名前を書き換えられ、それが他のサイトにも出てしまうため
- 匿名のときは `loginUrl` に `?next=<戻り先のパス>` を付けて遷移させるとログインできる

## Database

スキーマレスなドキュメント／コレクション。マイグレーションは要らない。
文書の本体は JSON オブジェクトで、応答は次の形。

```json
{
  "id": "9a7Hc2...",
  "data": { "title": "Hello", "status": "draft" },
  "createdAt": "2026-11-15T05:00:00.000Z",
  "updatedAt": "2026-11-15T05:00:00.000Z"
}
```

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/_yoyou/api/db` | コレクションの一覧 `{ collections: [{ name, count }] }` |
| GET | `/_yoyou/api/db/:collection` | 一覧（作成順）。`?order=desc`・`?limit=`（1〜500、既定 100）・`?offset=` |
| POST | `/_yoyou/api/db/:collection` | 作成（ID は自動採番）→ 201 |
| POST | `/_yoyou/api/db/:collection/query` | 検索（下記） |
| GET | `/_yoyou/api/db/:collection/:id` | 取得 |
| PUT | `/_yoyou/api/db/:collection/:id` | 丸ごと置き換え。無ければその ID で作る（`createdAt` は保たれる） |
| PATCH | `/_yoyou/api/db/:collection/:id` | 部分更新（JSON Merge Patch, RFC 7396。`null` を入れたキーは消える） |
| DELETE | `/_yoyou/api/db/:collection/:id` | 削除 `{ deleted: true, id }`。無ければ 404 |

- 一覧・検索の応答は `{ documents: [...], hasMore }`
- コレクション名は英数字・`_`・`-` で 64 文字まで、ID は同じ文字で 128 文字まで
- 1 文書は JSON にして 64KiB まで（PATCH は適用後の大きさで確かめる）。超えると 413
- 1 サイトの文書は 20,000 件まで。上限に達すると新規の作成は 413（既存の置き換え・更新・削除はできる）
- PATCH は D1 の `json_patch` で 1 文で適用するので、同じ文書の別のキーを同時に更新しても失われない
- 書いた人のメールアドレスは記録するが（`created_by` / `updated_by`）、応答には出さない
  （public のサイトでは匿名の読み手に書き手のメールアドレスが漏れるため）。
  必要ならページが Identity で得た値を自分で文書に入れる
- 他サイトの文書には触れない: どの文もサイト名を条件に含み、同じコレクション名・ID でも
  サイトが違えば別の文書になる

### 検索

`POST /_yoyou/api/db/:collection/query` の本文:

```json
{
  "where": [
    { "field": "status", "op": "eq", "value": "published" },
    { "field": "tags", "op": "contains", "value": "lunch" },
    { "field": "votes", "op": "gte", "value": 3 }
  ],
  "orderBy": { "field": "votes", "direction": "desc" },
  "limit": 20,
  "offset": 0
}
```

| op | value | 当たるもの |
| --- | --- | --- |
| `eq` | 文字列・数値・真偽値・`null` | 型も含めて等しい（`"1"` と `1` と `true` は別物）。`null` はフィールドが無い文書にも当たる |
| `ne` | 同上 | `eq` に当たらないもの全部（フィールドが無い文書を含む） |
| `lt` / `lte` / `gt` / `gte` | 文字列か数値 | 同じ型の値どうしで比べる（数値は数値、文字列は辞書順） |
| `in` | 文字列か数値の配列（1〜30 個） | いずれかと等しい |
| `contains` | 文字列・数値・真偽値・`null` | 配列のフィールドで、その値を要素に持つ |

- `field` はトップレベルか、`.` 区切りで 8 段までの入れ子（`author.name`）。英数字と `_`（先頭は数字以外）
- 条件は 10 個まで、すべて AND
- `limit` は 1〜500（既定 100）、`offset` は 0〜1,000,000
- `orderBy.field` にはフィールドのほか `$createdAt` / `$updatedAt` を指定できる。省略時は作成順。
  値が同じなら作成順（`desc` なら新しい順）で並ぶ。型の違う値は SQLite の順（無い・`null` < 数値・真偽値 <
  文字列）で並び、真偽値は 0 / 1 として数値に混ざる
- 条件が D1 のバインド変数の上限（1 クエリ 100）を超えると 400（`in` の値を減らす）

## File uploads

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/_yoyou/api/files` | 一覧（新しい順）`{ files, hasMore }`。`?limit=` / `?offset=` |
| POST | `/_yoyou/api/files` | アップロード（`multipart/form-data` の `file` フィールドに 1 つ）→ 201 |
| GET | `/_yoyou/api/files/:id` | 本体 |
| DELETE | `/_yoyou/api/files/:id` | 削除 `{ deleted: true, id }`。無ければ 404 |

```json
{
  "id": "Qk1x...",
  "name": "menu.png",
  "contentType": "image/png",
  "size": 12345,
  "createdAt": "2026-11-15T05:00:00.000Z",
  "url": "/_yoyou/api/files/Qk1x..."
}
```

- 本体は R2 の `uploads/<site>/<id>`（配信 Worker が読む `sites/` とは別の接頭辞）、
  一覧用のメタデータは D1 の `site_files` に置く
- 1 ファイル 25MiB まで（デプロイと同じ）、1 サイトの合計 1GiB まで（超えると 413）。
  `Content-Length` が上限を超えていれば本体を読む前に断る
- ファイル名はディレクトリ部分と制御文字を落として 255 文字まで
- `url` はそのまま `<img src>` などに使える（同一オリジンなので Cookie が付き、公開範囲どおりに見える）
- アップロードした中身は信用しない。画像（PNG / JPEG / GIF / WebP / AVIF）・音声・動画・PDF・
  プレーンテキストだけを `inline` で返し、それ以外（HTML・SVG・JS など）は
  `Content-Type: application/octet-stream` と `Content-Disposition: attachment` で返す。
  さらに PDF 以外には `Content-Security-Policy: default-src 'none'; sandbox` を付け、
  サイトのオリジンでアップロードされたスクリプトが動かないようにする
- `ETag` を返し、`If-None-Match` が一致すれば 304（`Cache-Control: private, no-cache`）

## AI

ブラウザから LLM を呼ぶためのプロキシ（Workers AI）。モデル・キー・上限はプラットフォームの設定で決まり、
ページは会話を渡すだけ。

| メソッド | パス                  | 内容         |
| -------- | --------------------- | ------------ |
| POST     | `/_yoyou/api/ai/chat` | チャット補完 |

```json
{
  "messages": [
    { "role": "system", "content": "短く答えて" },
    { "role": "user", "content": "今日の候補を 3 つ" }
  ],
  "maxTokens": 300,
  "temperature": 0.7,
  "stream": false
}
```

応答（`stream` が無い・`false`）:

```json
{
  "message": { "role": "assistant", "content": "..." },
  "model": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "usage": { "promptTokens": 25, "completionTokens": 80 }
}
```

- `role` は `system` / `user` / `assistant`。`content` は空でない文字列。1〜50 発言
- `stream: true` なら `text/event-stream` で、差分を `data: {"delta":"..."}`、トークン数を
  `data: {"usage":{...}}`（モデルが返すときだけ）、最後に `data: [DONE]` で送る。
  モデルごとの応答の形の違いはサーバーが吸収する
- `usage` はモデルが返さなければ `null`
- 使えるのはサイトを読めてログインしている人（匿名は 401）

### 設定（運用者）

| 設定 | 既定 | 内容 |
| --- | --- | --- |
| `ai` バインディング（`AI`） | wrangler.jsonc にあり | Workers AI。無ければ AI の API は 503 |
| `AI_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | 使うモデル。空なら 503（AI を切る） |
| `AI_MAX_TOKENS` | `1024` | 1 回の応答の長さの上限。ページの `maxTokens` はこれで頭打ちにする |
| `AI_GATEWAY_ID` | 空 | 経由させる AI Gateway（キャッシュ・ログ・アカウント全体の上限を Gateway 側で持てる） |
| `ratelimits` の `AI_RATE_LIMIT` | 60 秒に 20 回 | 閲覧者ごと（全サイト合わせて）の回数。超えると 429 と `Retry-After: 60` |

### 濫用の防ぎ方

- 本文は 64KiB まで（`Content-Length` が超えていれば読む前に、無くても読んだあとに 413）
- 応答の長さは `AI_MAX_TOKENS` まで
- 回数は Workers の Rate Limiting で閲覧者のメールアドレスごとに数える。サイトごとに数えないのは、
  1 人が多くのサイトを作って上限を増やせないようにするため。Rate Limiting は拠点ごとの近似の
  カウンタなので、厳密な日次の予算が要るなら AI Gateway の上限や Workers AI の利用額の通知を併用する
- ログインしている人だけが使える（インターネットからの匿名の呼び出しを受けない）

## Data warehouse

サイトごとのキー・バリューの置き場。Durable Object（SQLite）に置き、1 サイト = 1 インスタンスの中で
処理が直列になるので、読み書きは強い整合性で効き、加算（increment）を同時に投げても取りこぼさない。

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/_yoyou/api/warehouse` | 一覧（キーの順）`{ entries, cursor }`。`?prefix=` / `?cursor=` / `?limit=`（1〜100、既定 100） |
| GET | `/_yoyou/api/warehouse/:key` | 取得 |
| PUT | `/_yoyou/api/warehouse/:key` | 置く（本文の JSON がそのまま値。オブジェクト・配列・数値・文字列・真偽値・`null`） |
| POST | `/_yoyou/api/warehouse/:key/increment` | 加算 `{ by? }`（既定 1、負も可。本文は空でもよい）。無ければ 0 から |
| DELETE | `/_yoyou/api/warehouse/:key` | 削除 `{ deleted: true, key }`。無ければ 404 |

```json
{ "key": "votes:pizza", "value": 12, "updatedAt": "2026-11-15T05:00:00.000Z" }
```

- 一覧の `entries` は上の形の配列（値も入る）。`cursor` が `null` でなければ、`?cursor=<その値>` で続きを取る
- キーは英数字と `_` `.` `:` `@` `-` で 256 文字まで（`votes:pizza` のように `:` で区切って `prefix` で絞る）
- 値は JSON にして 128KiB まで、1 サイトの合計（キーと値）は 64MiB まで（超えると 413）
- 加算は数値の値だけ（文字列などに足すと 409）
- 読み書きの可否は Database と同じ（公開範囲で読め、ログインしていれば書ける）

### Database との使い分け

|  | Database | Data warehouse |
| --- | --- | --- |
| 置き場 | D1 | Durable Object（SQLite） |
| 形 | コレクションの文書（JSON オブジェクト） | キーと任意の JSON の値 |
| 引き方 | 条件・並び順で検索 | キー（と前方一致） |
| 同時更新 | 文書の置き換え・部分更新 | 加算が取りこぼさず効く |
| 向くもの | 投稿・予約・一覧表示するもの | 投票数・カウンタ・設定・ゲームの状態 |

## WebSocket

Durable Object で、ルーム単位のリアルタイム通信と Database の変更通知を提供する。
ページからは同一オリジンの相対 URL で繋ぐ（Cookie が付くので、閲覧者はサーバーが決める）。

```js
const url = (path) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/_yoyou/api${path}`;
const room = new WebSocket(url("/rooms/lobby"));
```

### ルーム

`GET /_yoyou/api/rooms/:room` を WebSocket で開く。ルーム名は英数字・`_`・`-` で 64 文字まで。
サイトが違えば同じ名前でも別のルーム（1 ルーム = 1 Durable Object、名前は `room:<site>:<room>`）。

|  | 誰が |
| --- | --- |
| 参加して受け取る | サイトを読める人（公開範囲と招待で決まる。読めなければ接続は 404 で失敗する） |
| 送る | そのうちログインしている人。public のサイトの匿名は受け取るだけ |

送るメッセージ（JSON のテキスト）:

```json
{ "type": "message", "data": { "x": 10, "y": 20 } }
{ "type": "message", "to": "<peer id>", "data": "この人にだけ" }
{ "type": "ping" }
```

届くメッセージ:

| type | 中身 | いつ |
| --- | --- | --- |
| `welcome` | `{ self, peers, canSend }` | 繋がった直後（自分と、すでにいる参加者） |
| `join` / `leave` | `{ peer }` | 誰かが入った・抜けた |
| `message` | `{ from, data }` | 誰かが送った（`from` はサーバーが付けるので偽れない） |
| `pong` |  | `ping` への返事（Durable Object を起こさずに返る） |
| `error` | `{ error, message }` | 送ったものが受け付けられなかった（下記） |

- 参加者（`peer`）は `{ id, displayName, email }`。`id` は接続ごとの値、`displayName` は Identity で
  登録した表示名
- **public のサイトでは他の参加者の `email` は `null`**（匿名の参加者にログインした人のメールアドレスが
  漏れるため）。自分の `email` と、invited / private のサイトでは全員の `email` が見える
- `error` の種類: `BadMessage`（JSON でない・形が違う・バイナリ）、`TooLarge`（1 通 64KiB まで）、
  `ReadOnly`（送れない人が送った）、`RateLimited`（1 接続 1 秒に 25 通まで、瞬間的には 50 通。
  超えた分は捨て、超えた最初の 1 回だけ知らせる）、`RoomFull`（1 ルーム 100 接続まで）、
  `TooManyConnections`（1 人が 1 ルームに張れるのは 10 本まで。匿名は接続元の IP ごとに数える）。
  最後の 2 つは知らせたあと close コード 1013 で閉じる
- ルームの中身は保存しない（今いる人どうしの中継だけ）。残したいものは Database / Warehouse に書く
- 誰も送っていない間はハイバネーションで Durable Object がメモリから降りる（接続は保たれる）。
  長く開いておくなら 30 秒ごとくらいに `ping` を送るとよい
- 閲覧者の確認は接続のときに行う。接続の寿命は 1 時間で、過ぎると close コード 4001 で閉じる
  （招待を外したり公開範囲を変えたりした結果を、再接続で反映させるため）。ページは `close` を受けたら
  繋ぎ直す。寿命の間に招待を外しても、その接続は寿命まで残る

### Database の変更通知（購読）

`GET /_yoyou/api/db/:collection` を WebSocket で開くと、そのコレクションの変更が届く
（同じパスの普通の GET は一覧）。読める人なら誰でも購読でき、購読側からは送れない（`ping` は可）。

```json
{ "type": "ready" }
{ "type": "create", "collection": "posts", "document": { "id": "...", "data": { ... }, "createdAt": "...", "updatedAt": "..." } }
{ "type": "update", "collection": "posts", "document": { ... } }
{ "type": "delete", "collection": "posts", "id": "...", "deletedAt": "..." }
```

- `ready` が届いてから一覧を取り直すと、取りこぼしなく最新に追いつける
- PUT は「作ったのか置き換えたのか」を `createdAt` と `updatedAt` が同じかで決める（同じなら `create`）
- 通知は書き込みの応答のあとに送る（届く順は書き込みの順と入れ替わることがある。`updatedAt` と
  `deletedAt` で比べる）。通知の失敗は書き込みを失敗させない
- 1 コレクションの購読は 1,000 接続まで（1 人 10 本まで）。寿命と close コード 4001 はルームと同じ

## エラー

管理 API と同じ `{ "error": "<Tag>", "message": "..." }`。

| ステータス | 場面 |
| --- | --- |
| 400 | 入力の検証エラー（JSON でない、名前・条件が不正など） |
| 401 | 匿名で書き込もうとした（`/_yoyou/login` でログインする） |
| 403 | 別オリジンからの書き込み |
| 404 | サイトが無い・読めない・文書やファイルが無い |
| 409 | Warehouse で数値でない値に加算しようとした |
| 413 | 文書・ファイル・Warehouse の値・AI の本文の大きさ、またはサイトの文書数・ファイルや Warehouse の合計が上限を超えた |
| 429 | AI の回数の上限（`Retry-After` の秒数だけ待つ） |
| 500 | D1 / R2 / Durable Object の失敗（詳細はログのみ） |
| 502 | Workers AI の失敗（詳細はログのみ） |
| 503 | その機能がこの環境で設定されていない（AI のモデル、Durable Object のバインディング） |

## ページからの使用例

```js
const api = (path, init = {}) =>
  fetch(`/_yoyou/api${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  }).then(async (res) => {
    if (res.status === 401) {
      location.href = `/_yoyou/login?next=${encodeURIComponent(location.pathname)}`;
    }
    if (!res.ok) throw new Error((await res.json()).message);
    return res.json();
  });

const me = await api("/identity");
const post = await api("/db/posts", {
  method: "POST",
  body: JSON.stringify({ title: "Hello", author: me.email }),
});
const { documents } = await api("/db/posts/query", {
  method: "POST",
  body: JSON.stringify({
    where: [{ field: "author", op: "eq", value: me.email }],
  }),
});

// ファイルは FormData で（Content-Type はブラウザに任せる）
const form = new FormData();
form.append("file", input.files[0]);
const file = await fetch("/_yoyou/api/files", {
  method: "POST",
  body: form,
}).then((r) => r.json());
img.src = file.url;

// AI
const { message } = await api("/ai/chat", {
  method: "POST",
  body: JSON.stringify({
    messages: [{ role: "user", content: "お昼の候補を 3 つ" }],
  }),
});

// Warehouse: 投票（同時に押されても取りこぼさない）
const { value: votes } = await api("/warehouse/votes:pizza/increment", {
  method: "POST",
});

// WebSocket: カーソル共有
const ws = new WebSocket(`wss://${location.host}/_yoyou/api/rooms/cursors`);
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.type === "message") moveCursor(msg.from.id, msg.data);
};
addEventListener("pointermove", (e) =>
  ws.send(
    JSON.stringify({ type: "message", data: { x: e.clientX, y: e.clientY } })
  )
);

// Database の購読
const live = new WebSocket(`wss://${location.host}/_yoyou/api/db/posts`);
live.onmessage = (event) => render(JSON.parse(event.data));
```

## まだ無いもの

- AI 以外のレート制限（SPEC 1.6 の悪用対策）。DB / File / Warehouse はサイトごとの件数・容量の上限、
  WebSocket は接続ごとの送信の上限だけを持つ
- AI の画像生成など、チャット以外のモデル
- Data warehouse の外部接続（BigQuery などからの取り込み）。今はサイトごとのキー・バリューの置き場だけ
- 購読の絞り込み（条件に合う文書だけの通知）
- ファイルの Range リクエスト（206）。Safari での動画・音声のシーク再生に要る
- サイトを消したときの R2 の `uploads/<site>/` と Data warehouse の Durable Object の掃除
  （R2 の削除に失敗した本体の回収を含む。同じ名前でサイトを作り直すと Warehouse の中身が残っている）
- 同梱のクライアントライブラリ（`quick.db` 風のラッパー）: `init` のスキル同梱と合わせて検討する
