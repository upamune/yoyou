# 配信と公開範囲

配信 Worker（`workers/delivery`）は `https://<site>.<BASE_DOMAIN>/<path>` を受け、
D1 の公開範囲と招待で閲覧を判定してから R2 のファイルを返す（SPEC 3.1 / 3.4 / 3.6）。

## 経路

| パス | 内容 |
| --- | --- |
| `/<path>` | 現行リビジョン（D1 の `sites.current_revision`）のファイル。末尾 `/` は `index.html` |
| `/rev/<n>/<path>` | リビジョン `n` のプレビュー。`ready` のリビジョンだけ（`uploading` / `failed` は 404） |
| `/rev/<n>` | `/rev/<n>/` へ 301（クエリは保つ） |
| `/_yoyou/login?next=<path>` | ログインの入口（後述。Access は掛けず、管理ホストの `/auth/site` へ送る） |
| `/_yoyou/auth?code=<code>&state=<state>&next=<path>` | 管理ホストから単回使用の認可コードを受け取り、セッションを発行するコールバック（後述） |
| `/_yoyou/logout` | ログアウト（後述） |
| `/_yoyou/join/<token>` | 招待リンクの参加（後述「招待リンクの参加」）。GET だけ（HEAD は 405） |
| `/_yoyou/client.js` | 同梱クライアント（[PLATFORM.md](PLATFORM.md) の「同梱クライアント」）。どのサイトでも同じ中身で、D1 を引かずに返す（`ETag` / `Cache-Control: public, max-age=300`、`If-None-Match` が一致すれば 304） |

`rev/` と `_yoyou/` はサイト直下で予約していて、管理 API はその下にファイルを置かせない。

パスはセグメントごとに percent-decode してから R2 のキーと公開範囲の規則に突き合わせる
（`/%64rafts/` は `/drafts/` の規則で判定される）。デコード後に `/`・`.`・`..`・制御文字（NUL を含む）が
現れるもの、途中の空セグメント（`//`）、壊れたエンコードは 404。

## 公開範囲の判定

サイトの公開期間（開始を含み、終了を含まない）の外では、パス規則にかかわらず `private` を適用する。
開始・終了は独立して省略できる。期間はキャッシュを読む前に毎回判定する。

1. パス規則（`site_path_rules`）のうち、返すファイルのパスに当たる最長のものを採る。
   当たらなければサイトの `visibility`。
   - 規則のパスは `/` で終われば前方一致、そうでなければそのパス自身かその配下
     （`/admin` は `/admin/x` に当たるが `/administrator.html` には当たらない）
   - 判定は `index.html` を補ったあとのパスで行う（`/docs/` と `/docs/index.html` で結果がずれない）
   - 規則は書かれたままの形とデコードした形の両方で当てる（アドレスバーからコピーした
     percent-encoded の規則でも、ファイル名に文字どおり `%20` を含むサイトでも外れない）。
     同じ長さの規則が競合したら制限の強いほうを採る
   - 管理 API は空セグメント（`//`）・`.`・`..`・制御文字を含む規則を 400 で拒否する
2. プレビュー（`/rev/<n>/`）では `public` を `invited` に引き上げる。
   番号は連番で推測できるため、`activate=false` の下書きや取り下げた旧版をインターネットに出さない
3. 閲覧者の招待のロールを決める。サイト単位の招待（`site_invitations`）と、返すファイルのパスに当たる
   パス単位の招待（`site_path_invitations`。当たり方はパス規則と同じで、書かれたままの形とデコードした形の両方で当てる）
   のうち強いもの（editor ＞ viewer）。パス単位の招待は、最長一致で選ばれた規則に限らず、当たる規則のものを
   すべて数える（`/docs/` に招待した人は、その下の `/docs/secret/` の規則のファイルでも `/docs/` の招待を持つ）
4. 公開範囲ごとの閲覧可否:

| 公開範囲 | 見られる人 |
| --- | --- |
| `public` | 誰でも（閲覧者を調べない） |
| `invited` | 所有者（`sites.owner_email`）、そのファイルで viewer / editor の招待を持つメールアドレス |
| `private` | 所有者と、そのファイルで editor の招待を持つメールアドレス |

メールアドレスは大文字小文字を区別しない。招待の種類と管理は [API.md](API.md) の「招待（サイト単位とパス単位）」。

