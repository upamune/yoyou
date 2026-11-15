# リリース（CLI `@upamune/yoyou` の npm 公開）

npm に載せるのは `packages/cli`（`@upamune/yoyou`、コマンド名 `yoyou`）だけ。
Worker（`workers/*`）はそれぞれの Cloudflare アカウントに `wrangler deploy` するもので、
`packages/access` / `packages/client` は Worker が取り込むので、どれも npm には出さない。

いまは公開の準備まで済んでいて、まだ公開していない。公開前に CLI を使う方法は
[公開前に手元で使う](#公開前に手元で使う)。

## 配布の形

- TypeScript のまま配布し、[Bun](https://bun.sh/) で実行する（`bin` は `src/cli.ts`、先頭行は `#!/usr/bin/env bun`）。
  ビルドの工程は無い。`engines.bun` は `>=1.3`
- 同梱するのは `src`（テストと `src/testing/` を除く）、`templates`、`README.md`、`LICENSE`、`package.json`。
  `packages/cli/README.md` は npm のページ用の短い説明、`packages/cli/LICENSE` はリポジトリ直下の `LICENSE` の写し
  （npm はパッケージ直下のものしか拾わないため。ずれはテストで見つかる）
- 依存は `effect` だけ。`workspace:` などレジストリに無い指定は使わない（テストで検査する）

Node.js 向けに JS へ束ねることはしない。`yoyou init` が置く `.mcp.json` は `bunx` で MCP サーバーを起動するので、
CLI の利用者は Bun を必ず持っている。ビルドを足すと、リポジトリから直接動かす使い方（下記）と npm の成果物が
別物になり、確かめる対象が増える。

## 版付け

[semver](https://semver.org/lang/ja/) に従う。1.0.0 までは次の扱いにする。

| 上げる桁 | いつ |
| --- | --- |
| `0.MINOR.0` | 互換の無い変更。CLI のコマンド・フラグ・標準出力の形、MCP のツールの名前・引数・結果の形、設定ファイルの形、`init` が置くファイルの形を変えたとき、新しい管理 API を前提にしたとき |
| `0.x.PATCH` | 互換のある修正と追加（新しいコマンド・ツール・フラグを足すのもここ） |

npm の `^0.1.0` は `0.1.x` だけに一致するので、0.x の間はマイナーが互換の境目になる（上の表と同じ）。
1.0.0 は CLI・MCP・管理 API の形が固まってから出す。試験版は `0.2.0-rc.1` のように付け、`--tag next` で出す
（`latest` を動かさない）。

版は 2 か所に書く。どちらも同じ値にする（`packages/cli/scripts/package.test.ts` が一致を検査する）。

- `packages/cli/package.json` の `version`
- `packages/cli/src/version.ts` の `VERSION`（`yoyou --version`、MCP の `serverInfo.version`、`.mcp.json` の版）

書き換えたら `bun install` で `bun.lock`（ワークスペースの版が載っている）も更新してコミットする。

### `.mcp.json` が版を固定している理由

`yoyou init` は `.mcp.json` に `bunx @upamune/yoyou@<版> mcp` を書く（版は `VERSION`）。

- 同時に置くスキル（`.claude/skills/yoyou/`）は、その版の CLI に同梱されたもので、MCP のツールの説明と対応している。
  版を書かないと、`bunx` が起動のたびに最新版を取りに行き、スキルとサーバーがずれる
- 古い版を固定したプロジェクトは、その版のまま動き続ける。新しい版に上げるときは、そのプロジェクトで
  `bunx @upamune/yoyou@<新しい版> init --force` を実行する（スキルと `.mcp.json` の `yoyou` を書き直す。他のサーバーの定義は残す）
- そのため公開済みの版は消さない（[取り下げ](#取り下げ)）

## 公開前の確認

```bash
mise run ci              # format / lint / typecheck / test / build
mise run release:check   # パック → インストール → 起動の通しの確認
```

`mise run release:check`（`packages/cli/scripts/release-check.ts`）は次を確かめる。npm には何も書き込まない。

1. `npm pack` で `packages/cli/dist/upamune-yoyou-<版>.tgz` を作り、同梱物に過不足が無く、テスト・`testing/`・
   `.env` などが入っていないこと
2. その tarball を返す手元だけのレジストリを立て（`@upamune/yoyou` 以外は npm のレジストリへ中継）、
   一時ディレクトリに `bun add @upamune/yoyou@<版>` で入れられること
3. 入れた `yoyou` で `--version`（版が一致）、`--help`、`init`（スキルと `.mcp.json` の中身）、
   `mcp`（stdio で MCP の `initialize` と `tools/list` に応答する）が動くこと
4. `init` が書いた `.mcp.json` の `command` / `args`（`bunx @upamune/yoyou@<版> mcp`）を、空のキャッシュでそのまま
   起動して MCP が応答すること。初回の `bunx` はインストールの経過を出すので、それが標準出力（MCP の通信路）に
   混ざらないことも見る。続けて `bunx @upamune/yoyou@<版> --version`

依存（`effect`）の取得に npm のレジストリへのネットワークが要る。手元の `YOYOU_*` の設定やトークンは子プロセスに渡さない。
`packages/cli` にコミットしていない変更があると注意を出す（`npm pack` はディスクの中身を詰めるため）。
CI でも `release-check` ジョブとして毎回動く（公開はしない）。

ネットワークを使わない検査（版の一致、`.mcp.json` の版とパッケージ名、bin の shebang と実行権限、
`npm pack --dry-run` の中身、LICENSE の一致など）は `packages/cli/scripts/package.test.ts` にあり、`mise run test` に含まれる。

## 公開する

公開は持ち主が自分の npm アカウントで手元から行う。エージェントや CI には npm のトークンを渡さない。

前提:

- `@upamune` スコープを持つ npm アカウント（ユーザー名か組織）に `npm login` している
- そのアカウントで 2 要素認証を有効にしている（公開時にワンタイムパスワードを求められる）

```bash
git switch main && git pull --ff-only
git status --porcelain                 # 空であること
# 版を上げるコミット（package.json と src/version.ts、bun.lock）が main に入っていること

mise run ci
mise run release:check                 # → packages/cli/dist/upamune-yoyou-<版>.tgz

npm login                              # 本人のアカウント
npm publish packages/cli/dist/upamune-yoyou-<版>.tgz --access public
#   2FA のワンタイムパスワードを聞かれる（--otp=<コード> でも渡せる）
#   試験版は --tag next を付ける

git tag -a cli-v<版> -m "@upamune/yoyou <版>"
git push origin cli-v<版>
```

- 公開するのは `release:check` がインストールして動かした tarball そのもの（`npm publish <tarball>`）。
  パッケージのディレクトリから `npm publish` / `bun publish` し直すと、確かめたものと別に詰め直すことになる
- `--access public`: スコープ付きのパッケージは既定で非公開扱いになるため（`publishConfig.access` にも書いてある）
- provenance（`--provenance`）は付けない。npm の provenance は GitHub Actions などの CI から OIDC で公開するときにしか
  作れないため。CI からの公開（npm の trusted publishing）に移るときに、公開用のワークフローと合わせて付ける
  （npm 側の設定はパッケージごとなので、最初の版は手元から出す）
- タグは `cli-v<版>`（Worker と区別するため `cli-` を付ける）。公開に失敗したら作ったタグを消す（`git tag -d cli-v<版>`）

## 公開後の確認

```bash
npm view @upamune/yoyou@<版> version bin dist-tags   # 版・bin・latest
bunx @upamune/yoyou@<版> --version                   # → <版>

mkdir -p /tmp/yoyou-try && cd /tmp/yoyou-try
bunx @upamune/yoyou@<版> init
cat .mcp.json                                        # "command": "bunx", "args": ["@upamune/yoyou@<版>", "mcp"]
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | bunx @upamune/yoyou@<版> mcp                     # 2 行の応答（serverInfo と tools）が返る
```

最後に、MCP クライアント（Claude Code など）でこのフォルダを開き、`yoyou` のサーバーが接続されて
`whoami` などのツールが見えることを確かめる（API に繋ぐには `yoyou login` か `YOYOU_API_URL` / `YOYOU_TOKEN`）。

## 取り下げ

- `npm unpublish` はしない。`.mcp.json` が版を固定しているので、消すとその版を固定したプロジェクトの MCP サーバーが
  起動しなくなる（npm も公開から 72 時間を過ぎた版の unpublish を制限している）
- 問題のある版は、直した版を出してから非推奨にする。非推奨の版も入れられるが、入れるときに警告が出る

  ```bash
  npm deprecate @upamune/yoyou@<版> "<理由>。<新しい版> 以降を使い、yoyou init --force で .mcp.json を更新してください"
  ```

- `latest` を誤った版に進めたときは `npm dist-tag add @upamune/yoyou@<正しい版> latest`
- 例外は秘密（トークンなど）を含めてしまったとき。まず秘密を失効させ、72 時間以内なら unpublish する

## 公開前に手元で使う

npm に出す前（や、未公開の変更を試すとき）は、リポジトリから Bun で動かす。先にリポジトリ直下で `bun install` しておく
（`effect` をリポジトリの `node_modules` から読む）。

### リポジトリのファイルを直接実行する

```bash
bun /path/to/yoyou/packages/cli/src/cli.ts --version
alias yoyou="bun /path/to/yoyou/packages/cli/src/cli.ts"
yoyou init                              # どのフォルダからでも動く
```

`yoyou init` は公開後の形（`bunx @upamune/yoyou@<版> mcp`）を書くので、未公開のうちは `.mcp.json` の
`yoyou` を次のように書き換える（パスは絶対パス）。一度書き換えれば、`yoyou init` を `--force` 無しで再実行しても
上書きされない。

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

### `bun link` でコマンドにする

```bash
cd /path/to/yoyou/packages/cli
bun link                                # ~/.bun/bin/yoyou がリポジトリの src/cli.ts を指す
yoyou --version
```

`~/.bun/bin` が `PATH` に入っていれば、`.mcp.json` は `{"command": "yoyou", "args": ["mcp"]}` でもよい
（MCP クライアントが起動するときの `PATH` に `~/.bun/bin` が無い環境では、上の `bun` と絶対パスの形を使う）。
リポジトリを直接指すので、`git pull` した変更がそのまま反映される。やめるときは同じディレクトリで `bun unlink`。

### 公開前の tarball を入れる

`mise run release:check` が作った tarball は、公開するものと同じ中身をそのまま入れられる。

```bash
bun add -g /path/to/yoyou/packages/cli/dist/upamune-yoyou-<版>.tgz
yoyou --version
```

この場合も `.mcp.json` の `bunx @upamune/yoyou@<版>` は公開されるまで npm から取れないので、
`{"command": "yoyou", "args": ["mcp"]}` に書き換える。
