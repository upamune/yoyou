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
- ページからは同梱クライアント（`/_yoyou/client.js`。下の「同梱クライアント」）で呼ぶのが基本。
  生の `fetch` / `WebSocket` でも呼べる

## 呼び出し元サイトと閲覧者の同定

| 何を | どう決めるか |
| --- | --- |
| 呼び出し元サイト | リクエストの Host（`<site>.<BASE_DOMAIN>` の `<site>`）。ベースドメイン直下の 1 ラベルで、予約名（`admin` / `api` / `www`）以外 |
| 閲覧者 | 配信 Worker と同じ Cloudflare Access の JWT。`Cf-Access-Jwt-Assertion` ヘッダを優先し、無い・検証に通らなければ配信 Worker がログイン導線で発行する `__Host-yoyou-access` Cookie を検証してメールアドレスを得る。ヘッダと Cookie が別人を指すときは同定しない。Access の `CF_Authorization` は別サイトから押し込めるので使わない（[DELIVERY.md](DELIVERY.md) の「閲覧者の同定」と同じ規則。共通実装は `packages/access`） |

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
- 読めない・サイトが無いは同じ 404（配信 Worker と同じく、サイトの存在を漏らさない）。
  削除中のサイト（[API.md](API.md) の「サイトの削除」）も無いサイトと同じ 404。
  Database・プロフィール・File uploads・購読登録のすべての D1 の読み書きは、同じ SQL 文の中でサイトの代
  （`sites.created_at` と `deleting_at IS NULL`）を原子的に確かめる。リクエストを保持したままサイトが削除・
  同名で作り直されても、前のサイト向けの認可で新しいサイトのデータを読み書きできず 404 になる。
  ファイルのアップロードも D1 への記録時にサイトの代を原子的に確かめ、一致しなければ直前に R2 へ置いた本体を削除する
- **パス単位の規則（`site_path_rules`）とパス単位の招待は API には効かない**（招待はサイト単位のもの
  だけで判定する）。API の呼び出しはページのパスに
  結びつかない（閲覧者は開発者ツールから直接呼べる）ため。DB とファイルは、サイト全体の公開範囲で
  読める人全員に見える前提でデータを置くこと。招待した人にだけ DB を使わせたいなら、サイトを
  `invited` にして、見せたくないページをパス規則で `private` にする。パスだけに招待した人
  （[API.md](API.md) の「招待（サイト単位とパス単位）」）は、`invited` / `private` のサイトでは
  そのパスのページを見られても API は 404 になる（ページが API を使うなら、サイト単位で招待する）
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
- `Range` リクエストに対応する（`Accept-Ranges: bytes`）。Safari の動画・音声のシーク再生に要る
  - 単一のバイト範囲（`bytes=0-1023`・`bytes=1024-`・`bytes=-500`）は 206 と `Content-Range: bytes <start>-<end>/<size>`。
    終わりがファイルの外なら最後までに丸める
  - 範囲がファイルの外（`bytes=<size 以上>-`・`bytes=-0`、空のファイルへの範囲）は 416 と `Content-Range: bytes */<size>`
  - 読めない形・`bytes` 以外の単位・複数の範囲（`bytes=0-1,5-6`）・始まり > 終わりは `Range` を無視して 200 で全体
  - `If-Range` が今の `ETag` と一致しなければ `Range` を無視して 200 で全体。`If-None-Match` が一致すれば
    `Range` があっても 304

## AI

ブラウザから LLM を呼ぶためのプロキシ。中継先は Workers AI（既定）と Ollama Cloud（ollama.com のホスト型 API）。
キー・使えるモデル・上限はプラットフォームの設定で決まり、ページは会話と、任意で中継先とモデルを渡すだけ。

| メソッド | パス                   | 内容         |
| -------- | ---------------------- | ------------ |
| POST     | `/_yoyou/api/ai/chat`  | チャット補完 |
| POST     | `/_yoyou/api/ai/image` | 画像生成     |

