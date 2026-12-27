# リリース（CLI `@upamune/yoyou` の npm 公開）

npm に載せるのは `packages/cli`（`@upamune/yoyou`、コマンド名 `yoyou`）だけ。
Worker（`workers/*`）はそれぞれの Cloudflare アカウントに `wrangler deploy` するもので、
`packages/access` / `packages/client` は Worker が取り込むので、どれも npm には出さない。

初回は持ち主の npm アカウントで公開する。以降の安定版は GitHub Actions から公開できる。
未公開の版を試す場合は [公開前に手元で使う](#公開前に手元で使う) を参照。

## 配布の形

- [Node.js](https://nodejs.org/) 24 で動く（`engines.node` は `>=24.2`。入口の判定に使う `import.meta.main` が 24.2 から）。`src/cli.ts` を esbuild
  （`packages/cli/scripts/build.ts`、`npm run build -w @upamune/yoyou`。`prepack` でも動く）で 1 ファイルの ESM `dist/yoyou.js` に束ね、`bin.yoyou` はそれを指す（先頭行は `#!/usr/bin/env node`）。`effect` は束ねず依存のままにする。
  `dist/yoyou.js` はビルドの成果物でコミットしない
- 同梱するのは `dist/yoyou.js`、`templates`、`README.md`、`LICENSE`、`package.json`（`.ts` のソースは入れない）。
  `packages/cli/README.md` は npm のページ用の短い説明、`packages/cli/LICENSE` はリポジトリ直下の `LICENSE` の写し
  （npm はパッケージ直下のものしか拾わないため。ずれはテストで見つかる）
- 依存は `effect` だけ。`workspace:` などレジストリに無い指定は使わない（テストで検査する）

JS に束ねるのは、Node.js が `node_modules` の中の TypeScript を型除去して実行しないため（Node.js 24 の組み込みの型除去は
`node_modules` 配下では働かない）。ビルドは esbuild の 1 工程だけで、リポジトリから動かす使い方（下記）は
Node.js が `src/cli.ts` をそのまま実行するので、両方とも同じソースから動く。束ねた成果物は
`release:check` と `packages/cli/scripts/package.test.ts` で確かめる。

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

書き換えたら `npm install` で `package-lock.json`（ワークスペースの版が載っている）も更新してコミットする。

### `.mcp.json` が版を固定している理由

`yoyou init` は `.mcp.json` に `npx -y @upamune/yoyou@<版> mcp` を書く（版は `VERSION`。`-y` はインストールの確認を出さないため）。

- 同時に置くスキル（`.claude/skills/yoyou/`）は、その版の CLI に同梱されたもので、MCP のツールの説明と対応している。
  版を書かないと、`npx` が起動のたびに最新版を取りに行き、スキルとサーバーがずれる
- 古い版を固定したプロジェクトは、その版のまま動き続ける。新しい版に上げるときは、そのプロジェクトで
  `npx -y @upamune/yoyou@<新しい版> init --force` を実行する（スキルと `.mcp.json` の `yoyou` を書き直す。他のサーバーの定義は残す）。以前の版の `.mcp.json`（移行前の書き方）が残っているプロジェクトも、一度 `init --force` で書き直す
- そのため公開済みの版は消さない（[取り下げ](#取り下げ)）

## 公開前の確認

```bash
mise run ci              # format / lint / typecheck / test / build（CLI の束ねも含む）
mise run release:check   # パック → インストール → 起動の通しの確認
```

`mise run release:check`（`packages/cli/scripts/release-check.ts`）は次を確かめる。npm には何も書き込まない。

1. `dist/yoyou.js` をビルドし、`npm pack` で `packages/cli/dist/upamune-yoyou-<版>.tgz` を作り、同梱物に過不足が無く、テスト・`testing/`・
   `.env` などが入っていないこと
2. その tarball を返す手元だけのレジストリを立て（`@upamune/yoyou` 以外は npm のレジストリへ中継）、
   一時ディレクトリに `npm install @upamune/yoyou@<版>` で入れられること
3. 入れた `yoyou` で `--version`（版が一致）、`--help`、`init`（スキルと `.mcp.json` の中身）、
   `mcp`（stdio で MCP の `initialize` と `tools/list` に応答する）が動くこと
4. `init` が書いた `.mcp.json` の `command` / `args`（`npx -y @upamune/yoyou@<版> mcp`）を、空の npm キャッシュでそのまま
   起動して MCP が応答すること。初回の `npx` はインストールの経過を出すことがあるので、JSON-RPC 以外が標準出力（MCP の通信路）に
   混ざらないことも見る。続けて `npx -y @upamune/yoyou@<版> --version`

`~/.npmrc` や `npm_config_*` の環境変数は使わず、隔離して動かす。依存（`effect`）の取得に npm のレジストリへのネットワークが要る。手元の `YOYOU_*` の設定やトークンは子プロセスに渡さない。
`packages/cli` にコミットしていない変更があると注意を出す（`npm pack` はディスクの中身を詰めるため）。
CI でも `release-check` ジョブとして毎回動く（公開はしない）。

ネットワークを使わない検査（版の一致、`.mcp.json` の版とパッケージ名、`dist/yoyou.js` の shebang と実行権限、
`npm pack --dry-run` の中身、LICENSE の一致など）は `packages/cli/scripts/package.test.ts` にあり、`mise run test` に含まれる。

## 安定版を自動公開する

[Publish CLI to npm](../.github/workflows/npm.yml) は、`packages/cli/package.json` の変更が
`main` に入ると起動する。版を上げるときは [版付け](#版付け) の 3 ファイルをまとめてコミットする。

1. npm の `latest` より新しく、まだ登録されていない安定版だけを公開対象とする。
   パッケージがまだ存在しない場合、試験版、同じ版、古い版は公開しない。
2. CLI のテストと `release:check` を実行する。公開対象の版だけ、生成した tarball を
   `npm publish --dry-run` で確認してから公開ジョブに渡す。公開済みの版は dry-run でも npm が拒否する。
3. 公開ジョブは GitHub の `npm` 環境で、検査した tarball をそのまま `--provenance` 付きで公開する。
   公開前にビルド時の SHA-512 と照合する。リポジトリのコードは実行しない。OIDC の権限はこのジョブだけが持つ。
4. 公開権限を持たない別のジョブが npm からその版をインストールし、`npm audit signatures` で署名を検証する。
   CLI 自身の [Provenance](https://docs.npmjs.com/viewing-package-provenance/) に記録された SHA-512、
   コミット、リポジトリ、ブランチ、ワークフローが今回のビルドと一致しなければ失敗する。
   この時点で公開は完了しているため、検証に失敗した場合は原因を確認して検証ジョブだけを再実行する。

再試行は GitHub Actions で `main` を選んで手動実行する。
未公開の新しい安定版があれば実際に公開される。公開後は [公開後の確認](#公開後の確認) を行う。

### Trusted Publishing の設定

初回の公開後に [npm の Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) を登録する。
GitHub の `npm` 環境でデプロイを `main` ブランチに限定し、npm 側でもリポジトリ・ワークフロー名・
環境名を指定する。GitHub Secrets への npm トークンの登録は不要。

```bash
npm trust github @upamune/yoyou --repository upamune/yoyou --file npm.yml --environment npm --allow-publish
npm trust list @upamune/yoyou
```

## 初回の公開と試験版

初回と試験版は持ち主が自分の npm アカウントで認証する。エージェントや CI には npm のトークンを渡さない。

前提:

- `@upamune` スコープを持つ npm アカウント（ユーザー名か組織）に `npm login` している
- そのアカウントで 2 要素認証を有効にしている（公開時にワンタイムパスワードを求められる）

```bash
git switch main && git pull --ff-only
git status --porcelain                 # 空であること
# 版を上げるコミット（package.json と src/version.ts、package-lock.json）が main に入っていること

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
  パッケージのディレクトリから `npm publish` し直すと、確かめたものと別に詰め直すことになる
- `--access public`: スコープ付きのパッケージは既定で非公開扱いになるため（`publishConfig.access` にも書いてある）
- 手元から公開するときは `--provenance` を付けない。来歴証明は自動公開のジョブで付ける。
- タグは `cli-v<版>`（Worker と区別するため `cli-` を付ける）。公開に失敗したら作ったタグを消す（`git tag -d cli-v<版>`）

## 公開後の確認

初回の `0.1.0` は手元で公開したため、Provenance が付くのは安定版の `0.1.1` から。
空のディレクトリで次のように確認できる。依存パッケージにも証明があるため、CLI 自身の結果を確認する。

```bash
npm install --ignore-scripts --save-exact @upamune/yoyou@<版>
npm audit signatures --json --include-attestations > signatures.json
jq -e '.verified[] | select(.name == "@upamune/yoyou") | .attestations.provenance.predicateType' signatures.json
```

```bash
npm view @upamune/yoyou@<版> version bin dist-tags   # 版・bin・latest
npx -y @upamune/yoyou@<版> --version                 # → <版>

mkdir -p /tmp/yoyou-try && cd /tmp/yoyou-try
npx -y @upamune/yoyou@<版> init
cat .mcp.json                                        # "command": "npx", "args": ["-y", "@upamune/yoyou@<版>", "mcp"]
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | npx -y @upamune/yoyou@<版> mcp                   # 2 行の応答（serverInfo と tools）が返る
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

npm に出す前（や、未公開の変更を試すとき）は、リポジトリから Node.js で動かす。先にリポジトリ直下で `npm install` しておく
（`effect` をリポジトリの `node_modules` から読む）。

### リポジトリのファイルを直接実行する

```bash
node /path/to/yoyou/packages/cli/src/cli.ts --version
alias yoyou="node /path/to/yoyou/packages/cli/src/cli.ts"
yoyou init                              # どのフォルダからでも動く
```

`yoyou init` は公開後の形（`npx -y @upamune/yoyou@<版> mcp`）を書くので、未公開のうちは `.mcp.json` の
`yoyou` を次のように書き換える（パスは絶対パス）。一度書き換えれば、`yoyou init` を `--force` 無しで再実行しても
上書きされない。

```json
{
  "mcpServers": {
    "yoyou": {
      "command": "node",
      "args": ["/path/to/yoyou/packages/cli/src/cli.ts", "mcp"]
    }
  }
}
```

### `npm link` でコマンドにする

```bash
cd /path/to/yoyou/packages/cli
npm run build                           # dist/yoyou.js を作る
npm link                                # グローバルの yoyou がリポジトリの dist/yoyou.js を指す
yoyou --version
```

npm のグローバルの bin ディレクトリが `PATH` に入っていれば、`.mcp.json` は `{"command": "yoyou", "args": ["mcp"]}` でもよい
（MCP クライアントが起動するときの `PATH` に無い環境では、上の `node` と絶対パスの形を使う）。
束ねた `dist/yoyou.js` を指すので、`git pull` したあとは `npm run build -w @upamune/yoyou` をやり直す
（`node` と `src/cli.ts` の形なら、`git pull` だけで反映される）。やめるときは `npm unlink -g @upamune/yoyou`。

### 公開前の tarball を入れる

`mise run release:check` が作った tarball は、公開するものと同じ中身をそのまま入れられる。

```bash
npm install -g /path/to/yoyou/packages/cli/dist/upamune-yoyou-<版>.tgz
yoyou --version
```

この場合も `.mcp.json` の `npx -y @upamune/yoyou@<版>` は公開されるまで npm から取れないので、
`{"command": "yoyou", "args": ["mcp"]}` に書き換える。