サイトが無い・削除中（管理 API の `DELETE /v1/sites/:site` が掃除している最中）・現行リビジョンが無い・
ファイルが無い・閲覧者を同定できない・権限が無い、は
すべて同じ 404 を返し、サイトやページの存在を漏らさない。public 以外の応答には
`Cache-Control: private, no-store` を付け、すべての応答に `X-Robots-Tag: noindex, nofollow` を付ける。
public の中身には `Cache-Control: no-cache` と `ETag` を付ける（ブラウザは保存してよいが、使う前に毎回確かめる。
`If-None-Match` が当たれば本文なしの 304）。`max-age` を付けないのは、デプロイ・ロールバック・公開範囲の変更を
次の表示からすぐ反映させるため。

### 1 リクエストあたりの読み取り

サイト・パス規則と、必要なら（プレビューの）リビジョンの状態・閲覧者の招待（サイト単位とパス単位の 2 文）を、D1 の 1 往復（1 つの batch）で読む。
招待は、検証する前の JWT から読んだメールアドレスで先に引いておき、JWT を検証したメールアドレスと一致したときだけ使う
（署名の通らない JWT が名乗るメールアドレスでは、招待を使わない）。現行の表示ではプレビューの文は流さない。
回数と費用は [COST.md](COST.md)。

### エッジキャッシュ

public の現行の中身（R2 のオブジェクト）は、Cache API（データセンターごとのキャッシュ）に置き、
2 回目からは R2 を読まない。

- **公開範囲と現行ポインタは毎回 D1 から読む。** キャッシュするのは中身だけで、公開範囲の判定を通ったあとに引く。
  public でなくなった（サイトの公開範囲・パス規則を変えた）ページは、キャッシュに中身が残っていても返さない
- キーは（サイト, サイトの代 = `sites.created_at`, リビジョン, ファイルパス）。リビジョンは作成後に上書きしない
  不変のスナップショットなので、キーが同じなら中身も同じ。デプロイ・ロールバックで現行ポインタが変われば別のキーを
  引き、消して同じ名前で作り直したサイトは代が変わるので、前のサイトの中身は返らない。だから purge は要らない
- 置くのは 16 MiB 以下のファイルだけ。public 以外とプレビュー（`/rev/<n>/`。public でも invited 扱い）は置かない
- 応答の `X-Yoyou-Cache` が `hit`（キャッシュから）か `miss`（R2 から読んでキャッシュに置いた）
- Cache API は workers.dev では何もしない（毎回 R2 を読む）。カスタムドメインのルートで効く

## 閲覧者の同定（Cloudflare Access）

閲覧者は Cloudflare Access の認証結果から発行するホスト限定セッション（`__Host-yoyou-access` Cookie）、または
ホスト全体を Access の後ろに置く構成での `Cf-Access-Jwt-Assertion` ヘッダで同定する。
実装は配信 Worker と API Worker で共有する `packages/access`。

- **`Cf-Access-Jwt-Assertion` ヘッダを優先する。** ホスト全体を Access で守る構成など、Access のアプリを
  通ったリクエストに Access が付けるヘッダがあれば先に検証し、通ればその身元を使う
- ヘッダが無い（空も含む）・検証に通らないなら、ログイン導線で配信 Worker が発行した
  **`__Host-yoyou-access` Cookie** を検証する（管理ホスト経由のログインが発行するホスト限定の不透明
  セッション `ys_…` を D1 の `site_sessions` で対象ホスト・有効期限付きで照合する。Access JWT が
  入っている場合は署名とクレームを検証する）
- ヘッダと Cookie がどちらも通って**別人を指すときは同定しない**（未ログイン扱い。理由は下記「ヘッダの経路と Cookie の経路」）
- Access 自身の `CF_Authorization` Cookie は**使わない**（下記「ログイン CSRF」）
- 同名の Cookie が複数あればすべて（4 つまで。超えたら 1 つも使わない）検証し、通ったものが
  1 人に定まるときだけ同定する（別人のセッションや JWT が混ざっていたら、ヘッダがあっても未ログイン扱い）
- Access JWT の検証では、署名（RS256。公開鍵はチームの `/cdn-cgi/access/certs` から取り、10 分キャッシュ）、
  発行者（`https://<チームドメイン>`）、AUD、有効期限（60 秒のずれまで許容）を確かめる
- 未知の kid（鍵のローテーション直後）なら公開鍵を取り直す（30 秒に 1 回まで）。取得に失敗したら
  5 秒空けて再試行し、その間は手持ちの鍵で検証を続ける
