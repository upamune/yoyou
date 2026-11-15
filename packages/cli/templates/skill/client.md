# 同梱クライアント（/_yoyou/client.js）

ページの JS からプラットフォーム API を呼ぶときは、まずこれを使う。どのサイトでも `/_yoyou/client.js` で配られていて、
ビルドもインストールも要らない（プラットフォームと版が常に一致する）。生の `fetch` の書き方は [platform-api.md](platform-api.md)。

```html
<script type="module">
  import { yoyou, YoyouError } from "/_yoyou/client.js";

  const me = await yoyou.identity.get();
</script>
```

- `<script type="module">` の中で `import` する（ふつうの `<script>` では読めない）。別の .js ファイルからも同じ書き方で読める
- 戻り値はすべて Promise（`subscribe` / `rooms.join` は除く）。呼び出し元サイトと閲覧者はサーバーが決める
- `createClient({ baseUrl, fetch, WebSocket, location })` で差し替えたクライアントを作れる（テスト用。ふだんは `yoyou` を使う）

## エラー

失敗はすべて `YoyouError` で投げられる。

| プロパティ | 中身 |
| --- | --- |
| `status` | HTTP のステータス。通信の失敗・WebSocket・ストリームの途切れは `0` |
| `code` | API の error タグ（`Unauthorized` / `NotFound` / `TooManyRequests` / `PayloadTooLarge` など）か、`NetworkError` / `BadResponse` / `StreamInterrupted` / `RoomFull` / `TooManyConnections` |
| `message` | 説明 |
| `retryAfter` | 429 のとき待つ秒数。ほかは `null` |

- **401 で勝手にログイン画面へ移らない。** 匿名で書き込むと 401 になるので、ページが `yoyou.login()` を呼ぶ
- **429 は自動で再試行しない。** `retryAfter` 秒待ってから、ボタンを押し直してもらうなどする

```js
try {
  await posts.create({ title });
} catch (error) {
  if (error instanceof YoyouError && error.status === 401) {
    yoyou.login(); // 今のページに戻ってくる
  } else if (error instanceof YoyouError && error.status === 429) {
    showMessage(`混んでいます。${error.retryAfter} 秒後にもう一度`);
  } else {
    throw error;
  }
}
```

## Identity

```js
const me = await yoyou.identity.get();
// { site, email, displayName, role, canWrite, loginUrl }
// 匿名なら email / displayName / role は null、canWrite は false

await yoyou.identity.setDisplayName("ともだち"); // このサイトでの表示名（1〜64 文字）

yoyou.login(); // /_yoyou/login へ。ログイン後に今のパス＋クエリへ戻る
yoyou.login("/admin/"); // 戻り先を指定
yoyou.logout(); // /_yoyou/logout へ
```

`role` は `owner` / `editor` / `viewer` / `null`。書き込みのボタンは `me.canWrite` で出し分ける。

## Database

```js
const posts = yoyou.db.collection("posts"); // 名前は英数字・_・- で 64 文字まで

const created = await posts.create({ title: "Hello", votes: 0 });
// { id, data: { title, votes }, createdAt, updatedAt }

await posts.get(created.id); // 無ければ null
await posts.set(created.id, { title: "置き換え" }); // 丸ごと置き換え（無ければその ID で作る）
await posts.update(created.id, { votes: 1 }); // 部分更新。null を入れたキーは消える
await posts.delete(created.id); // 無ければ 404 の YoyouError

const { documents, hasMore } = await posts.list({
  order: "desc",
  limit: 20,
  offset: 0,
});

const open = await posts.query({
  where: [
    { field: "status", op: "eq", value: "open" },
    { field: "votes", op: "gte", value: 3 },
  ],
  orderBy: { field: "votes", direction: "desc" },
  limit: 20,
});

const { collections } = await yoyou.db.collections(); // [{ name, count }]
```

- `op`: `eq` / `ne` / `lt` / `lte` / `gt` / `gte` / `in`（配列 1〜30 個）/ `contains`（配列フィールドの要素）。条件は 10 個まで AND
- `field` は `author.name` のような入れ子も可。`orderBy.field` には `$createdAt` / `$updatedAt` も使える
- `limit` は 1〜500（既定 100）。1 文書 64KiB まで
- TypeScript の型を付けるなら `yoyou.db.collection<{ title: string; votes: number }>("posts")`（中身は検証しない）

