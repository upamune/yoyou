# プラットフォーム API（ページの JS から使う）

ページと同じオリジンの `/_yoyou/api/` にある。キーも設定も要らず、相対パスで `fetch` するだけ。
どのサイトのデータかはサーバーが Host で決め、閲覧者はログイン（Cloudflare Access）で決まる。

**ふだんは同梱クライアント（`import { yoyou } from "/_yoyou/client.js"`）を使う（[client.md](client.md)）。**
エラーの扱い・購読やルームの繋ぎ直し・AI のストリームの解析をまとめて引き受ける。
このファイルは、クライアントが使っている HTTP / WebSocket の中身と、生の `fetch` で呼ぶときの書き方の補足。

## 読み書きできる人

| サイトの visibility | 読める               | 書ける         |
| ------------------- | -------------------- | -------------- |
| `public`            | 誰でも               | ログインした人 |
| `invited`           | 持ち主と招待された人 | 同左           |
| `private`           | 持ち主と editor      | 同左           |

- パス単位の招待（`invite` の `path`）はページの配信だけに効き、このプラットフォーム API の権限はサイト単位の招待で決まる
- 匿名で書き込むと 401。`/_yoyou/login?next=<戻り先のパス>` に遷移させるとログインできる
- Database / File / Warehouse / AI は回数の上限があり、超えると 429（`Retry-After` 秒待って再試行する）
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

変更をリアルタイムに受け取るには、同じパスを WebSocket で開く（下の「WebSocket」）。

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
- `Range` に対応しているので、`<video src={file.url}>` でシーク再生できる（Safari を含む）

## AI（LLM）

`POST /ai/chat` `{ messages: [{ role, content }], provider?, model?, maxTokens?, temperature?, stream? }` → `{ message: { role: "assistant", content }, model, usage }`

- `role` は `system` / `user` / `assistant`。`provider`（中継先）は `"workers-ai"`（省略時）か `"ollama"`（Ollama Cloud）。`model` を省略すると中継先の既定
- 使えるモデルはプラットフォームの許可リストだけ。載っていないと 400 `BadRequest`、Ollama が未設定なら 503 `NotConfigured`。
  Ollama 側の上限を超えると 429（`Retry-After`）。応答の `model` は実際に使ったモデル。画像生成（`/ai/image`）は Workers AI のみ
- ログインしている人だけ（匿名は 401）。回数の上限を超えると 429（`Retry-After` 秒待つ）
- `stream: true` なら SSE: `data: {"delta":"..."}` が続き、最後に `data: [DONE]`。
  途中で失敗すると `event: error` と `data: {"error":"UpstreamError",...}` が来て、`[DONE]` は来ない

```js
const res = await fetch("/_yoyou/api/ai/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    messages: [{ role: "user", content: "要約して" }],
    stream: true,
  }),
});
const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
let buffer = "";
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += value;
  const events = buffer.split("\n\n");
  buffer = events.pop();
  for (const event of events) {
    if (event.startsWith("event: error"))
      throw new Error("AI の応答が途中で失敗しました");
    const data = event.replace(/^data: /, "");
    if (data !== "[DONE]") output.textContent += JSON.parse(data).delta ?? "";
  }
}
```

画像生成: `POST /ai/image` `{ prompt, seed? }` → 画像のバイナリ（`image/png` などの `Content-Type`）。
回数の上限はチャットより小さい。

```js
const res = await fetch("/_yoyou/api/ai/image", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ prompt: "お弁当のイラスト" }),
});
img.src = URL.createObjectURL(await res.blob());
```

## Data warehouse（キー・バリュー）

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/warehouse` | 一覧 `{ entries: [{ key, value, updatedAt }], cursor }`。`?prefix=&cursor=&limit=`（100 まで） |
| GET | `/warehouse/:key` | `{ key, value, updatedAt }` |
| PUT | `/warehouse/:key` | 本文の JSON（何でも）がそのまま値 |
| POST | `/warehouse/:key/increment` | `{ by? }`（既定 1）を足す。同時に押されても取りこぼさない |
| DELETE | `/warehouse/:key` | 削除 |

- キーは英数字と `_ . : @ -` で 256 文字まで。`votes:pizza` のように区切って `prefix` で絞る
- 値 128KiB、1 サイト合計 64MiB まで。読み書きの可否は Database と同じ
- 投票数・カウンタ・設定など「キーで引く 1 つの値」は Warehouse、一覧・検索するものは Database

## WebSocket（リアルタイム）

```js
const ws = new WebSocket(`wss://${location.host}/_yoyou/api/rooms/lobby`);
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  // welcome { self, peers, canSend } / join { peer } / leave { peer }
  // message { from, data } / error { error, message } / pong
};
ws.send(JSON.stringify({ type: "message", data: { x: 1, y: 2 } })); // 自分以外の全員へ
ws.send(JSON.stringify({ type: "message", to: peerId, data: "hi" })); // 1 人へ
```

- ルーム名は英数字・`_`・`-` で 64 文字まで。参加はサイトを読める人、送信はログインしている人
  （public のサイトの匿名は受け取るだけ。`welcome.canSend` で分かる）
- `peer` は `{ id, displayName, email }`。public のサイトでは他人の `email` は `null`
- 1 通 64KiB、1 接続 1 秒 25 通、1 ルーム 100 接続（1 人 10 本）まで。ルームの中身は保存されない
- 接続は 1 時間で閉じる（close コード 4001）。`onclose` で数秒おいて繋ぎ直す作りにする
- 長く開くなら 30 秒ごとに `{"type":"ping"}` を送る

Database の購読: `new WebSocket(`wss://${location.host}/_yoyou/api/db/posts`)` で
`{ type: "ready" }` のあと `create` / `update`（`document`）、`delete`（`id`, `deletedAt`）が届く。
`ready` を受けてから一覧を取ると取りこぼさない。
`?where=` に `[{ "field": "status", "op": "eq", "value": "published" }]` のような条件（`eq` / `in`、すべて AND）を
URL エンコードして付けると、条件に当たる文書の変更だけが届く（条件から外れた更新は届かない）。
