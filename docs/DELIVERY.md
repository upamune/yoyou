# 配信と公開範囲

配信 Worker（`workers/delivery`）は `https://<site>.<BASE_DOMAIN>/<path>` を受け、
D1 の公開範囲と招待で閲覧を判定してから R2 のファイルを返す（SPEC 3.1 / 3.4 / 3.6）。

## 経路

| パス | 内容 |
| --- | --- |
| `/<path>` | 現行リビジョン（D1 の `sites.current_revision`）のファイル。末尾 `/` は `index.html` |
| `/rev/<n>/<path>` | リビジョン `n` のプレビュー。`ready` のリビジョンだけ（`uploading` / `failed` は 404） |
| `/rev/<n>` | `/rev/<n>/` へ 301（クエリは保つ） |
| `/_yoyou/login?next=<path>` | ログインの入口（後述。Access は掛けない） |
| `/_yoyou/auth?next=<path>&state=<state>` | Access を掛けるパス。入口から送られてくる（後述） |
| `/_yoyou/logout` | ログアウト（後述） |
| `/_yoyou/client.js` | 同梱クライアント（[PLATFORM.md](PLATFORM.md) の「同梱クライアント」）。どのサイトでも同じ中身で、D1 を引かずに返す（`ETag` / `Cache-Control: public, max-age=300`、`If-None-Match` が一致すれば 304） |

`rev/` と `_yoyou/` はサイト直下で予約していて、管理 API はその下にファイルを置かせない。

パスはセグメントごとに percent-decode してから R2 のキーと公開範囲の規則に突き合わせる
（`/%64rafts/` は `/drafts/` の規則で判定される）。デコード後に `/`・`.`・`..`・制御文字（NUL を含む）が
現れるもの、途中の空セグメント（`//`）、壊れたエンコードは 404。

## 公開範囲の判定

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
3. 公開範囲ごとの閲覧可否:

| 公開範囲 | 見られる人 |
| --- | --- |
| `public` | 誰でも（閲覧者を調べない） |
| `invited` | 所有者（`sites.owner_email`）、viewer / editor として招待されたメールアドレス |
| `private` | 所有者と editor |

メールアドレスは大文字小文字を区別しない。

サイトが無い・削除中（管理 API の `DELETE /v1/sites/:site` が掃除している最中）・現行リビジョンが無い・
ファイルが無い・閲覧者を同定できない・権限が無い、は
すべて同じ 404 を返し、サイトやページの存在を漏らさない。public 以外の応答には
`Cache-Control: private, no-store` を付け、すべての応答に `X-Robots-Tag: noindex` を付ける。
public の中身には `Cache-Control: no-cache` と `ETag` を付ける（ブラウザは保存してよいが、使う前に毎回確かめる。
`If-None-Match` が当たれば本文なしの 304）。`max-age` を付けないのは、デプロイ・ロールバック・公開範囲の変更を
次の表示からすぐ反映させるため。

### 1 リクエストあたりの読み取り

サイト・パス規則と、必要なら（プレビューの）リビジョンの状態・閲覧者の招待を、D1 の 1 往復（1 つの batch）で読む。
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

閲覧者は Cloudflare Access の JWT で同定する。実装は配信 Worker と API Worker で共有する `packages/access`。

- **`Cf-Access-Jwt-Assertion` ヘッダを優先する。** Access のアプリを通ったリクエストに Access が付けるもので、
  あれば先に検証し、通ればその身元を使う
- ヘッダが無い（空も含む）・検証に通らないなら、ログイン導線で配信 Worker が発行した
  **`__Host-yoyou-access` Cookie** を同じ検証にかける
- ヘッダと Cookie がどちらも通って**別人を指すときは同定しない**（未ログイン扱い。理由は下記「ヘッダの経路と Cookie の経路」）
- Access 自身の `CF_Authorization` Cookie は**使わない**（下記「ログイン CSRF」）
- 同名の Cookie が複数あればすべて（4 つまで。超えたら 1 つも使わない）検証し、通ったものが
  1 人に定まるときだけ同定する（別人の JWT が混ざっていたら、ヘッダがあっても未ログイン扱い）
- 署名（RS256。公開鍵はチームの `/cdn-cgi/access/certs` から取り、10 分キャッシュ）、
  発行者（`https://<チームドメイン>`）、AUD、有効期限（60 秒のずれまで許容）を確かめる