- メールアドレスを持たない JWT（サービストークン）は閲覧者として扱わない
- 検証に失敗したら未ログインと同じ扱い（public 以外は 404）

### ログイン CSRF と管理ホスト経由の認可コード発行

全サイトが同じ親ドメインの下にあるため、あるサイトの JS は `Domain=<BASE_DOMAIN>` を付けて
別のサイトにも届く Cookie を置ける（cookie tossing）。サイトホスト上のパスを Access で保護して
`CF_Authorization` を受け取ると、入口で親ドメイン Cookie を消しても、悪意のある兄弟サイトが
リダイレクトの直後に攻撃者の `Domain=<BASE_DOMAIN>` Cookie を再設置でき、サイト側コールバックが
攻撃者の Access アサーションをそのまま `__Host-yoyou-access` に昇格させてしまう（ログイン CSRF /
身元すり替え）。`next` が招待リンクだった場合は攻撃者のメールアドレスに招待が付与されうる。

そこで Access 認証の受け取りをサイトホストから切り離し、**ユーザーサイトが存在しない管理ホスト**
（既定は `admin.<BASE_DOMAIN>`。別の登録可能ドメインへ置く場合は配信 Worker の `AUTH_ORIGIN` で指定）へ移す。

- **サイトホスト上で Access アサーションを直接セッション化しない。** `/_yoyou/auth` は
  `Cf-Access-Jwt-Assertion` を受け取ってもセッションを発行しない（旧来の直接昇格経路は廃止）
- **管理用 Access アプリ（`ADMIN_ACCESS_AUD`）で身元を確定する。** 管理ホストの `GET /auth/site`
  （`apps/admin`）が管理用 Access の `Cf-Access-Jwt-Assertion` だけをサービスバインディング経由で
  API Worker の `POST /v1/auth/codes` に渡す。API Worker は `ADMIN_ACCESS_AUD`（`ACCESS_AUD` と重複
  しないこと）で署名を検証し、対象サイトホスト（予約名を除く有効な `<site>.<BASE_DOMAIN>` のみ）・
  `state`・メールアドレスに結び付けた**短命（60 秒、最大でも JWT の期限まで）・単回使用の認可コード**を
  D1（`site_auth_codes`）に保存する
- **サイト側コールバックで原子的に消費してホスト限定セッションを発行する。** `/_yoyou/auth`（GET のみ）は
  入口で置いた `__Host-yoyou-login` Cookie とクエリの `state` が一致することを確かめ、D1 の 1 つの batch
  （トランザクション）で `code_hash`・`host`・`state_hash`・未消費・有効期限を条件に認可コードを消費し、
  同時にそのホスト限定の不透明セッション（`ys_…`、ハッシュを D1 の `site_sessions` に保存）を発行して
  `__Host-yoyou-access` Cookie（`Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=<Access セッションの残り秒数>`）を返す。
  `state` が結び付かないコード・再利用コード・別ホスト宛コード・期限切れコードはいずれも拒否する
- **セッションはホストに束縛され、ログアウトで即時に失効する。** 配信 Worker とプラットフォーム API は
  `site_sessions` を `token_hash`・リクエストの `host`・`expires_at` で照合するため、別サイトへ持ち回せない。
  `/_yoyou/logout` は D1 の該当セッションを削除して Cookie を消し、管理ホストの `/cdn-cgi/access/logout` へ送る
- **Cookie の名前は厳密に比べる。** 区切りの空白は ASCII の SP / HTAB だけを落とす。`\u2000__Host-…` のように
  Unicode の空白を前に付けた名前（ブラウザの `__Host-` の検査をすり抜ける）を `__Host-…` と読まない

### ヘッダの経路と Cookie の経路

**ヘッダは別サイトから押し込めない。** ブラウザで動く別オリジンのページが `Cf-Access-Jwt-Assertion` のような
独自のヘッダを付けて送るには CORS のプリフライトが要り、配信 Worker（`OPTIONS` は 405）もプラットフォーム API も
許可を返さない。`<img>`・フォーム・ページの遷移ではヘッダを付けられない。

**Cookie の経路が要る理由。** public のページは誰でも見られる必要があるので、サイトのホスト全体を Access の
後ろには置かない。ふつうのページ（`/<path>`）とプラットフォーム API（`/_yoyou/api/*`）のリクエストには Access の
ヘッダが付かないため、管理ホストで認証した結果をこのホストに持ち越す `__Host-yoyou-access` Cookie で閲覧者を同定する。

