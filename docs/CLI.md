# CLI と MCP サーバー

`packages/cli`（npm の `@upamune/yoyou`、コマンド名 `yoyou`）。管理 API（[API.md](API.md)）の薄いクライアントで、
人が使う CLI と、エージェントが使う MCP サーバー（`yoyou mcp`）を 1 つのパッケージで提供する。
実行には [Bun](https://bun.sh/) 1.3 以上が要る（`bin` は TypeScript のまま配布する）。
公開後は `bun add -g @upamune/yoyou` で入れるか、`bunx @upamune/yoyou <コマンド>` で入れずに使う。
npm にはまだ公開していないので、それまではリポジトリから動かす（[RELEASE.md の「公開前に手元で使う」](RELEASE.md#公開前に手元で使う)）。
版付けと公開の手順も [RELEASE.md](RELEASE.md)。

| コマンド                    | 内容                                          |
| --------------------------- | --------------------------------------------- |
| `yoyou deploy [dir] [site]` | フォルダをデプロイしてサイトの URL を表示する |
| `yoyou init [dir]`          | プロジェクトにスキルと MCP の定義を置く       |
| `yoyou login`               | API の URL とトークンを設定ファイルに保存する |
| `yoyou whoami`              | 使っているトークンの情報を表示する            |
| `yoyou mcp`                 | MCP サーバーを stdio で起動する               |

サイトとトークンの管理コマンド（[管理コマンド](#管理コマンド)）:

| コマンド | 内容 |
| --- | --- |
| `yoyou rollback <site> [revision]` | 現行リビジョンを付け替える |
| `yoyou sites [list]` / `sites show <site>` | サイトの一覧 / 詳細 |
| `yoyou sites create <site> [--visibility <v>]` | サイトを作る |
| `yoyou sites delete <site> --yes` | サイトを削除する（admin） |
| `yoyou visibility set <site> <v> [--path <prefix>]` / `visibility clear <site> --path <prefix>` | 公開範囲・パス規則を変える / 外す |
| `yoyou invites list <site>` / `invites add <site> <email> [--role <r>]` / `invites remove <site> <email>` | 招待の管理 |
| `yoyou tokens list` / `tokens issue <name> --scope <s> --namespace <p>` / `tokens revoke <id>` | トークンの管理（admin） |
| `yoyou audit [--site <site>] [--limit <n>]` | 監査ログ（admin） |

使えないオプションを付けると（例: `yoyou deploy --role viewer`）、黙って無視せず使い方の誤りとして断る。

## 接続先とトークン

優先順位は「`--api`（URL だけ）＞ 環境変数 ＞ 設定ファイル」。

| 環境変数 | 内容 |
| --- | --- |
| `YOYOU_API_URL` | 管理 API の URL（例: `https://api.example.com`） |
| `YOYOU_TOKEN` | 管理 API のトークン |
| `YOYOU_CONFIG` | 設定ファイルの場所（既定: `$XDG_CONFIG_HOME/yoyou/config.json`、無ければ `~/.config/yoyou/config.json`） |

- 設定ファイルのトークンは、同じファイルに保存した URL にだけ送る。`--api` や `YOYOU_API_URL` で別の URL を
  指したとき（リポジトリの `.mcp.json` の `env` で差し替えられた場合も含む）は送らず、`YOYOU_TOKEN` を求める
- `YOYOU_API_URL` と `YOYOU_TOKEN` が両方あれば設定ファイルは読まない
- 設定ファイルはプロジェクトの外に置くので、サイトのフォルダやリポジトリにはコミットされない。
  `yoyou login` が `0600`（ディレクトリは `0700`）で書く。保存する前に `GET /v1/me` でトークンを確かめる
- トークンはコマンドラインの引数では受け取らない（シェルの履歴や `ps` に残るため）。
  `yoyou login` は端末なら伏せ字で、パイプなら標準入力の 1 行目を読む（`op read ... | yoyou login --api ...`）
- `http://` の URL はループバック（`localhost` / `127.0.0.1` / `[::1]`）にだけ使える。
  それ以外はトークンを平文で送らないよう `https://` を求める
- エラーメッセージ・出力にトークンの値は出さない

## yoyou deploy

```bash
yoyou deploy ./site lunch      # site フォルダを lunch にデプロイ
yoyou deploy                   # カレントディレクトリを、フォルダ名のサイトにデプロイ
url=$(yoyou deploy ./site lunch)
```

- 結果の URL だけを標準出力に、経過と警告を標準エラーに出す
- サイトが無ければ API が名前空間の範囲で自動作成する（既定の公開範囲は `private`）
- サイト名を省略するとフォルダ名を使う（小文字化し、英数以外はハイフン）。
  `dist` / `public` / `build` / `out` などビルド出力によくある名前なら親フォルダの名前を使う
- `--no-activate`: 公開中のサイトを切り替えずにアップロードだけする。プレビューの URL（`/rev/<n>/`）を出す。
  公開は MCP の `rollback`（`revision` を指定）か `POST /v1/sites/:site/rollback`
- `--json`: API の応答（`site` / `revision` / `url` / `previewUrl` など）を JSON で出す
- `-y` / `--yes`: プロジェクトのルートらしいフォルダ（`.git` か `package.json` があり、`index.html` が無い）でも送る。
  既定では、ソースや設定まで公開しないよう断る

### 送るもの・送らないもの

フォルダの中身をそのまま送る（ビルドも設定ファイルも要らない）。ただし次は送らない:

- ドットで始まるファイル・ディレクトリ（`.env`、`.git`、`.DS_Store` など）。`.well-known` だけは送る
- `node_modules`
- シンボリックリンクのうち、フォルダの外を指すもの・ディレクトリを指すもの・上の除外対象（`.env` など）を指すもの

送らなかったものは標準エラーに表示する。サイト直下の `rev/` と `_yoyou/`（配信 Worker が使う）、
`..`・`"`・制御文字を含むパス、900 ファイル超・25MiB 超のファイルは、送る前に断る（API と同じ規則）。
合計は 95MB まで（Workers のリクエスト本体の上限 100MB から multipart の分を引いた値）。

## 管理コマンド

MCP の管理ツールと同じ操作を、人が CLI から行う。どれも管理 API を叩く薄いクライアントで、
権限（スコープ・名前空間）の判定は API に任せる。

共通の約束:

- 結果（URL・トークン・表）は標準出力、経過・説明・注意・エラーは標準エラー。
  変更系は、スクリプトで使える 1 行（URL・値・ID）を標準出力に出す（`url=$(yoyou rollback lunch)`）
- 既定は人が読む形（一覧は列をそろえた表。空なら標準エラーに「〜はありません」）。
  `--json` は API の応答をそのまま JSON（2 スペースインデント）で標準出力に出す
- `--api <url>` と `--json` は全管理コマンドで使える。それ以外のオプションはコマンドごとに決まっていて、
  付けられないものを付けると使い方の誤りになる
- 終了コード: 成功は 0、API エラー（401 なら `yoyou login` の案内つき）・使い方の誤り・ネットワークエラーは 1
- サイト名・公開範囲（`public` / `invited` / `private`）・ロール（`viewer` / `editor`）・スコープ（`deploy` / `share` / `admin`）・
  リビジョン（正の整数）・`--limit`（1〜500）は API に送る前に検証する

### MCP ツールとの対応

| CLI | MCP ツール | API | 必要な権限 |
| --- | --- | --- | --- |
| `yoyou sites list` | `list_sites` | `GET /v1/sites` | deploy |
| `yoyou sites show <site>` | `get_site` | `GET /v1/sites/:site` | deploy |
| `yoyou sites create <site>` | `create_site` | `POST /v1/sites` | deploy ＋ 名前空間 |
| `yoyou rollback <site> [revision]` | `rollback` | `POST /v1/sites/:site/rollback` | deploy |
| `yoyou visibility set <site> <v>` | `set_visibility` | `PUT /v1/sites/:site/visibility` | share |
| `yoyou visibility set <site> <v> --path <p>` | `set_path_rule` | `PUT /v1/sites/:site/path-rules` | share |
| `yoyou visibility clear <site> --path <p>` | `delete_path_rule` | `DELETE /v1/sites/:site/path-rules` | share |
| `yoyou invites list <site>` | `get_site`（`invitations`） | `GET /v1/sites/:site` | deploy ＋ share |
| `yoyou invites add <site> <email>` | `invite` | `PUT /v1/sites/:site/invitations` | share |
| `yoyou invites remove <site> <email>` | `uninvite` | `DELETE /v1/sites/:site/invitations/:email` | share |
| `yoyou tokens list` | `list_tokens` | `GET /v1/tokens` | admin |
| `yoyou tokens issue` | `issue_token` | `POST /v1/tokens` | admin |
| `yoyou tokens revoke <id>` | `revoke_token` | `DELETE /v1/tokens/:id` | admin |
| `yoyou audit` | `audit_log` | `GET /v1/audit` | admin |
| `yoyou sites delete <site> --yes` | （なし。MCP からは消せない） | `DELETE /v1/sites/:site` | admin |
| `yoyou deploy` | `deploy` | `POST /v1/sites/:site/revisions` | deploy |
| `yoyou whoami` | `whoami` | `GET /v1/me` | 有効なトークン |

### yoyou rollback

```bash
yoyou rollback lunch        # 1 つ前の ready なリビジョンへ
yoyou rollback lunch 3      # リビジョン 3 へ（deploy --no-activate で上げた版の公開にも使う）
url=$(yoyou rollback lunch)
```

- 標準出力に公開中のサイトの URL、標準エラーに「リビジョン N に切り替えました（前: M）」
- 切り替え先が無い・存在しないリビジョンなら 404。`--json` は `{ site, revision, previous, url }`
- 切り替えたあとの処理（URL の取得など）が失敗しても終了コードは 0（失敗と思ってやり直すと、さらに 1 つ前へ戻ってしまうため）

### yoyou sites

```bash
yoyou sites                                  # 書けるサイトの一覧（サイト・公開範囲・現行・URL）
yoyou sites show lunch                       # 詳細
yoyou sites create lunch --visibility public # 作る（既定 private）。URL を標準出力に
yoyou sites delete lunch --yes               # 削除（admin）。サイト名を標準出力に
```

- `sites show` は URL・公開範囲・現行リビジョン（履歴の `*`）・リビジョン履歴・パス規則・招待を出す。
  招待は share スコープが無いと API が返さないので、その旨を表示する
- `sites delete` は元に戻せないので `--yes` を必須にする。API が 202（R2 に残りあり）を返したら
  同じ DELETE を繰り返し（最大 10 回）、それでも終わらなければ「もう一度実行してください」と失敗する
  （削除中のままでも、同じコマンドを再実行すれば続きから進む。[API.md](API.md) の「サイトの削除」）。
  `--json` は最後の DELETE の応答（`removedObjects` はその 1 回で消した数）

### yoyou visibility / invites

```bash
yoyou visibility set lunch invited                      # サイト全体
yoyou visibility set lunch private --path /drafts/      # パス規則（/drafts/ 以下だけ）
yoyou visibility clear lunch --path /drafts/            # パス規則を外す
yoyou invites list lunch
yoyou invites add lunch alice@example.com --role editor # 既定は viewer。既にあればロールを変える
yoyou invites remove lunch alice@example.com
```

- 標準出力: `visibility set` は設定した公開範囲、`clear` はパス、`invites add` は「メールアドレス ロール」、`remove` はメールアドレス
- `invites list` は share スコープが無く招待が見えなければ、その旨を標準エラーに出して失敗する。
  `--json` はサイトの詳細の応答のうち招待の配列（`invitations`）だけを出す

### yoyou tokens / audit

```bash
yoyou tokens list
yoyou tokens issue ci --scope deploy --namespace 'ci-*' --namespace docs \
  --owner-email ci@example.com --expires-at 2027-01-01T00:00:00Z
yoyou tokens revoke tok_...
yoyou audit --site lunch --limit 20
```

- `tokens issue` は `--scope`（複数可）と `--namespace`（複数可）が必須。admin を既定にはしない
- 標準出力には平文のトークンを 1 行だけ出す（`token=$(yoyou tokens issue ...)`）。ID・スコープ・名前空間と
  「再表示できない。ファイルやリポジトリに書かない」注意は標準エラー。`--json` なら応答全体（平文を含む）を標準出力に出す。
  トークンの値はそれ以外の出力・エラーには出さない。応答の形が想定と違っても、発行は済んでいるので平文だけは標準出力に出す
- `tokens list` は ID・名前・状態（有効 / 失効 / 期限切れ）・スコープ・名前空間・持ち主・期限・最終使用の表
- `audit` は新しい順（既定 100 件、`--limit` は 1〜500）

## yoyou init

プロジェクトに次を置く。既にあるファイルは `--force` が無ければ変えない。

| ファイル | 内容 |
| --- | --- |
| `.claude/skills/yoyou/SKILL.md` | yoyou でサイトを作って公開する手順（公開範囲・制約・MCP ツール） |
| `.claude/skills/yoyou/client.md` | ページの JS からプラットフォーム API を呼ぶ同梱クライアント（`/_yoyou/client.js`）の使い方と通し例 |
| `.claude/skills/yoyou/platform-api.md` | ページの JS から使うプラットフォーム API の要約 |
| `.mcp.json` | `mcpServers.yoyou`（`bunx @upamune/yoyou@<版> mcp`。版は CLI と同じに固定）。他のサーバーの定義は残す |

どちらにもトークンや URL は書かない。MCP サーバーは起動した環境の `YOYOU_API_URL` / `YOYOU_TOKEN` か
設定ファイルを読む。

`.mcp.json` の版は CLI の版に固定される（置いたスキルと MCP サーバーの中身を揃えるため）。CLI を上げたら、
新しい版で `yoyou init --force` を実行して書き直す。npm に公開する前にリポジトリから使うときは、
`.mcp.json` の `yoyou` を次のように書き換える（`bun link` を使う形などは
[RELEASE.md の「公開前に手元で使う」](RELEASE.md#公開前に手元で使う)）。書き換えた後は `--force` を付けない限り
`yoyou init` で上書きされない。

```json
{
  "mcpServers": {
    "yoyou": {
      "command": "bun",
      "args": ["/path/to/yoyou/packages/cli/src/cli.ts", "mcp"]
    }
  }
}
```

## MCP サーバー

`yoyou mcp` は stdio の MCP サーバー（プロトコル 2025-03-26 / 2025-06-18 / 2025-11-25）。
実装は Effect の `effect/ai` の McpServer。

- 認証は管理 API のトークンをそのまま使う。権限（スコープ・名前空間）の判定は API に任せ、
  このサーバーは権限を足しも引きもしない。エージェントには書けるサイト名とスコープを絞ったトークンを渡す
  （例: `namespaces: ["agent-*"]`, `scopes: ["deploy"]`）
- 接続先とトークンはツールを呼ぶたびに読む。設定が無くても起動し、ツールの結果で設定の仕方を伝える
- API のエラーは `isError` のツール結果として、メッセージとステータスを返す
- `deploy` の `directory` はサーバーの作業ディレクトリ（プロジェクト）の中に限る（シンボリックリンクは解決してから比べる）。
  プロンプトインジェクションで `~/.ssh` などを公開させられないようにするため。外のファイルはプロジェクトにコピーしてから送る。
  プロジェクトのルートそのもの（`index.html` が無いもの）も送らない

| ツール | API | 必要な権限 |
| --- | --- | --- |
| `whoami` | `GET /v1/me` | 有効なトークン |
| `list_sites` | `GET /v1/sites` | deploy |
| `get_site` | `GET /v1/sites/:site` | deploy |
| `create_site` | `POST /v1/sites` | deploy ＋ 名前空間 |
| `deploy` | `POST /v1/sites/:site/revisions` | deploy |
| `rollback` | `POST /v1/sites/:site/rollback` | deploy |
| `set_visibility` | `PUT /v1/sites/:site/visibility` | share |
| `set_path_rule` / `delete_path_rule` | `PUT` / `DELETE /v1/sites/:site/path-rules` | share |
| `invite` / `uninvite` | `PUT` / `DELETE /v1/sites/:site/invitations` | share |
| `list_tokens` / `issue_token` / `revoke_token` | `/v1/tokens` | admin |
| `audit_log` | `GET /v1/audit` | admin |

`deploy` は `directory`（フォルダ）か `files`（サイト内のパス → テキストの中身）のどちらか一方を受ける。
`issue_token` の結果には平文のトークンが入る（API がこの応答でだけ返すため）。MCP からは `scopes` の指定を必須にし、
admin を既定にしない。`deploy` と `issue_token` は破壊的な操作として扱う（クライアントが確認を求められるよう、
`destructiveHint` を付けない）。

## 手元の API Worker を相手に動かす

```bash
cd workers/api
bunx wrangler d1 migrations apply yoyou --local
bun run token:bootstrap -- --email you@example.com
# 表示された wrangler d1 execute コマンドの --remote を --local にして実行する
mise run dev                                   # http://localhost:8787

# 別の端末で
export YOYOU_API_URL=http://localhost:8787
export YOYOU_TOKEN=...                         # 上で表示されたトークン
bun packages/cli/src/cli.ts deploy ./site lunch
```

結合テスト（`packages/cli/src/integration.test.ts`）は同じことを自動で行う:
一時ディレクトリに `wrangler d1 migrations apply --local` を当て、admin トークンのハッシュを入れ、
wrangler の `unstable_startWorker`（`wrangler dev` と同じ仕組み）で API Worker を起動し、
CLI と MCP サーバーを HTTP 越しに動かす（`packages/cli/src/testing/local-api.ts`）。
`mise run test` に含まれ、起動に十数秒かかる。
