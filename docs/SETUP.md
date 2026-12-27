# セットアップ

自分の Cloudflare アカウントと自分のドメインで yoyou を立てる手順。
上から順にコマンドを実行すれば、最初のサイトを公開して開くところまで進む。

以下では自分のドメインを `example.com`、サイトのベースドメイン（`BASE_DOMAIN`）も `example.com` とする。
サイトは `https://<site>.example.com/`、管理 API は `https://api.example.com/`、管理 Web UI は `https://admin.example.com/` になる。

## できあがる構成

| Cloudflare の資源 | 名前 | 使い道 |
| --- | --- | --- |
| R2 バケット | `yoyou-sites` | サイトのファイル（リビジョンごとの不変スナップショット）とアップロードされたファイル |
| D1 データベース | `yoyou` | サイト・リビジョン・公開範囲・招待・トークン・監査ログ、プラットフォーム API の DB |
| Worker | `yoyou-delivery` | 配信。ルート `*.example.com/*` |
| Worker | `yoyou-api` | 管理 API（`api.example.com/*`）とプラットフォーム API（`*.example.com/_yoyou/api/*`）。Durable Objects（WebSocket・Warehouse・回数の上限）と Workers AI を使う |
| Worker | `yoyou-admin` | 管理ホスト。ルート `admin.example.com/*`。管理 Web UI（`apps/admin`）を配り、`/api/*` を `yoyou-api` へサービスバインディングで中継し、`/auth/*` でサイトのログインの認可コードを発行させる（手順 3・5） |
| Access アプリケーション | 任意（例: `yoyou admin`） | **管理ホスト `admin.example.com` 全体**と、管理セッションの交換 `api.example.com/v1/session` に掛ける。サイトのホスト（`*.example.com` やその `/_yoyou/auth`）には掛けない（手順 3） |

個人値（ドメイン・D1 の ID・Access の値）はリポジトリの `wrangler.jsonc` に書かない。
`.env` に書き、`npm run configure` で各 Worker の `wrangler.local.jsonc` を作ってデプロイに使う。
どちらも `.gitignore` 済みでコミットされない。

## 0. 前提

