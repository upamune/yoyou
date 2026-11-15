# プラットフォーム API（ページの JS から使う）

ページと同じオリジンの `/_yoyou/api/` にある。キーも設定も要らず、相対パスで `fetch` するだけ。
どのサイトのデータかはサーバーが Host で決め、閲覧者はログイン（Cloudflare Access）で決まる。

## 読み書きできる人

| サイトの visibility | 読める               | 書ける         |
| ------------------- | -------------------- | -------------- |
| `public`            | 誰でも               | ログインした人 |
| `invited`           | 持ち主と招待された人 | 同左           |
| `private`           | 持ち主と editor      | 同左           |

- 匿名で書き込むと 401。`/_yoyou/login?next=<戻り先のパス>` に遷移させるとログインできる
- データはサイト全体の公開範囲で読める人全員に見える。文書単位の権限は無い
- 書いた人のメールアドレスは応答に出ない。必要なら Identity で得た値を自分で文書に入れる

## 呼び出しの雛形

```js
const api = async (path, init = {}) => {
  const res = await fetch(`/_yoyou/api${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  if (res.status === 401) {
    location.href = `/_yoyou/login?next=${encodeURIComponent(location.pathname)}`;
    throw new Error("login required");
  }
  if (!res.ok) throw new Error((await res.json()).message);
  return res.json();
};
```

## Identity

- `GET /identity` → `{ site, email, displayName, role, canWrite, loginUrl }`
  - 匿名なら `email` / `displayName` / `role` は `null`
  - `role`: `owner` / `editor` / `viewer` / `null`
- `PUT /identity/profile` `{ displayName }` → 自分の表示名（1〜64 文字、サイトごと）を登録

## Database（スキーマレスの文書とコレクション）

文書は `{ id, data, createdAt, updatedAt }`。`data` は任意の JSON オブジェクト。

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/db` | コレクション一覧 `{ collections: [{ name, count }] }` |
| GET | `/db/:collection` | 一覧（作成順）。`?order=desc&limit=100&offset=0` |
| POST | `/db/:collection` | 作成（本文が `data`、ID は自動）→ 201 |
| POST | `/db/:collection/query` | 検索（下記） |
| GET | `/db/:collection/:id` | 取得 |
| PUT | `/db/:collection/:id` | 置き換え（無ければその ID で作る） |
| PATCH | `/db/:collection/:id` | 部分更新（JSON Merge Patch。`null` のキーは消える） |
| DELETE | `/db/:collection/:id` | 削除 |

- 一覧と検索の応答は `{ documents, hasMore }`
- コレクション名は英数字・`_`・`-` で 64 文字まで。1 文書 64KiB まで、1 サイト 20,000 件まで

検索の本文:

```json
{
  "where": [
    { "field": "status", "op": "eq", "value": "open" },
    { "field": "votes", "op": "gte", "value": 3 },
    { "field": "tags", "op": "contains", "value": "lunch" }
  ],
  "orderBy": { "field": "votes", "direction": "desc" },
  "limit": 20
}
```

- `op`: `eq` / `ne` / `lt` / `lte` / `gt` / `gte` / `in`（配列 1〜30 個）/ `contains`（配列フィールドの要素）
- `field` は `author.name` のような入れ子も可。条件は 10 個まで AND
- `orderBy.field` には `$createdAt` / `$updatedAt` も使える

リアルタイム購読はまだ無い。複数人で使うページは、一定間隔で一覧を取り直す。

## File uploads

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/files` | 一覧（新しい順）`{ files, hasMore }` |
| POST | `/files` | `multipart/form-data` の `file` に 1 つ → 201 `{ id, name, contentType, size, createdAt, url }` |
| GET | `/files/:id` | 本体 |
| DELETE | `/files/:id` | 削除 |

```js
const form = new FormData();
form.append("file", input.files[0]);
const file = await fetch("/_yoyou/api/files", {
  method: "POST",
  body: form,
}).then((r) => r.json());
img.src = file.url; // そのまま <img src> に使える
```

- 1 ファイル 25MiB、1 サイト合計 1GiB まで
- 画像・音声・動画・PDF・テキスト以外は、ダウンロードとして返る（ページ内では動かない）

## まだ無いもの

AI・Data warehouse・WebSocket は未提供。使うページを作る前に利用者へ確認する。