- 全サイトを private で使うなどで、サイトのホスト全体を Access の後ろに置く構成もとれる。そのときは
  すべてのリクエストにヘッダが付き、ヘッダが優先される。ヘッダと `__Host-yoyou-access` Cookie が別人を
  指すときは同定しない（押し込みでヘッダの身元が変わっても、既存の `__Host-` セッションを上書きしない）

残存リスク:

- **管理ホストをユーザーサイトと同じ登録可能ドメイン（`admin.<BASE_DOMAIN>`）に置く場合:**
  サイト用の `ACCESS_AUD` と管理用の `ADMIN_ACCESS_AUD` を分離したことで、サイト用 Access JWT の押し込みでは
  管理ホストを騙せない。ただし攻撃者が「兄弟サイトで JS を実行できる」かつ「管理ホスト側の `ADMIN_ACCESS_AUD` の
  Access ポリシーでも許可されている」場合、ブラウザ仕様上は兄弟サイトから `Domain=<BASE_DOMAIN>` の
  `CF_Authorization`（`ADMIN_ACCESS_AUD` 発行のもの）を `admin.<BASE_DOMAIN>/auth/site` へ送る余地が残る
  （Access がホスト限定 Cookie と親ドメイン Cookie をどう扱うかに依存する）。
  **この残存リスクまで完全に閉じるには、管理ホスト（`apps/admin`）をユーザーサイトとは別の登録可能ドメインに
  配置し、配信 Worker の環境変数 `AUTH_ORIGIN` にそのオリジンを設定する。**
- ページ側では Identity API（[PLATFORM.md](PLATFORM.md)）の `email` を表示して、誰としてログインしているかを
  見せるとよい

`__Host-` の Cookie はホストごとなので、サイトごとに 1 回ログインの入口を通る
（管理ホストの Access セッションが残っていればメール認証はやり直さず、すぐ戻ってくる）。

### Access の設定とログイン導線

public のページは誰でも見られる必要があるので、サイトのホスト全体を Access の後ろには置かない。
Access のアプリケーション（self-hosted）は**管理ホスト**（既定は `admin.<BASE_DOMAIN>`、または `AUTH_ORIGIN` の
別ドメイン）に掛け、API Worker の `ADMIN_ACCESS_AUD`（`ACCESS_AUD` とは別アプリ）を設定する。

1. 閲覧者が招待されたページを開く → 未ログインなので 404。本文に「ログインして開く」リンクがある
   （リンクはサイトの有無や閲覧者にかかわらず常に付くので、存在は漏れない）
2. リンク先の `/_yoyou/login?next=<元のパス>` が使い捨ての `state` を `__Host-yoyou-login` Cookie（10 分）に置き、
   管理ホストの `/auth/site?host=<サイトホスト>&state=<state>&next=<元のパス>` へ 302（`Referrer-Policy: no-referrer`）
3. 管理ホストで Access がログインさせる（Access のセッションがあればすぐ通る）。通過したリクエストを
   `apps/admin` Worker の `/auth/site`（トップレベル遷移の GET のみ許可）が受け、Access の
   `Cf-Access-Jwt-Assertion` だけをサービスバインディングで API Worker の `POST /v1/auth/codes` へ渡す
4. API Worker が `ADMIN_ACCESS_AUD` でアサーションを検証して短命（60 秒）・単回使用の認可コードを D1 に保存し、
   管理ホストが `https://<サイトホスト>/_yoyou/auth?code=<code>&state=<state>&next=<元のパス>` へ 302
   （`Referrer-Policy: no-referrer`）
5. サイト側の `/_yoyou/auth`（GET のみ）が `state` Cookie を照合し、D1 で認可コードを原子的に検証・消費して
   このホスト専用の不透明セッション（`__Host-yoyou-access` Cookie）を発行し（`__Host-yoyou-login` は消す）、
   `next` へ 302。`Location` は同じオリジンの絶対 URL にし、外部や別ホストに解釈されうるものはサイトのトップに倒す。
   state 不一致・コード不正／使用済み／別ホスト宛／期限切れは、やり直しのリンクを付けた 404
6. 以後はブラウザがその Cookie を送るので、同じホストの他パスでもプラットフォーム API（`/_yoyou/api/*`）でも
   閲覧者を同定できる

