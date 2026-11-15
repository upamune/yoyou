# プラットフォーム API（サイト側から使う API）

サイトのページの JS から `fetch` で呼ぶ API。固定の 6 点（SPEC 1.3）のうち、
ここでは **Database / File uploads / Identity** を扱う（AI / Data warehouse / WebSocket は別途）。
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
  ログイン済みのブラウザが送る Access の Cookie もそのまま届く

## 呼び出し元サイトと閲覧者の同定

| 何を | どう決めるか |
| --- | --- |
| 呼び出し元サイト | リクエストの Host（`<site>.<BASE_DOMAIN>` の `<site>`）。ベースドメイン直下の 1 ラベルで、予約名（`api` / `www`）以外 |
| 閲覧者 | 配信 Worker と同じ Cloudflare Access の JWT。`Cf-Access-Jwt-Assertion` ヘッダか `CF_Authorization` Cookie を検証してメールアドレスを得る（[DELIVERY.md](DELIVERY.md) の「閲覧者の同定」と同じ規則。共通実装は `packages/access`） |

サイトの名前空間は Host で決まり、ページの JS からは変えられない。別サイトの JS は
オリジンが違うので、このサイトの API の応答を読めない（SPEC 3.6 のオリジン分離）。

Access の設定（`ACCESS_TEAM_DOMAIN` / `ACCESS_AUD`）は配信 Worker と同じ値を API Worker にも与える。
未設定なら閲覧者を同定せず、public のサイトを読むことだけができる（安全側に倒れる）。

## 読み書きの可否

サイトの公開範囲（`sites.visibility`）で決める。

| 公開範囲 | 読める（DB の取得・検索、ファイルの取得・一覧、Identity） | 書ける（DB の作成・更新・削除、ファイルのアップロード・削除、表示名の登録） |
| --- | --- | --- |
| `public` | 誰でも（匿名を含む） | ログインしている人なら誰でも |
| `invited` | 所有者と、viewer / editor として招待された人 | 同左 |
| `private` | 所有者と editor | 同左 |

- 「書ける」は「読めて、かつ Access で同定できた人」。public のサイトでも匿名は読むだけで、
  インターネットからの匿名の書き込みは受けない（書き込みは 401。ページは `/_yoyou/login` に誘導する）
- 読めない・サイトが無いは同じ 404（配信 Worker と同じく、サイトの存在を漏らさない）
- **パス単位の規則（`site_path_rules`）は API には効かない。** API の呼び出しはページのパスに
  結びつかない（閲覧者は開発者ツールから直接呼べる）ため。DB とファイルは、サイト全体の公開範囲で
  読める人全員に見える前提でデータを置くこと。招待した人にだけ DB を使わせたいなら、サイトを
  `invited` にして、見せたくないページをパス規則で `private` にする
- 文書・ファイル単位の権限（「作った人だけ消せる」など）は持たない（Quick と同じく、サイトの
  中は信頼した人どうしの共有空間）

## 別オリジンからの書き込み（CSRF）の拒否

全サイトが同じ親ドメインの下にあるため、別サイトのページからの `fetch` は same-site で、
Access の Cookie が付いて届きうる。そこで書き込みのメソッド（GET / HEAD / OPTIONS 以外）は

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

## エラー

管理 API と同じ `{ "error": "<Tag>", "message": "..." }`。

| ステータス | 場面 |
| --- | --- |
| 400 | 入力の検証エラー（JSON でない、名前・条件が不正など） |
| 401 | 匿名で書き込もうとした（`/_yoyou/login` でログインする） |
| 403 | 別オリジンからの書き込み |
| 404 | サイトが無い・読めない・文書やファイルが無い |
| 413 | 文書・ファイルの大きさ、またはサイトの文書数・ファイルの合計が上限を超えた |
| 500 | D1 / R2 の失敗（詳細はログのみ） |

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
```

## まだ無いもの

- リアルタイム購読（`subscribe`）: WebSocket（Durable Objects）と一緒に入れる
- レート制限（SPEC 1.6 の悪用対策）。今はサイトごとの件数・容量の上限だけを持つ
- ファイルの Range リクエスト（206）。Safari での動画・音声のシーク再生に要る
- サイトを消したときの R2 の `uploads/<site>/` の掃除（R2 の削除に失敗した本体の回収を含む）
- 同梱のクライアントライブラリ（`quick.db` 風のラッパー）: `init` のスキル同梱と合わせて検討する