- 未知の kid（鍵のローテーション直後）なら公開鍵を取り直す（30 秒に 1 回まで）。取得に失敗したら
  5 秒空けて再試行し、その間は手持ちの鍵で検証を続ける
- メールアドレスを持たない JWT（サービストークン）は閲覧者として扱わない
- 検証に失敗したら未ログインと同じ扱い（public 以外は 404）

### ログイン CSRF と `__Host-` Cookie

全サイトが同じ親ドメインの下にあるため、あるサイトの JS は `Domain=<BASE_DOMAIN>` を付けて
別のサイトにも届く Cookie を置ける（cookie tossing）。Access の `CF_Authorization` を信じると、
悪意のあるサイトが自分の（正規に発行された）JWT を押し込むだけで、閲覧者を押し込んだ側の身元で
ログインさせられる。閲覧者は自分のつもりで DB やファイルに書き込み、それが相手の名前で残る（ログイン CSRF）。
Access のアプリは全サイトで 1 つ（AUD も 1 つ）なので、どのサイトで得た JWT も全サイトで通る。

そこで次のようにする。

- **閲覧者の Cookie は `__Host-yoyou-access`。** ログインの最後に、Access が付けたヘッダの JWT を
  この Cookie に載せ替え、以後はこの Cookie だけを見る。`__Host-` で始まる Cookie は Secure・`Path=/`・
  Domain 属性なしのときしかブラウザが受け付けないので、別のホストからは置けない。属性は
  `Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=<JWT の残り秒数>`
- **Cookie の名前は厳密に比べる。** 区切りの空白は ASCII の SP / HTAB だけを落とす。`\u2000__Host-…` のように
  Unicode の空白を前に付けた名前（ブラウザの `__Host-` の検査をすり抜ける）を `__Host-…` と読まない
- **ログインは state で入口と結び付ける。** 入口 `/_yoyou/login`（Access は掛けない）が使い捨ての state を
  `__Host-yoyou-login` Cookie（10 分）に置き、Access を掛けた `/_yoyou/auth?state=…` へ送る。
  `/_yoyou/auth` は state が Cookie と一致するときだけ閲覧者の Cookie を発行する。別サイトが閲覧者を
  `/_yoyou/auth` へ直接送り込んでも（Access が押し込まれた `CF_Authorization` を受け付けたとしても）通らない
- **入口で押し込まれた `CF_Authorization` を消す。** `/_yoyou/auth` に届くもの（`Domain=<BASE_DOMAIN>` で
  `Path` が `/`・`/_yoyou`・`/_yoyou/`・`/_yoyou/auth`。それぞれ Partitioned の有無の 2 通り）を、
  Access に届く前に入口の応答で消す。Access 自身の Cookie はホスト限定なので消えない
- **`/_yoyou/auth` は Cookie を見ない。** Access が付けたヘッダだけで判定する（押し込まれた Cookie を
  このホストの Cookie に昇格させない）。時計のずれの許容内で期限を過ぎた JWT は Cookie にせず、やり直させる

### ヘッダの経路と Cookie の経路

**ヘッダは別サイトから押し込めない。** ブラウザで動く別オリジンのページが `Cf-Access-Jwt-Assertion` のような
独自のヘッダを付けて送るには CORS のプリフライトが要り、配信 Worker（`OPTIONS` は 405）もプラットフォーム API も
許可を返さない。`<img>`・フォーム・ページの遷移ではヘッダを付けられない。Cookie の押し込み（cookie tossing）の
ように「別サイトから、閲覧者のリクエストに他人の身元を載せる」手口は、ヘッダそのものには効かない
（ヘッダを自分で付けられるブラウザ以外のクライアントは、その人自身の JWT を送るだけ）。

**ただし、ヘッダは Access が自分の `CF_Authorization` Cookie から作る。** Access を掛けたパスでは、別サイトから
`Domain=<BASE_DOMAIN>` の `CF_Authorization` が押し込まれ、Access がそれを受け付ければ、Access が付けるヘッダも
押し込まれた身元になる。下の「残る弱点」の窓はまさにこの経路（`/_yoyou/auth` で Access が押し込まれた
Cookie からヘッダを作る）で、ヘッダを優先しても閉じない。ヘッダを優先したうえで `__Host-` Cookie と
食い違えば同定しないのは、Access をホスト全体に掛けた構成（下記）で、押し込みでヘッダの身元が変わっても、
押し込めない `__Host-` Cookie をすでに持つ閲覧者を押し込んだ側の身元にしないため。

