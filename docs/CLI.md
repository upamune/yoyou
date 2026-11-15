# CLI と MCP サーバー

`packages/cli`（npm の `@upamune/yoyou`、コマンド名 `yoyou`）。管理 API（[API.md](API.md)）の薄いクライアントで、
人が使う CLI と、エージェントが使う MCP サーバー（`yoyou mcp`）を 1 つのパッケージで提供する。
実行には [Bun](https://bun.sh/) が要る（`bin` は TypeScript のまま配布する）。

| コマンド                    | 内容                                          |
| --------------------------- | --------------------------------------------- |
| `yoyou deploy [dir] [site]` | フォルダをデプロイしてサイトの URL を表示する |
| `yoyou init [dir]`          | プロジェクトにスキルと MCP の定義を置く       |
| `yoyou login`               | API の URL とトークンを設定ファイルに保存する |
| `yoyou whoami`              | 使っているトークンの情報を表示する            |
| `yoyou mcp`                 | MCP サーバーを stdio で起動する               |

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

## yoyou init

プロジェクトに次を置く。既にあるファイルは `--force` が無ければ変えない。

| ファイル | 内容 |
| --- | --- |
| `.claude/skills/yoyou/SKILL.md` | yoyou でサイトを作って公開する手順（公開範囲・制約・MCP ツール） |
| `.claude/skills/yoyou/platform-api.md` | ページの JS から使うプラットフォーム API の要約 |
| `.mcp.json` | `mcpServers.yoyou`（`bunx @upamune/yoyou@<版> mcp`。版は CLI と同じに固定）。他のサーバーの定義は残す |

どちらにもトークンや URL は書かない。MCP サーバーは起動した環境の `YOYOU_API_URL` / `YOYOU_TOKEN` か
設定ファイルを読む。npm に公開する前にリポジトリから使うときは、`.mcp.json` の `command` / `args` を
`bun` / `["<リポジトリ>/packages/cli/src/cli.ts", "mcp"]` に書き換える。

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