### 変更の購読

```js
const stop = posts.subscribe(
  {
    onReady: async () => render(await posts.list()), // 繋がるたび（繋ぎ直しも）。ここで一覧を取り直す
    onCreate: (doc) => add(doc),
    onUpdate: (doc) => replace(doc),
    onDelete: ({ id, deletedAt }) => remove(id),
    onDisconnect: () => showOffline(), // 切れた（自動で繋ぎ直す）
    onError: (error) => console.warn(error.code, error.message),
  },
  { where: [{ field: "status", op: "eq", value: "open" }] } // 省略可。eq と in だけ
);

stop(); // 購読をやめる（もう繋ぎ直さない）
```

- 切れたら 1 秒・2 秒…（30 秒まで）待って繋ぎ直す。接続の寿命（1 時間）で切れたときも同じ
- 30 秒ごとに ping を送るので、ページは何もしなくてよい
- 条件の形が API の受けないもの（`eq` / `in` 以外の op、11 個以上、JSON で 4,096 文字超）なら、`subscribe` がその場で `YoyouError`（400）を投げる。空の配列は条件なしと同じ
- サイトを読めないなど、続けても直らないときは `onError` を呼んで止まる（`stop()` のあとは呼ばない）
- 条件から外れた更新は届かない。外れたことを知りたいなら条件なしで購読してページで絞る

## File uploads

```js
const file = await yoyou.files.upload(input.files[0]); // { id, name, contentType, size, createdAt, url }
img.src = file.url; // そのまま <img src> などに使える

await yoyou.files.upload(blob, { name: "memo.txt" }); // Blob には名前を付ける
const { files, hasMore } = await yoyou.files.list({ limit: 50, offset: 0 }); // 新しい順
yoyou.files.url(file.id); // 本体の URL
await yoyou.files.delete(file.id);
```

1 ファイル 25MiB、1 サイト合計 1GiB まで。画像・音声・動画・PDF・テキスト以外はダウンロードとして返る。

## AI

```js
const { message, usage } = await yoyou.ai.chat("お昼の候補を 3 つ");
output.textContent = message.content;

await yoyou.ai.chat(
  [
    { role: "system", content: "短く答えて" },
    { role: "user", content: "要約して: ..." },
  ],
  { maxTokens: 300, temperature: 0.7 }
);

// 中継先とモデルを選ぶ（chat / stream 共通。省略すると Workers AI の既定モデル。モデル名は運用者が許可したもの）
await yoyou.ai.chat("要約して: ...", {
  provider: "ollama",
  model: "gpt-oss:120b",
});

// ストリーム: 差分の文字列が順に届く
for await (const delta of yoyou.ai.stream("自己紹介して", {
  onUsage: (usage) => console.log(usage), // { promptTokens, completionTokens }（モデルが返すときだけ）
})) {
  output.textContent += delta;
}

const image = await yoyou.ai.image("お弁当のイラスト", { seed: 42 }); // Blob
img.src = URL.createObjectURL(image);
```

- `provider`（`"workers-ai"` | `"ollama"`）と `model` で選べる。使えるモデルはプラットフォームの許可リストで決まり、
  載っていないと 400、Ollama が未設定なら 503。キーはサーバー側にあり、サイトには出ない。
  `chat` の結果の `model` は実際に使ったモデル。画像生成は Workers AI のみ（`provider` / `model` は取らない）
- ログインしている人だけ（匿名は 401）。回数の上限を超えると 429
- ストリームが途中で失敗したら `for await` が `YoyouError` を投げる（上流の失敗は 502、途中で切れたら `StreamInterrupted`）
- `break` で抜けると接続を切る。`signal`（AbortController）も渡せる

## Data warehouse