```json
{
  "messages": [
    { "role": "system", "content": "短く答えて" },
    { "role": "user", "content": "今日の候補を 3 つ" }
  ],
  "provider": "ollama",
  "model": "gpt-oss:120b",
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
- `provider` は中継先で `workers-ai`（省略時）か `ollama`。それ以外は 400
- `model` はモデル名（1〜200 文字）。省略すると中継先の既定のモデル（Workers AI は `AI_MODEL`、Ollama Cloud は
  `OLLAMA_MODEL`、それが空なら `OLLAMA_MODELS` の先頭）。中継先ごとの許可リスト（下の「設定」）に無いモデルは 400 で、
  メッセージに使えるモデルの一覧が載る。任意のモデル名は素通ししない
- 応答の `model` は実際に使ったモデル
- `stream: true` なら `text/event-stream` で、差分を `data: {"delta":"..."}`、トークン数を
  `data: {"usage":{...}}`（モデルが返すときだけ）、最後に `data: [DONE]` で送る。
  中継先・モデルごとの応答の形の違い（Workers AI の SSE、Ollama Cloud の NDJSON）はサーバーが吸収する
- ストリームの途中で上流が失敗したら（読み出しの失敗、上流が `{"error": ...}` を返した、Ollama Cloud が
  最後の行（`done: true`）を送らずに閉じた）、次の event を送って閉じる。`[DONE]` は送らないので、ページは「`[DONE]` の前に閉じた」か
  「`event: error` が来た」で失敗を知る（詳細はログにだけ出す）

  ```
  event: error
  data: {"error":"UpstreamError","message":"upstream service failed"}
  ```

- `usage` はモデルが返さなければ `null`
- 使えるのはサイトを読めてログインしている人（匿名は 401）
- 中継先がこの環境で設定されていなければ 503（Ollama Cloud は `OLLAMA_API_KEY` が無いか、モデルが 1 つも無いとき。
  メッセージに理由が載る）

### Ollama Cloud

`provider: "ollama"` のとき、API Worker が `POST https://ollama.com/api/chat` を呼ぶ
（[公式の仕様](https://docs.ollama.com/api/chat)）。

- キーは API Worker の Secret `OLLAMA_API_KEY` に置き、`Authorization: Bearer` で付ける。ページ・ブラウザ・
  応答には出さない（本家 Quick と同じく「キーはサーバー側」）
- 送るのは `model`・`messages`・`stream`（Ollama の既定は `true` なので毎回明示する）と `options` の
  `num_predict`（`AI_MAX_TOKENS` で頭打ちにした `maxTokens`）・`temperature` だけ
- 本文は `message.content` だけを返す。考える途中の文（`message.thinking`）は返さない
  - 考える途中の文も `num_predict` の内に数えられうるので、思考型のモデル（`gpt-oss` など）を許可するなら
    `AI_MAX_TOKENS` を大きめにする（小さいと本文が空・途中で切れることがある。ストリームでは考えている間は差分が届かない）
- Ollama Cloud への呼び出しにタイムアウトは付けない（ページが切断すれば上流も止める）
- トークン数は `prompt_eval_count` / `eval_count` を `promptTokens` / `completionTokens` にする
- Ollama Cloud が 429 を返したら（アカウントの利用上限）、429 と `Retry-After`（上流の値。無ければ 60）を返す。
  それ以外の失敗（キーの誤り・モデルが無い・上流の障害）は 502（詳細はログのみ）
- AI Gateway（`AI_GATEWAY_*`）は通さない（Workers AI だけに効く）

### 画像生成

`POST /_yoyou/api/ai/image` に `{ "prompt": "...", "seed"?: 42 }` を送ると、生成した画像をそのまま
バイナリで返す（`Content-Type` は `image/png` / `image/jpeg` / `image/webp` のどれか。`Cache-Control: private, no-store`）。

```js
const res = await fetch("/_yoyou/api/ai/image", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ prompt: "お弁当のイラスト" }),
});
img.src = URL.createObjectURL(await res.blob());
```

- `prompt` は 1〜2,048 文字、`seed` は 0 以上の整数（任意）。本文は 8KiB まで
- モデルに渡すのは `prompt` と `seed` だけ（FLUX と Stable Diffusion のどちらの系統でも通る項目）
- 認可はチャットと同じ（サイトを読めてログインしている人。匿名は 401）。回数はチャットとは別の枠で数える
- モデルの応答（JSON の base64 か、画像のバイト列）は先頭のバイト列で形式を確かめ、画像でなければ 502。
  10MiB を超える応答も 502

### 設定（運用者）

| 設定 | 既定 | 内容 |
| --- | --- | --- |
| `ai` バインディング（`AI`） | wrangler.jsonc にあり | Workers AI。無ければ AI の API は 503 |
| `AI_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Workers AI の既定のモデル。空なら Workers AI のチャットは 503（AI を切る） |
| `AI_MODELS` | 空 | `AI_MODEL` のほかにページが `model` で選べる Workers AI のモデル（カンマ区切り）。空なら `AI_MODEL` だけ |
| `AI_IMAGE_MODEL` | `@cf/black-forest-labs/flux-1-schnell` | 画像生成のモデル。空なら画像生成だけ 503 |
| `AI_MAX_TOKENS` | `1024` | 1 回の応答の長さの上限。ページの `maxTokens` はこれで頭打ちにする |
| `AI_GATEWAY_ID` | 空 | 経由させる AI Gateway（キャッシュ・ログ・アカウント全体の上限を Gateway 側で持てる） |
| `AI_GATEWAY_CACHE_TTL` | 空 | AI Gateway のキャッシュ TTL（秒）。`AI_GATEWAY_ID` があるときだけ有効で、既定は無効（オプトイン）。同じモデル・messages・パラメータのリクエストは Gateway がキャッシュから返すので、閲覧者やサイトをまたいで同じ入力には同じ出力が返る。それが困るなら空のままにする |
| `ratelimits` の `AI_RATE_LIMIT` | 60 秒に 20 回 | チャットの閲覧者ごと（全サイト合わせて）の回数。超えると 429 と `Retry-After: 60` |
| `ratelimits` の `AI_IMAGE_RATE_LIMIT` | 60 秒に 5 回 | 画像生成の閲覧者ごと（全サイト合わせて）の回数。チャットとは別の枠 |
| Secret `OLLAMA_API_KEY` | 無し | Ollama Cloud の API キー（[ollama.com の設定](https://ollama.com/settings/keys)で作る）。無ければ `provider: "ollama"` は 503。vars や `.env` には書かず `wrangler secret put` で入れる |
| `OLLAMA_MODEL` | 空 | `provider: "ollama"` で `model` を省いたときのモデル（名前は `https://ollama.com/api/tags` のもの。例: `gpt-oss:120b`） |
| `OLLAMA_MODELS` | 空 | `OLLAMA_MODEL` のほかに選べる Ollama Cloud のモデル（カンマ区切り）。`OLLAMA_MODEL` と両方空なら 503 |
| `ratelimits` の `OLLAMA_RATE_LIMIT` | 60 秒に 20 回 | Ollama Cloud のチャットの閲覧者ごと（全サイト合わせて）の回数。Workers AI のチャットとは別の枠。この ratelimits を消すと `AI_RATE_LIMIT` の枠を Workers AI と共有する |

`AI_MAX_TOKENS` と本文の上限は中継先によらず同じ。画像生成は Workers AI だけ（`provider` / `model` は取らない）。

### 濫用の防ぎ方

- 本文は 64KiB まで（`Content-Length` が超えていれば読む前に、無くても読んだあとに 413）
- 応答の長さは `AI_MAX_TOKENS` まで（Ollama Cloud にも同じ上限を `num_predict` で渡す）
- モデルは中継先ごとの許可リストにあるものだけ（高価なモデルを勝手に使わせない）
- 回数は Workers の Rate Limiting で閲覧者のメールアドレスごとに数える。サイトごとに数えないのは、
  1 人が多くのサイトを作って上限を増やせないようにするため。Rate Limiting は拠点ごとの近似の
  カウンタなので、厳密な日次の予算が要るなら AI Gateway の上限や Workers AI の利用額の通知、
  Ollama Cloud のプランの上限を併用する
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
- サイトを消すと中身も消える。Durable Object はサイト名で選ぶので、消して同じ名前で作り直したサイトは
  同じインスタンスに当たる。インスタンスはサイトの代（作成日時）を覚えていて、新しい代が来たら前の代の中身を
  消してから使う。新しい代が使い始めたあとに届いた削除済みのサイトからの遅れた呼び出しは断る（それより前に
  届いて書かれたものは、新しい代が使い始めるときに一緒に消える）。どちらでも中身は作り直したサイトに残らない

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
- 閲覧者の確認は接続のときに行う。接続の寿命は 1 時間で、過ぎると Durable Object の alarm や次のイベントで close コード 4001 で閉じる
  （招待を外したり公開範囲を変えたりした結果を、再接続で反映させるため）。ページは `close` を受けたら
  繋ぎ直す。寿命の間に招待を外しても、その接続は寿命まで残る
- サイト全体での同時アクティブ上限: 1 サイトあたり同時に開ける異なるルームは 50 個（合計 500 接続）、1 閲覧者（匿名は接続元 IP ごと）あたり 5 ルーム（合計 20 接続）まで。超えると Room の Durable Object を起動する前に 429 と `Retry-After` を返す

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
- `?where=` に条件（JSON の配列を URL エンコードしたもの）を付けると、条件に当たる文書の変更だけが届く

  ```js
  const where = encodeURIComponent(
    JSON.stringify([{ field: "status", op: "eq", value: "published" }])
  );
  const live = new WebSocket(
    `wss://${location.host}/_yoyou/api/db/posts?where=${where}`
  );
  ```

  - 演算子は `eq`（値は文字列・数値・真偽値・`null`）と `in`（文字列か数値の配列、1〜30 個）だけ。意味は検索の
    `eq` / `in` と同じ（型も含めて等しい、`null` はフィールドが無い文書にも当たる）。`field` も検索と同じ形
  - 条件は 1〜10 個、すべて AND。`where` の JSON は 4,096 文字まで。形が違えば 400（接続は失敗する）
  - 作成・更新は変更後の文書、削除は消える前の文書で判定する
  - **条件から外れた変更は届かない。** 当たっていた文書が更新で外れても、その `update` は届かない
    （外れたことも知らせない）。外れたことを知りたいなら、条件なしで購読してページで絞る

- PUT は「作ったのか置き換えたのか」を `createdAt` と `updatedAt` が同じかで決める（同じなら `create`）
- 通知は書き込みの応答のあとに送る（届く順は書き込みの順と入れ替わることがある。`updatedAt` と
  `deletedAt` で比べる）。通知の失敗は書き込みを失敗させない
- 1 コレクションの購読は 1,000 接続まで（1 人 10 本まで）。寿命が切れると close コード 4001 で閉じるのはルームと同じだが、
  寿命は 30 分〜1 時間（下の登録表の期限に揃える）
- 購読があるコレクションは D1 の登録表（`db_subscriptions`）に期限付きで載る。書き込みの通知は、登録表に行がある
  コレクションにだけ Room の Durable Object を呼ぶ（購読者のいないコレクションへの書き込みで Durable Object を
  呼ばない。[COST.md](COST.md)）。接続の寿命は登録表の期限より前で切るので、登録表から外れたコレクションに
  生きた購読は残らない。期限の過ぎた行は、次の書き込みで一度だけ通知して期限切れの接続を閉じさせてから消すほか、
  購読登録時にも書き込みの有無によらず件数上限付きで自動掃除する。同時に有効な購読登録は 1 サイトあたり 100 コレクション、
  1 閲覧者あたり 20 コレクションまで（超えると 429）

ルームも購読も、消して同じ名前で作り直したサイトでは、前のサイトの接続を close コード 4001 で閉じる
（前のサイトの閲覧者が、作り直したサイトのやりとりを受け取り続けないように。繋ぎ直すと閲覧者を確かめ直す）。
前のサイトへの書き込みの遅れて届いた変更通知も、作り直したサイトの購読者には届けない。
作り直さずに消しただけのサイトでは、すでに繋がっている接続は寿命（1 時間）まで残る。

## 回数の上限

Database・File uploads・WebSocket Rooms・Data warehouse の API（`/_yoyou/api/db`・`/files`・`/rooms`・`/warehouse` 以下。
Database の購読の接続も数える）は、60 秒あたりの回数を 2 つの単位で数える。どちらかを超えると 429 と
`Retry-After`（その窓が終わるまでの秒数）を返す。断ったリクエストは数えない。

- **サイト単位**: そのサイトへのリクエストの合計（1 サイトが共有の D1 / R2 を使い切らないように）
- **閲覧者単位**: そのサイトでの 1 人の回数。ログインしている人はメールアドレス、匿名は接続元の IP で数える

| 変数 | 既定（60 秒あたり） |
| --- | --- |
| `RATE_LIMIT_DB_SITE` | 3,000 |
| `RATE_LIMIT_DB_VIEWER` | 300 |
| `RATE_LIMIT_FILES_SITE` | 3,000 |
| `RATE_LIMIT_FILES_VIEWER` | 600（画像の多いページは 1 回の表示で何十回も読むため多め） |
| `RATE_LIMIT_ROOMS_SITE` | 600 |
| `RATE_LIMIT_ROOMS_VIEWER` | 60 |
| `RATE_LIMIT_WAREHOUSE_SITE` | 3,000 |
| `RATE_LIMIT_WAREHOUSE_VIEWER` | 300 |

- 値は API Worker の vars（`.env` に書いて `npm run configure`）で変える。`0` でその単位を数えない。
  空・不正な値は既定値
- AI は従来どおり Workers の Rate Limiting（閲覧者ごと、全サイト合わせて）で数える。
  WebSocket の送信は接続ごとの上限（1 秒 25 通）がある
- 数えるのはサイトごとの Durable Object（`Limiter`、バインディング `RATE_LIMITER`）。カウンタはメモリにだけ置き、
  呼び出しが途絶えて Durable Object が降りると数え直しになる。Workers の Rate Limiting と違って上限を
  環境変数で変えられ、上限を超えて通すことはない
- Durable Object の呼び出しを減らすため、API Worker のアイソレートの中で 2 つを覚える（[COST.md](COST.md)）
  - **前借り**: 窓の中で 3 回聞くまでは 1 回分ずつ、そのあとは 2, 3, 4 … 回分（小さいほうの上限の 1/20、最大 16 回分）を
    まとめて数えてもらい、残りはアイソレートの中で使う。聞いている最中に重なったリクエストは 1 回分だけ聞く。
    先に数えてから使うので上限は超えないが、使わずに窓が終わった分は数え過ぎになり、上限より少し早く 429 になることがある
    （数え過ぎは閲覧者ごとに最後の前借り 1 回分まで。小さいほうの上限が 40 未満なら前借りしない）
  - **断りの記憶**: 429 を返したら、その窓が終わるまで同じ（サイト, 閲覧者）は Durable Object に聞かずに 429 にする
- `RATE_LIMITER` のバインディングが無ければ数えない。Durable Object の呼び出しに失敗したときも数えずに通す
  （回数の上限のために API 全体を止めない。失敗はログに出る）

## エラー

管理 API と同じ `{ "error": "<Tag>", "message": "..." }`。

| ステータス | 場面 |
| --- | --- |
| 400 | 入力の検証エラー（JSON でない、名前・条件が不正など） |
| 401 | 匿名で書き込もうとした（`/_yoyou/login` でログインする） |
| 403 | 別オリジンからの書き込み |
| 404 | サイトが無い・読めない・削除中・文書やファイルが無い |
| 409 | Warehouse で数値でない値に加算しようとした |
| 413 | 文書・ファイル・Warehouse の値・AI の本文の大きさ、またはサイトの文書数・ファイルや Warehouse の合計が上限を超えた |
| 416 | ファイルの `Range` がファイルの外（`Content-Range: bytes */<size>`） |
| 429 | AI・Database・File・Warehouse の回数の上限、Ollama Cloud のアカウントの利用上限（`Retry-After` の秒数だけ待つ） |
| 500 | D1 / R2 / Durable Object の失敗（詳細はログのみ） |
| 502 | Workers AI・Ollama Cloud の失敗・想定外の応答（詳細はログのみ） |
| 503 | その機能がこの環境で設定されていない（AI のモデル、Ollama Cloud のキー、Durable Object のバインディング） |

## 同梱クライアント（/_yoyou/client.js）

ページの JS からこの API を呼ぶための、依存なしの小さなクライアント（`packages/client`）。
配信 Worker がどのサイトでも `/_yoyou/client.js` で配るので、サイト側はビルドもインストールも要らず、
プラットフォームと版が常に一致する。

```html
<script type="module">
  import { yoyou } from "/_yoyou/client.js";