**Cookie の経路が要る理由。** public のページは誰でも見られる必要があるので、Access のアプリは
ログイン導線の `/_yoyou/auth` だけに掛ける。ふつうのページ（`/<path>`）とプラットフォーム API
（`/_yoyou/api/*`）のリクエストは Access を通らずヘッダが無いので、ログインの結果をこのホストに持ち越す
`__Host-yoyou-access` Cookie が無いと閲覧者を同定できない。Cookie の経路は全廃しない。

- 全サイトを private で使うなどで、サイトのホスト全体を Access の後ろに置く構成もとれる。そのときは
  すべてのリクエストにヘッダが付き、ヘッダが優先される。`__Host-` Cookie を持たない閲覧者の身元は
  Access が受け付けた `CF_Authorization` のとおりになり、押し込まれた Cookie の扱いは Access 次第になる

残る弱点:

- 入口の応答で消してから Access に届くまでの間に、別のタブで動く悪意のあるページが `CF_Authorization` を
  押し込み直せば、`/_yoyou/auth` で Access がそれを受け付け、押し込まれた身元のヘッダを付けうる。
  `/_yoyou/auth` はヘッダだけで判定するので、その 1 回は押し込まれた身元の `__Host-` Cookie が発行される
  （タイミングを合わせる必要がある）。`/_yoyou/auth` では手持ちの `__Host-` Cookie との照合はしない
  （別のアカウントでログインし直す正当な操作と区別できないため）
- Access が Cookie の名前をどう解釈するか（Unicode の空白を落とすかなど）は yoyou からは制御できず、
  消しきれない名前の変種を Access が受け付ければ、同じく押し込まれた身元で通りうる
- どちらも、押し込む側が Access のポリシーで許可された人（招待した人）であることが前提になる。
  ページは Identity API（[PLATFORM.md](PLATFORM.md)）の `email` を表示して、誰としてログインしているかを見せるとよい

`__Host-` の Cookie はホストごとなので、サイトごとに 1 回ログインの入口を通る
（Access のセッションが残っていればメール認証はやり直さず、すぐ戻ってくる）。

### Access の設定とログイン導線

public のページは誰でも見られる必要があるので、サイトのホスト全体を Access の後ろには置かない。
代わりに Access のアプリケーション（self-hosted）を **`*.<BASE_DOMAIN>/_yoyou/auth` のパスだけ**に掛け、
許可ポリシーに閲覧を許す人（自分と招待する友人のメールアドレス）を入れる。手順は [SETUP.md](SETUP.md)。
入口の `/_yoyou/login` には掛けない（掛けると、押し込まれた Cookie を消す前に Access が受け付けてしまう）。

1. 閲覧者が招待されたページを開く → 未ログインなので 404。本文に「ログインして開く」リンクがある
   （リンクはサイトの有無や閲覧者にかかわらず常に付くので、存在は漏れない）
2. リンク先の `/_yoyou/login?next=<元のパス>` が state の Cookie を置き、押し込まれた Cookie を消して
   `/_yoyou/auth?next=<元のパス>&state=<state>` へ 302
3. `/_yoyou/auth` で Access がログインさせる（Access のセッションがあればすぐ通る）
4. 通過したリクエストを配信 Worker が受け、state を照合し、Access が付けたヘッダの JWT を検証して
   `__Host-yoyou-access` Cookie を発行し（state の Cookie は消す）、`next` へ 302。`Location` は同じオリジンの
   絶対 URL にし、外部や別ホストに解釈されうるもの（`//evil.example`、正規化で `//` 始まりになるパスなど）は
   サイトのトップに倒す。state が合わない・JWT が無いなどは、やり直しのリンクを付けた 404
5. 以後はブラウザがその Cookie を送るので、他のパスでも、同じホストのプラットフォーム API でも閲覧者を同定できる

`/_yoyou/logout` は `__Host-yoyou-access` を消し、Access のログアウト（`/cdn-cgi/access/logout`。
Access のセッションとそのホストの `CF_Authorization` を消す）へ 302 する。Access が未設定ならサイトのトップへ。
別サイトの `<img>` などから閲覧者をログアウトさせられないよう、`Sec-Fetch-Site` が `same-origin` / `none`
（直接開いた）以外なら 403 にする（ヘッダの無いブラウザ以外のクライアントは通す）。

Access のアプリケーション設定では Cookie の HttpOnly を有効のままにする。