```js
await yoyou.warehouse.set("config", { theme: "dark" }); // JSON で表せる値なら何でも
const entry = await yoyou.warehouse.get("config"); // { key, value, updatedAt }。無ければ null
const votes = await yoyou.warehouse.increment("votes:pizza"); // +1（同時に押されても取りこぼさない）
await yoyou.warehouse.increment("votes:pizza", -1); // 負も可
await yoyou.warehouse.delete("config");

const { entries, cursor } = await yoyou.warehouse.list({
  prefix: "votes:",
  limit: 100,
});
// cursor が null でなければ list({ prefix, cursor }) で続き
```

- キーは英数字と `_` `.` `:` `@` `-` で 256 文字まで。`.` と `..` だけのキーは使えない（URL のドットの区間になるため）

キーは英数字と `_ . : @ -` で 256 文字まで。投票数・カウンタ・設定は Warehouse、一覧・検索するものは Database。

## WebSocket ルーム

```js
const room = yoyou.rooms.join("cursors", {
  onWelcome: ({ self, peers, canSend }) => drawAll(peers), // 繋がるたび（繋ぎ直しも）
  onJoin: (peer) => add(peer), // peer は { id, displayName, email }
  onLeave: (peer) => remove(peer.id),
  onMessage: (data, from) => moveCursor(from.id, data),
  onDisconnect: () => showOffline(),
  onError: (error) => console.warn(error.code), // ReadOnly / RateLimited / RoomFull など
});

addEventListener("pointermove", (e) =>
  room.send({ x: e.clientX, y: e.clientY })
); // 自分以外の全員へ
room.sendTo(peerId, "この人にだけ");

room.self; // 自分（繋がるまでは null）
room.peers; // 自分以外の参加者
room.canSend; // 送れるか（public のサイトの匿名は受け取るだけ）
room.connected; // 繋がっているか
room.close(); // 抜ける（もう繋ぎ直さない）
```

- `send` / `sendTo` は繋がっていないと送らずに `false` を返す（溜めておかない）
- ルームの中身は保存されない。残したいものは Database / Warehouse に書く
- 1 通 64KiB、1 接続 1 秒 25 通、1 ルーム 100 接続（1 人 10 本）まで。満員なら `onError`（`RoomFull` / `TooManyConnections`）で止まる
- 切れたら自動で繋ぎ直す（購読と同じ）。public のサイトでは他人の `email` は `null`

## 通し例: ランチ投票

```html
<!doctype html>
<html lang="ja">
  <meta charset="utf-8" />
  <title>ランチ投票</title>
  <p id="who"></p>
  <ul id="menu"></ul>
  <form id="add">
    <input name="name" required /> <button>候補を足す</button>
  </form>
  <script type="module">
    import { yoyou, YoyouError } from "/_yoyou/client.js";

    const menu = yoyou.db.collection("menu");
    const list = document.querySelector("#menu");
    const me = await yoyou.identity.get();

    document.querySelector("#who").textContent =
      me.email ?? "ログインすると投票できます";

    // 書き込みの失敗は 401 ならログインへ、429 なら待ってもらう。
    const guard = async (action) => {
      try {
        await action();
      } catch (error) {
        if (error instanceof YoyouError && error.status === 401) yoyou.login();
        else if (error instanceof YoyouError && error.status === 429)
          alert(`${error.retryAfter} 秒待ってください`);
        else throw error;
      }
    };

    const render = async () => {
      const { documents } = await menu.list();
      list.replaceChildren(
        ...(await Promise.all(
          documents.map(async (item) => {
            const votes =
              (await yoyou.warehouse.get(`votes:${item.id}`))?.value ?? 0;
            const li = document.createElement("li");
            const button = document.createElement("button");
            button.textContent = `${item.data.name}（${votes} 票）`;
            button.onclick = () =>
              guard(async () => {
                await yoyou.warehouse.increment(`votes:${item.id}`);
                await render();
              });
            li.append(button);
            return li;
          })
        ))
      );
    };

    document.querySelector("#add").onsubmit = (event) => {
      event.preventDefault();
      const name = new FormData(event.target).get("name");
      guard(() => menu.create({ name }));
      event.target.reset();
    };

    // 誰かが候補を足したら全員の画面を描き直す。
    menu.subscribe({ onReady: render, onCreate: render, onDelete: render });
  </script>
</html>
```