</script>
```

| 何を | どうなっているか |
| --- | --- |
| 中身 | `packages/client/src` を esbuild で 1 つの ES モジュール（ES2022、minify なし）に束ねたもの。`yoyou`（既定のクライアント。default export も同じ）・`createClient(options)`・`YoyouError` を export する |
| 配り方 | 束ねた文字列を `workers/delivery/src/client-script.generated.ts` にしてコミットし、配信 Worker のバンドルに入れる。更新は `npm run build -w @yoyou/client`。生成物がずれていると `packages/client/scripts/bundle.test.ts` が落ちる |
| 応答 | `GET` / `HEAD` に 200、`Content-Type: text/javascript; charset=utf-8`・`ETag`・`Cache-Control: public, max-age=300`・`X-Content-Type-Options: nosniff`・`X-Robots-Tag: noindex, nofollow`。`If-None-Match` が一致すれば 304 |
| 公開範囲 | 中身はどのサイトでも同じなので D1 を引かず、サイトの有無や公開範囲にかかわらず返す（存在を漏らさない）。サイトのサブドメインとして解釈できないホストは 404 |

| API | メソッド |
| --- | --- |
| Identity | `yoyou.identity.get()` / `yoyou.identity.setDisplayName(name)` / `yoyou.login(next?)` / `yoyou.logout()` |
| Database | `yoyou.db.collections()`、`yoyou.db.collection(name)` の `list` / `create` / `get`（無ければ `null`）/ `set` / `update` / `delete` / `query` / `subscribe` |
| File uploads | `yoyou.files.upload(file, { name? })` / `list` / `url(id)` / `delete` |
| AI | `yoyou.ai.chat(input, opts?)` / `yoyou.ai.stream(input, opts?)`（差分の文字列の AsyncIterable。`opts` の `provider` / `model` で中継先とモデルを選ぶ）/ `yoyou.ai.image(prompt, { seed? })`（Blob） |
| Data warehouse | `yoyou.warehouse.get`（無ければ `null`）/ `set` / `increment(key, by?)` / `delete` / `list({ prefix, cursor, limit })` |
| WebSocket | `yoyou.rooms.join(name, handlers)` → `Room`（`send` / `sendTo` / `close`、`self` / `peers` / `canSend` / `connected`） |

- **エラー**: 失敗はすべて `YoyouError`（`status`・`code`（API の error タグか `NetworkError` / `BadResponse` / `StreamInterrupted` / `RoomFull` など）・`message`・`retryAfter`）。HTTP の応答が無い失敗は `status` が 0
- **401 で勝手に遷移しない。** ページが `error.status === 401` を見て `yoyou.login()` を呼ぶ（ログイン後に今のパスへ戻る）
- **429 は自動で再試行しない。** `retryAfter`（`Retry-After` の秒数）を持たせて投げる
- 応答は同一オリジンの自前 API なので形の検証はしない。壊れた JSON や想定外のステータスは `YoyouError` にする
- **購読とルームの繋ぎ直し**（共通の実装）: 切れたら 1 秒から倍々（30 秒まで）待って繋ぎ直す。寿命切れ（close 4001）も同じ。
  繋がっている間は 30 秒ごとに `ping` を送る。購読は繋がるたびに `onReady`、ルームは `onWelcome` を呼ぶので、
  ページはそこで一覧や参加者を描き直す
  - 繋がる前に切れたら（読めない接続は 404 で失敗するが、ブラウザはステータスを見せない）、HTTP で原因を確かめる。
    購読は同じ条件で 1 件だけ検索、ルームは WebSocket でない GET（読めれば 400）。400 / 401 / 403 / 404 など
    続けても直らない理由なら `onError` を呼んで止まる。429 は `Retry-After` だけ待ち、通信の失敗や 5xx は繋ぎ直しを続ける
  - `RoomFull` / `TooManyConnections`（close 1013）は繋ぎ直さずに `onError`
  - 購読の条件が API の受けない形（`eq` / `in` 以外の op、11 個以上、JSON で 4,096 文字超）なら `subscribe` がその場で
    `YoyouError`（400）を投げる（原因を確かめる検索は購読より緩い条件も通すので、送ってからでは止められない）。空の配列は条件なし
  - 解除（`subscribe` の戻り値の関数、`room.close()`）のあとは繋ぎ直さず、`onError` も呼ばない
- **AI のストリーム**: SSE をチャンクの境目に関係なく解析する。`event: error` は `YoyouError`（502、code は
  `UpstreamError`）、`[DONE]` の前に閉じたら `StreamInterrupted` で投げる。`usage` は `onUsage` で受け取る。
  `break` で抜けると接続を切る。`signal` で中断したときは、応答の前でも途中でも `AbortError` をそのまま投げる
- **Warehouse のキー** `.` と `..` は URL のドットの区間として解釈され別の経路に届くので、クライアントが送る前に 400 で断る
- Effect は使わない（リポジトリの他の部分と違う）。サイトのページにそのまま読み込ませる依存なしの小さな
  ライブラリにするため
- `createClient({ baseUrl, fetch, WebSocket, location })` で差し替えられる（テストと、将来の別配置用）
- `yoyou init` が置くスキル（`client.md`）に使い方と通し例がある

## ページからの使用例

```html
<script type="module">
  import { yoyou, YoyouError } from "/_yoyou/client.js";

  const me = await yoyou.identity.get();
  const posts = yoyou.db.collection("posts");

  try {
    await posts.create({ title: "Hello", author: me.email });
  } catch (error) {
    if (error instanceof YoyouError && error.status === 401) yoyou.login();
    else throw error;
  }

  const { documents } = await posts.query({
    where: [{ field: "author", op: "eq", value: me.email }],
  });

  // ファイル
  const file = await yoyou.files.upload(input.files[0]);
  img.src = file.url;

  // AI
  const { message } = await yoyou.ai.chat("お昼の候補を 3 つ");
  await yoyou.ai.chat("要約して", {
    provider: "ollama",
    model: "gpt-oss:120b",
  });
  for await (const delta of yoyou.ai.stream("要約して"))
    output.textContent += delta;

  // Warehouse: 投票（同時に押されても取りこぼさない）
  const { value: votes } = await yoyou.warehouse.increment("votes:pizza");

  // WebSocket: カーソル共有
  const room = yoyou.rooms.join("cursors", {
    onMessage: (data, from) => moveCursor(from.id, data),
  });
  addEventListener("pointermove", (e) =>
    room.send({ x: e.clientX, y: e.clientY })
  );

  // Database の購読（繋がるたびに一覧を取り直す）
  posts.subscribe({
    onReady: async () => render(await posts.list()),
    onCreate: (doc) => add(doc),
  });