`/_yoyou/logout` は D1 の該当セッションを削除して `__Host-yoyou-access` Cookie を消し、管理ホストの
Access ログアウト（`/cdn-cgi/access/logout`）へ 302 する。ログイン未設定ならサイトのトップへ。
別サイトの `<img>` などから閲覧者をログアウトさせられないよう、`Sec-Fetch-Site` が `same-origin` / `none`
（直接開いた）以外なら 403 にする（ヘッダの無いブラウザ以外のクライアントは通す）。

Access のアプリケーション設定では Cookie の HttpOnly を有効のままにする。

## 招待リンクの参加

管理 API が発行する招待リンク（[API.md](API.md) の「招待リンク」）は `https://<site>.<BASE_DOMAIN>/_yoyou/join/<token>`。
配信 Worker がこの経路で受け、次の順に進める。

1. トークンの SHA-256 でリンクを引き、状態を確かめる（D1 1 往復。ログイン済みなら閲覧者の招待も同じ batch で読む）。
   次のどれかならエラーのページを返す（ログイン前でも同じ。ヘッダ `X-Yoyou-Join-Error` に理由）:

   | 理由 | ステータス | `X-Yoyou-Join-Error` |
   | --- | --- | --- |
   | リンクが無い・形が違う・別のサイトのリンク | 404 | `not-found` |
   | 失効させた | 410 | `revoked` |
   | 対象が消えた（サイトの削除中・削除・作り直し、パス規則を外した・作り直した） | 410 | `target-gone` |
   | 期限切れ | 410 | `expired` |
   | 使用回数の上限に達した（4 で判定） | 410 | `exhausted` |
   | Access が未設定（閲覧者を同定できない） | 503 | `unavailable` |

2. 閲覧者を同定できなければ（未ログイン）、ログインの入口 `/_yoyou/login?next=/_yoyou/join/<token>` へ 302。
   上の「ログイン導線」を通ったあと、同じ参加の URL に戻ってくる。回数は使わない
3. 閲覧者が対象にすでにリンクのロール以上の招待を持っていれば（所有者、サイト単位の招待、パスのリンクなら
   そのパスに当たるパス単位の招待を含む）、回数を使わずに対象へ 302
4. 回数が残っていれば、**使用回数を進める・招待を加える・監査ログ（`site.inviteLink.join`）を書く**を 1 つの batch
   （トランザクション）で行い、対象へ 302。サイトのリンクはサイトのトップ、パスのリンクはそのパスへ送る。
   すでに viewer の招待を持つ人が editor のリンクを使うと editor に上がる（ロールを下げることはない）

- 回数・期限・失効・対象の有無は、回数を進める文の条件にも入れてある。同時に参加しても上限を超えず、
  読んでから書くまでの間に失効・期限切れ・対象の消失が起きれば書かずにその理由を返す
- **配信 Worker が D1 に書くのは招待リンクの参加とサイトログインの認可コード消費・セッション管理だけ**（通常の配信は読むだけ）
- 応答はすべて `Cache-Control: no-store` と `Referrer-Policy: no-referrer`（URL のトークンを Referer で外に出さない）
- **画面の遷移として開いたときだけ参加させる。** `Sec-Fetch-Mode` が `navigate` で `Sec-Fetch-Dest` が `document` でなければ
  403（ヘッダの無いブラウザ以外のクライアントは通す）。全サイトは同じ親ドメインの下（same-site）にあり、
  閲覧者の `__Host-` Cookie（SameSite=Lax）は別サイトの `<img>` や `fetch` にも付くので、別サイトのページが
  リンクを持っていても閲覧者を黙って参加させられないようにする。メールやチャットのリンクから開くのは遷移なので通る
- 同じ人の参加が同時に走っても（二重クリックなど）、回数は 1 回だけ使い、どちらの応答も対象へ送る
- 参加の書き込みは GET だけで行う。HEAD（リンクのプレビューなど）は 405 で何もしない。チャットのリンクの
  プレビューのように GET で開くクローラーは、ログインしていないのでログインの入口に送られるだけで回数を使わない
- 未ログインでログインの入口へ送るとき、戻り先の `next` にトークンを含む参加の URL が入る（Access のログイン画面の
  URL にも渡る）。リンクは期限と回数で絞って配る
- 招待された人が Access でログインできる必要がある。Access のポリシーをメールアドレスの列挙にしているなら、
  リンクを渡す相手のアドレスも足しておく（[SETUP.md](SETUP.md) の手順 3）