- Cloudflare のアカウントと、Cloudflare で DNS を管理しているドメイン（ゾーン）
- R2 を有効にしてあること（ダッシュボードの R2 から有効化する。無料枠あり）
- [mise](https://mise.jdx.dev/)（Node.js 24 などのツールの版を揃える。mise が無くても、Node.js 24 と npm があれば足りる）

```bash
git clone https://github.com/upamune/yoyou.git
cd yoyou
mise install
npm install
npx wrangler login          # ブラウザで Cloudflare にログインする
```

`BASE_DOMAIN` はゾーンの直下（`example.com`）を勧める。Universal SSL の証明書は `*.example.com` の
1 階層までなので、`sites.example.com` のような深い場所に置くと `*.sites.example.com` の証明書を
別に用意する必要がある（Advanced Certificate Manager など）。

## 1. R2 と D1 を作る

```bash
npx wrangler r2 bucket create yoyou-sites
npx wrangler d1 create yoyou
```

`d1 create` の出力にある `database_id`（UUID）を控える。手順 4 で `.env` に入れる。
（`wrangler.jsonc` への追記を尋ねられたら断る。リポジトリの設定はダミー値のままにする）

## 2. DNS にワイルドカードのレコードを置く

Worker のルートが動くには、そのホスト名がプロキシ済みの DNS レコードを持っている必要がある。
ダッシュボードの「DNS」→「Records」で次のレコードを追加する（`api.example.com` もこれで賄える）。

| Type   | Name | 内容    | Proxy                   |
| ------ | ---- | ------- | ----------------------- |
| `AAAA` | `*`  | `100::` | Proxied（オレンジの雲） |

`100::` はどこにも届かないダミーのアドレスで、リクエストは Worker が返すのでオリジンは要らない。

同じゾーンの `www.example.com` などで別のサイトを動かしているなら注意する。配信 Worker のルート
`*.example.com/*` がそのホストも拾い、yoyou の予約名（`www` / `api` / `admin`）は 404 を返す。
そのホストだけ Worker を外すルート（Worker を「なし」にした `www.example.com/*`）を足すか、
`BASE_DOMAIN` を別のゾーンにする。

## 3. Cloudflare Access を設定する

閲覧者は Cloudflare Access のメール認証（One-time PIN）でログインする。Access のアプリケーションは
**管理ホスト `admin.example.com` にだけ**掛け、サイトのホスト（`*.example.com`）には掛けない
（仕組みは [DELIVERY.md](DELIVERY.md) の「閲覧者の同定」と「Access の設定とログイン導線」）。

- public のページは誰でも見られる必要があるので、サイトのホスト全体は Access の後ろに置かない
- サイトのログインは管理ホストを経由する。自動ログインと「ログインして開く」（`/_yoyou/login`）はどちらも管理ホストの
  `/auth/site` へ送り、そこで Access のログインを通った人にだけ、そのサイト宛ての短命・単回使用の認可コードを出す。
  サイトの `/_yoyou/auth` はそのコードを受け取ってセッションを作るだけなので、**`/_yoyou/auth` にも `/_yoyou/login` にも
  Access を掛けない**（掛けると、メール認証の往復のあいだに 60 秒のコードが切れてログインが終わらない）
- 同じアプリで管理 Web UI（手順 9）と管理セッションの交換（手順 8）も守る

1. ダッシュボードの Zero Trust を開き、初回ならチーム名を決める。チームドメイン
   `<チーム名>.cloudflareaccess.com` を控える（Free プランは 50 ユーザーまで）
2. 「Settings」→「Authentication」の Login methods で **One-time PIN** が有効なことを確かめる
3. 「Access」→「Applications」→「Add an application」→ **Self-hosted** を選び、次のように設定する

   | 項目 | 値 |
   | --- | --- |
   | Application name | 任意（例: `yoyou admin`） |
   | Session Duration | 例: `24 hours`（ログインが持つ時間。サイトの yoyou の Cookie も同じ時間で切れる） |
   | Public hostname（1 つ目） | Subdomain `admin`、Domain `example.com`、Path は空（ホスト全体。`/auth/site` を含む） |
   | Public hostname（2 つ目） | Subdomain `api`、Domain `example.com`、Path `v1/session` |
   | Policy | Action `Allow`、Include に **Emails** で自分と招待する人のメールアドレス |
   | Cookie settings | HttpOnly は有効のまま |

4. 作ったアプリケーションの設定画面（Overview / Basic information）にある
   **Application Audience (AUD) Tag** を控える（手順 4 で `ADMIN_ACCESS_AUD` に入れる）

Access のポリシーは「そもそもログインできる人」を決め、どのサイトを見られるかは yoyou の公開範囲と
招待（[API.md](API.md)）で決まる。ポリシーを Everyone のように広げると、メールを受け取れる誰もが
ログインでき、public のサイトの DB やファイルに書き込めるようになる
（[PLATFORM.md](PLATFORM.md) の「読み書きの可否」）。招待する人のアドレスだけを並べておく。

招待した人もサイトを見るときはこのアプリでログインする。ログインした人は管理 Web UI も開けるが、
`ADMIN_EMAILS`（手順 4）に入っていなければ、editor として招待されたサイトしか扱えない（手順 8）。

招待リンク（[API.md](API.md) の「招待リンク」）で人を招くときも、受け取った人はこのアプリでログインする。
ポリシーがメールアドレスの列挙なら、リンクを渡す相手のアドレスも足しておく（足さないと Access の画面で止まる）。
相手のアドレスを前もって知らない使い方なら、Include を **Emails ending in**（例: `@example.org`）のように
組織のドメインで広げる。Everyone まで広げたときの注意は上のとおり。

以前の版の手順で、サイトのログイン用に `*.example.com/_yoyou/auth` を対象にした Access アプリを作っていたなら、
そのアプリは削除する（いまの版のログインを横取りして壊す）。

## 4. `.env` を書いて Worker の設定を作る

```bash
cp .env.example .env
$EDITOR .env
```

| 変数 | 値 |
| --- | --- |
| `BASE_DOMAIN` | `example.com` |
| `ZONE_NAME` | ゾーン名。`BASE_DOMAIN` と同じなら空でよい |
| `D1_DATABASE_ID` | 手順 1 の `database_id` |
| `ACCESS_TEAM_DOMAIN` | 手順 3-1 のチームドメイン（例: `myteam.cloudflareaccess.com`） |
| `ADMIN_ACCESS_AUD` | 手順 3-4 の AUD タグ。空だとサイトのログインも管理 Web UI も動かない（`POST /v1/session` と `/auth/site` が 503） |
| `ADMIN_EMAILS` | admin の権限を与えるメールアドレス（カンマ区切り。ふつうは自分） |
| `ACCESS_AUD` | 閲覧者の同定を有効にする値。空だとログインの導線ごと止まり、public のサイトしか見えない。サイトのホスト全体を Access の後ろに置く構成（[DELIVERY.md](DELIVERY.md) の「ヘッダの経路と Cookie の経路」）ならそのアプリの AUD タグ。そうでなければサイトのホストに Access のアプリは無いので、`ADMIN_ACCESS_AUD` と重ならない任意の文字列（例: `site-login`）を入れる |
| `AI_MODEL` など | 任意。書かなければ `workers/api/wrangler.jsonc` の既定値。`AI_MODEL=` と空にすると AI を止める |
| `OLLAMA_MODEL` / `OLLAMA_MODELS` | 任意。Ollama Cloud を中継先に使うときだけ（手順 5-1）。キー（`OLLAMA_API_KEY`）は `.env` に書かない |

```bash
npm run configure
```

`workers/api/wrangler.local.jsonc` と `workers/delivery/wrangler.local.jsonc`（と、管理 Web UI の `apps/admin/wrangler.local.jsonc`）ができる。
リポジトリの `wrangler.jsonc` に、`database_id`・`vars`・`routes` を差し込み、`workers_dev` を止めたもの。
`.env` を直したら `npm run configure` で作り直す。

## 5. マイグレーションと Worker のデプロイ

```bash
cd workers/api
npx wrangler d1 migrations apply yoyou --remote --config wrangler.local.jsonc
npx wrangler deploy --config wrangler.local.jsonc

cd ../delivery
npx wrangler deploy --config wrangler.local.jsonc

cd ../../apps/admin
npx vite build
npx wrangler deploy --config wrangler.local.jsonc
cd ../..
```

管理ホストの Worker（`yoyou-admin`）はサービスバインディングで API Worker を呼ぶので、API Worker の後にデプロイする。
サイトのログインはこの Worker の `/auth/site` を通るので、管理 Web UI を使わなくてもデプロイする（手順 9）。
`apps/admin/wrangler.local.jsonc` の `assets.run_worker_first` に `/api/*` と `/auth/*` が入っていることを確かめる
（`npm run configure` が必ず入れる。欠けた古い生成物でデプロイすると、`/auth/site` が管理 Web UI の
「ページが見つかりません」になり、誰も private / invited のサイトにログインできない）。

API Worker の初回のデプロイで Durable Objects（`Room` / `Warehouse` / `Limiter`）と AI の呼び出し回数の上限
（`AI_RATE_LIMIT` / `AI_IMAGE_RATE_LIMIT` / `OLLAMA_RATE_LIMIT`）も作られる。以後の更新は「更新するとき」の手順で行う。

### 5-1. Ollama Cloud を使う（任意）

ページから `provider: "ollama"` で Ollama Cloud（ollama.com のホスト型 API）のモデルを呼べるようにする
（[PLATFORM.md](PLATFORM.md) の「AI」）。使わないなら飛ばしてよい（`provider: "ollama"` は 503 になる）。

1. [ollama.com の設定](https://ollama.com/settings/keys)で API キーを作る
2. `.env` に使ってよいモデルを書き、`npm run configure` で設定を作り直す。名前は
   `curl https://ollama.com/api/tags -H "Authorization: Bearer <キー>"` で見られるもの（`:cloud` の付かない名前）

   ```bash
   OLLAMA_MODEL=gpt-oss:120b        # model を省いたときのモデル
   OLLAMA_MODELS=gpt-oss:20b        # ほかに選べるモデル（カンマ区切り）
   ```

3. キーを API Worker の Secret に入れ、デプロイし直す（キーはリポジトリにも `.env` にも置かない）

   ```bash
   cd workers/api
   npx wrangler secret put OLLAMA_API_KEY --config wrangler.local.jsonc
   npx wrangler deploy --config wrangler.local.jsonc
   ```

ローカルの `mise run dev` で試すときは、`workers/api/.dev.vars`（.gitignore 済み）に `OLLAMA_API_KEY=...` を書く。

## 6. 最初の管理トークンを発行する

```bash
cd workers/api
npm run token:bootstrap -- --email you@example.com
```

トークンの平文が一度だけ表示されるので、パスワードマネージャなどに保存する。
続けて表示された `npx wrangler d1 execute ... --remote --config 'wrangler.local.jsonc' --command '...'` を
そのまま実行すると、D1 にトークンのハッシュだけが登録される（平文は D1 にも SQL にも残らない）。

- `--email` には Access でログインするときのメールアドレスを入れる。このトークンで作ったサイトの所有者になり、
  private のサイトをブラウザで見られるのはこのアドレス（と招待した editor）になる
- 既定は全権（`admin`、名前空間 `*`）。2 本目以降（エージェント用や招待した人用）は、
  このトークンで `POST /v1/tokens`（MCP なら `issue_token`）から絞って発行する（[API.md](API.md)）

```bash
cd ../..
export YOYOU_TOKEN='<表示されたトークン>'     # 試すときだけ。シェルの履歴に残したくなければ yoyou login を使う
curl -H "Authorization: Bearer $YOYOU_TOKEN" https://api.example.com/v1/me
```

## 7. 最初のサイトを公開する

CLI（[CLI.md](CLI.md)）は npm の `@upamune/yoyou` として公開する準備ができているが、まだ公開していない。
それまではリポジトリから Node.js で動かす（`npm link` でコマンドにする方法などは
[RELEASE.md の「公開前に手元で使う」](RELEASE.md#公開前に手元で使う)）。公開後は `npm install -g @upamune/yoyou` で入れられる。

```bash
alias yoyou="node $PWD/packages/cli/src/cli.ts"

yoyou login --api https://api.example.com     # トークンを貼る（~/.config/yoyou/config.json に保存）
mkdir -p hello && echo '<h1>hello</h1>' > hello/index.html
yoyou deploy ./hello hello                    # → https://hello.example.com/
```

新しいサイトは `private` で始まる。ブラウザで URL を直接開くと、未ログインなら自動で
管理ホスト（`admin.example.com`）の Access に進む。メール認証を通ると元のページに戻り、
`--email` に入れたアドレスならページが見える。管理 Web UI の「開く」も、public 以外のサイトではこのログインを通して開く。
誰にでも見せるなら公開範囲を変える:

```bash
curl -X PUT -H "Authorization: Bearer $YOYOU_TOKEN" -H "Content-Type: application/json" \
  -d '{"visibility":"public"}' https://api.example.com/v1/sites/hello/visibility
```

友人に見せるなら `invited` にして招待する（`PUT /v1/sites/hello/invitations`。Access のポリシーにも
その人のアドレスを足す）。エージェントに使わせるなら `yoyou init` でスキルと `.mcp.json` を置く。

## 8. 管理セッション

管理 Web UI のように、API トークンを持たないブラウザから管理 API を使うときの入口が
`POST /v1/session`（[API.md](API.md) の「管理セッション」）。手順 3 のアプリが `api.example.com/v1/session` も守り、
手順 4 の `ADMIN_ACCESS_AUD` / `ADMIN_EMAILS` で有効になっている。Access を通したブラウザから
`POST https://api.example.com/v1/session` を呼んでトークンが返れば動いている。

- `ADMIN_EMAILS` に入っている人は admin、ポリシーを通ったそれ以外の人は「editor として招待されたサイトだけを扱える」
  権限のセッションを得る。Access のポリシーは「交換できる人」を絞るために使う
- `ADMIN_EMAILS` を変えたら `npm run configure` して API Worker をデプロイし直す
- `ACCESS_AUD` には `ADMIN_ACCESS_AUD` と同じ AUD を入れない（サイトのホストで受け取った JWT を、管理の交換に使わせない）。
  重なっていると `npm run configure` はエラーにし、API Worker も交換を 503 にする

## 9. 管理 Web UI

`https://admin.example.com/` で、サイト・リビジョン・公開範囲・招待・招待リンク・トークン・監査ログを扱う
管理画面（`apps/admin`）が動く。管理ホストの Worker は手順 5 でデプロイしてある
（`npm run configure` が `apps/admin/wrangler.local.jsonc` にルート `admin.example.com/*` と `run_worker_first` を書く）。

管理画面は Access のログインだけで使う（トークンを貼る手順は無い）。ページを開くと、管理画面の Worker が
`/api/v1/session` を API Worker に中継し、Access の JWT を 15 分の管理トークンに換える。以後の呼び出しも同じオリジンの
`/api/v1/*` を通るので、API Worker に CORS は付けない（[API.md](API.md) の「管理 Web UI からの呼び出し」）。

`https://admin.example.com/` を開く。Access のログインのあと、左下に自分のメールアドレスが出れば使える。
`ADMIN_EMAILS` に入っていない人は「editor として招待されたサイト」だけが一覧に出て、トークンと監査ログは出ない。

- 静的アセット（`dist/`）は Workers の静的アセットとして配り、`/api/*` と `/auth/*` だけを Worker が受ける。
  `/api/*` はサービスバインディング（`API` → `yoyou-api`）で API Worker に渡し、`/auth/site` はサイトのログインの
  認可コードを API Worker に発行させて、サイトの `/_yoyou/auth` へ戻す
- ルート `admin.example.com/*` は配信 Worker の `*.example.com/*` より具体的なので、こちらが優先される。
  `admin` はサイト名に使えない予約名（配信 Worker も `admin.` をサイトとして扱わない）
- DNS は手順 2 のワイルドカードのレコードで足りる

- 管理画面のホストは Access がホスト全体を守る。中継は同じオリジン（`Origin` / `Sec-Fetch-Site`）からの呼び出しだけを通し、
  別のサイトのページからの `POST /api/v1/session` などは 403 にする（Access の Cookie は別サイトからの fetch にも付くため）
- 応答には CSP（`script-src 'self'`、`connect-src 'self'`、`frame-ancestors 'none'` など）を付ける（`apps/admin/public/_headers`）
- 更新は「更新するとき」の手順で、ほかの Worker と一緒に行う

### 手元で動かす

手元には Access が無いので、手元の API Worker に発行した admin の API トークンを `YOYOU_DEV_TOKEN` で渡す。
Vite の開発サーバが `POST /api/v1/session` を受けて、そのトークンを管理セッションの形で返す（開発時だけ。ビルドには入らない）。

```bash
# 手元の API Worker（CLI.md の「手元の API Worker を相手に動かす」）を http://localhost:8787 で動かしておく
cd apps/admin
YOYOU_DEV_TOKEN='<手元の admin トークン>' npx vite     # http://localhost:5173
```

API Worker の URL が違うなら `YOYOU_API_URL` で渡す。手元の API Worker の AI は Cloudflare へのログインが要るので、
ログインせずに試すなら `wrangler.jsonc` から `ai` を外した設定で `wrangler dev` する。

## 更新するとき

```bash
git pull
npm install
npm run configure                                   # 毎回作り直す（wrangler.jsonc の変更を wrangler.local.jsonc に取り込む）
cd workers/api
npx wrangler d1 migrations apply yoyou --remote --config wrangler.local.jsonc
npx wrangler deploy --config wrangler.local.jsonc
cd ../delivery && npx wrangler deploy --config wrangler.local.jsonc
cd ../../apps/admin && npx vite build && npx wrangler deploy --config wrangler.local.jsonc
```

`wrangler.local.jsonc` は `npm run configure` を実行した時点のリポジトリの `wrangler.jsonc` から作られる。
`git pull` のあとに作り直さずにデプロイすると、新しい版で増えた設定（ルート・`run_worker_first` など）が抜けたまま
古い設定でデプロイされるので、`.env` を変えていなくても毎回作り直す。

サイト名 `admin` は管理 Web UI のための予約名になった。前から `admin` という名前のサイトがあるなら、
そのサイトは配信されなくなり、デプロイと作成もできない（閲覧と `DELETE /v1/sites/admin` での削除はできる）。
中身を別の名前のサイトへデプロイし直してから消す。

サイトのログインが管理ホスト経由（`/auth/site`）になった版へ上げるときは、あわせて次を行う
（手順 3 と [DELIVERY.md](DELIVERY.md) の「Access の設定とログイン導線」）。

- 手順 3 のアプリ（`ADMIN_ACCESS_AUD`）に、管理ホスト `admin.example.com` 全体が入っていることを確かめる
- サイトのログイン用に作った `*.example.com/_yoyou/auth` の Access アプリを削除する。`.env` の `ACCESS_AUD` はそのアプリの
  AUD のままでよい（`ADMIN_ACCESS_AUD` と重ならない値として残る）
- 管理ホストの Worker（`yoyou-admin`）を、作り直した `wrangler.local.jsonc` でデプロイする（使っていなかった人も）

マイグレーションは Worker を更新する前に当てる（新しい Worker は新しい表を前提にする。[COST.md](COST.md) の「更新するときの注意」）。

## うまく動かないとき

| 症状 | 見るところ |
| --- | --- |
| どのサイトも 404 | DNS の `*` レコードがプロキシ済みか、配信 Worker のルート（`wrangler.local.jsonc` の `routes`）が付いたか |
| 「ログインして開く」のあと、管理画面の「ページが見つかりません」になる | 管理ホストの Worker の `run_worker_first` に `/auth/*` が無い（古い `wrangler.local.jsonc` でデプロイした）。`npm run configure` で作り直し、`apps/admin` をデプロイし直す |
| 「ログインして開く」のあと 404 に戻り続ける | サイトの `/_yoyou/auth` に Access のアプリが掛かっていないか（掛けない。手順 3）。`ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` が空でないか。ログインしたアドレスが所有者か招待済みか |
| 「ログインして開く」のあと Authentication failed | 管理ホスト `admin.example.com` 全体が `ADMIN_ACCESS_AUD` の Access アプリに入っているか（`/auth/site` に Access の JWT が届かない） |
| ページからの `/_yoyou/api/` が 404 | API Worker のルート `*.example.com/_yoyou/api/*` が付いたか |
| `api.example.com` が証明書エラー・届かない | DNS の `*` レコード、`BASE_DOMAIN` がゾーン直下か（手順 0） |
| AI の API が 503 | `AI_MODEL` が空になっていないか。`provider: "ollama"` なら、Secret の `OLLAMA_API_KEY` を入れたか（`npx wrangler secret list --config wrangler.local.jsonc`）、`OLLAMA_MODEL` / `OLLAMA_MODELS` が空でないか |
| 招待リンクを開くと Access の画面で止まる | 手順 3 の Access のポリシーに、リンクを受け取った人のアドレス（かドメイン）が入っているか |
| `POST /v1/session` が 503 / 401 | 503 は `ADMIN_ACCESS_AUD` が空。401 は Access のアプリ（手順 3）が `api.example.com/v1/session` に掛かっていない（`Cf-Access-Jwt-Assertion` が届かない）か、AUD が違う |
| 管理画面が「管理セッションを始められませんでした」 | 503 なら手順 4 の `ADMIN_ACCESS_AUD` が空。401 なら管理画面のホスト（`admin.example.com`）が `ADMIN_ACCESS_AUD` の Access アプリに入っていない（手順 3）。それ以外は API Worker が先にデプロイされているか、`apps/admin/wrangler.jsonc` の `services` が `yoyou-api` を指しているか |
| 管理画面の API が 403 `Forbidden`（別のオリジン） | ブラウザの拡張などが `Origin` を書き換えていないか。管理画面は同じオリジンからの呼び出しだけを中継する |
| `provider: "ollama"` が 502 | キーが正しいか、モデル名が `https://ollama.com/api/tags` にあるか（`npx wrangler tail yoyou-api` に `upstream error ollama.chat status ...` が出る） |

ログアウトは `https://<site>.example.com/_yoyou/logout`（そのホストの yoyou の Cookie を消し、Access からもログアウトする）。