</script>
```

### 生の fetch で呼ぶ場合

クライアントを使わずに呼ぶときの書き方（クライアントの中身もこれと同じ HTTP / WebSocket）。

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

- 購読の絞り込みの「外れた」通知: 条件に当たっていた文書が更新で外れても知らせない（Database の変更通知を参照）。
  知らせるには更新の前の文書が要り、書き込みのたびに読み直すことになるため見送っている
- AI の画像生成の細かい指定（大きさ・ステップ数・ネガティブプロンプト）: モデルの系統ごとに入力の形が違うので、
  今は `prompt` と `seed` だけを渡す
- 消して作り直さないサイトの WebSocket の接続は、寿命（1 時間）まで残る（ルームの名前を D1 に持たないので、
  削除のときに閉じに行けない）
- R2 へのアップロード後に Worker が異常終了するなどして D1 記録時の後始末（削除）が完了しなかった場合、
  どこからも参照されない本体が R2 の `uploads/<site>/` に残ることがある（同じ名前のサイトをもう一度消すと消える）。
  通常の削除・作り直しとの競合では、D1 記録時のサイトの代の不一致で本体も自動削除される

## 提供しないと決めたもの

- Data warehouse の外部接続（BigQuery などからの取り込み）。サイトごとのキー・バリューの置き場だけを
  提供する（SPEC 2 の対応表、2026-11-15 決定）。外部のデータを見せたいなら、取り込んだ結果をデプロイするか、
  ページから Database / Warehouse に書く
