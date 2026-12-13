# 管理 API

管理 API Worker（`workers/api`）のエンドポイント。サイトの作成・デプロイ・ロールバック、
公開範囲と招待、トークン、監査ログを扱う。サイト内から使うプラットフォーム API
（DB / File / AI / Warehouse / WebSocket / Identity）は [PLATFORM.md](PLATFORM.md) で扱う。
公開範囲と招待が配信でどう効くかは [DELIVERY.md](DELIVERY.md)。

## 認証

すべての `/v1/*`（管理セッションの交換 `POST /v1/session` を除く）は `Authorization: Bearer <token>` が必要
（Cookie は使わない。SPEC 3.6）。Bearer に使えるのは、管理者が発行する **API トークン**と、
Access のログインと引き換えに得る 15 分の**管理セッション**のトークン（下の「管理セッション」）の 2 種類で、
どちらも同じ表・同じ検証で扱う。
トークンは D1 の `tokens` 表に SHA-256 ハッシュで保存され、失効・期限切れは 401。
`last_used_at`（最終利用時刻）の更新は D1 への書き込みを減らすため、同じトークンで 60 秒に 1 回までにとどめる。

トークンは次の 2 つで権限を絞る。

- **namespaces**: 書けるサイト名のパターン。`*`（全部）、`blog`（完全一致）、`agent-*`（前方一致）、
  `@invited`（後述の招待経由の権限を有効にする予約語）
- **scopes**:
  - `deploy`: サイト作成・デプロイ・ロールバック・閲覧
  - `share`: 公開範囲・パス規則・招待の変更
  - `admin`: 全権（トークン管理・監査ログを含む）

namespaces に `@invited` を持ち、`ownerEmail` 宛てにそのサイトの editor 招待があるトークンは、
名前空間の外でもデプロイ・ロールバックできる（共有設定は変えられない）。
招待された友人に渡すトークンは `namespaces: ["@invited"]` で発行する。
`@invited` を持たないトークン（エージェント用など）は、持ち主のメールアドレスに
招待があっても名前空間の外には書けない。

`admin` は全権で、名前空間にかかわらずトークンの発行（`*` を含む）もできる。

## エンドポイント

| メソッド | パス | 権限 | 内容 |
| --- | --- | --- | --- |
| GET | `/v1/me` | 有効なトークン | トークン自身の情報 |
| GET | `/v1/sites` | deploy | 書けるサイトの一覧 |
| POST | `/v1/sites` | deploy ＋ 名前空間 | サイト作成 `{ name, visibility? }` |
| GET | `/v1/sites/:site` | deploy | サイト詳細（リビジョン・パス規則・招待）。招待は share 権限がなければ `null`。削除中なら `deletingAt` に時刻 |
| DELETE | `/v1/sites/:site` | admin | サイトの削除（下記）。消し終えたら 200、R2 に残りがあれば 202 |
| POST | `/v1/sites/:site/revisions` | deploy | デプロイ（下記） |
| POST | `/v1/sites/:site/rollback` | deploy | ポインタを戻す `{ revision? }` |
| PUT | `/v1/sites/:site/publication` | share ＋ 名前空間 | 公開期間を置換。日時は UTC の秒単位。例 `{"publishFrom":"2027-01-01T00:00:00Z","publishUntil":null}`。両キー必須、各 `null` は無制限。終了は開始より後。サイト一覧・詳細にも両項目を返す |
| PUT | `/v1/sites/:site/visibility` | share ＋ 名前空間 | `{ visibility }` |
| PUT | `/v1/sites/:site/path-rules` | share ＋ 名前空間 | `{ path, visibility }`（パス単位の上書き） |
| DELETE | `/v1/sites/:site/path-rules?path=/x/` | share ＋ 名前空間 | パス規則を外す |
| GET | `/v1/sites/:site/invitations` | share ＋ 名前空間 | 招待の一覧（サイト単位とパス単位。下記） |
| PUT | `/v1/sites/:site/invitations` | share ＋ 名前空間 | `{ email, role: viewer \| editor, path? }`（`path` でパス単位の招待） |
| DELETE | `/v1/sites/:site/invitations/:email?path=/x/` | share ＋ 名前空間 | 招待を外す（`path` を付けるとパス単位の招待） |
| POST | `/v1/sites/:site/invite-links` | share ＋ 名前空間 | 招待リンクの発行 `{ role, path?, expiresAt?, maxUses? }`（下記） |
| GET | `/v1/sites/:site/invite-links` | share ＋ 名前空間 | 招待リンクの一覧（トークンは返さない） |
| DELETE | `/v1/sites/:site/invite-links/:id` | share ＋ 名前空間 | 招待リンクの失効 |
| POST | `/v1/session` | Access の JWT（Bearer 不要） | 管理セッションの交換（下記） |
| DELETE | `/v1/session` | 管理セッションのトークン | 管理セッションの失効（ログアウト） |
| GET | `/v1/tokens?kind=` | admin | トークン一覧（ハッシュは返さない）。既定は API トークン、`kind=session` で管理セッション |
| POST | `/v1/tokens` | admin | 発行 `{ name, namespaces, scopes?, ownerEmail?, expiresAt? }`。平文はこの応答でだけ返る |
| DELETE | `/v1/tokens/:id` | admin | 失効 |
| GET | `/v1/audit?site=&limit=` | admin | 監査ログ（新しい順、既定 100・最大 500） |

`visibility` は `public` / `invited` / `private`。新規サイトの既定は `private`。
`GET /v1/me` の応答の `kind` は `api`（API トークン）か `session`（管理セッション）。

## 招待（サイト単位とパス単位）

招待はメールアドレス（小文字に正規化）に viewer / editor のロールを与える。

- **サイト単位の招待**（`path` なし）: サイトのすべてのパスに効く。editor は `@invited` のトークンで
  デプロイ・ロールバックもできる（上の「認証」）
- **パス単位の招待**（`path` あり）: パス規則（`PUT /v1/sites/:site/path-rules`）に紐づき、その規則が当たる
  ファイル（規則のパス自身とその配下。当たり方は [DELIVERY.md](DELIVERY.md) の「公開範囲の判定」）でだけ、
  サイト単位の招待と同じ viewer / editor として扱う
  - `path` は既存のパス規則の `path` と完全一致の文字列で指定する。規則が無ければ 404（先に規則を作る）
  - パス規則を外すと、そのパスの招待も一緒に消える
  - パス単位の editor はデプロイできない（デプロイはサイト全体を置き換えるため）。
    プラットフォーム API（DB など）の権限にも効かない（API はサイト単位。[PLATFORM.md](PLATFORM.md)）
- 配信での判定は、サイト単位の招待と、ファイルに当たるパス単位の招待（親のパスの規則のものを含む）のうち
  **強いロール**で行う。例: サイトを `private`、`/docs/` を `invited` にして `/docs/` に viewer で招待すれば、
  その人は `/docs/` 以下だけを見られる。`/docs/` に editor で招待した人は、その下に `/docs/secret/` の
  `private` の規則があっても見られる

`GET /v1/sites/:site/invitations` の応答（サイト単位が先、次にパス・メールアドレス順）:

```json
[
  {
    "email": "alice@example.com",
    "role": "editor",
    "path": null,
    "createdAt": "..."
  },
  {
    "email": "bob@example.com",
    "role": "viewer",
    "path": "/docs/",
    "createdAt": "..."
  }
]
```

`GET /v1/sites/:site` の `invitations` も同じ形（share 権限がなければ `null`）。
`PUT` の応答は `{ site, email, role, path }`（サイト単位なら `path: null`）。同じ宛先・同じパスへの `PUT` はロールを置き換える。

## 招待リンク

サイトまたはパス規則への招待を、推測できないトークンを含む URL で配る。受け取った人がブラウザで開いて
Access でログインすると、そのメールアドレスが対象の招待に自動で加わる（参加の流れは [DELIVERY.md](DELIVERY.md) の
「招待リンクの参加」）。

`POST /v1/sites/:site/invite-links` の本文:

| フィールド | 既定 | 内容 |
| --- | --- | --- |
| `role` | （必須） | `viewer` / `editor`。参加した人に与えるロール |
| `path` | なし（サイト単位） | パス規則の `path`（完全一致。無ければ 404）。指定するとパス単位の招待になる |
| `expiresAt` | 7 日後 | ISO 8601。過去・90 日より先は 400 |
| `maxUses` | `1` | 使える人数の上限（1〜1000） |

応答（201）:

```json
{
  "id": "lnk_0123456789abcdef",
  "site": "lunch",
  "path": "/docs/",
  "role": "viewer",
  "maxUses": 5,
  "useCount": 0,
  "expiresAt": "2026-11-22T00:00:00.000Z",
  "createdAt": "2026-11-15T00:00:00.000Z",
  "token": "<43 文字>",
  "url": "https://lunch.example.com/_yoyou/join/<token>"
}
```

- `token`（と、それを含む `url`）は**この応答でだけ返す**。D1 には SHA-256 のハッシュだけを置き、参加のときは
  ハッシュで照合する。トークンは 32 バイトの乱数（推測できない）
- `GET /v1/sites/:site/invite-links` は新しい順の配列で、各要素は `{ id, site, path, role, maxUses, useCount, expiresAt, createdAt, createdBy, createdByToken, revokedAt, status }`（トークンは返さない。`createdBy` は発行したトークンの
  `ownerEmail`、`createdByToken` はそのトークン（か管理セッション）の ID）。`status` は次のどれか（上から順に判定する）:

  | `status` | 意味 |
  | --- | --- |
  | `revoked` | 失効させた |
  | `target-gone` | 対象が消えた（サイトを削除中・削除した、パス規則を外した・外して作り直した） |
  | `expired` | 期限を過ぎた |
  | `exhausted` | `maxUses` 人が参加した |
  | `active` | 使える |

- 発行は、確かめた対象（同じ代のサイトとパス規則）がまだあるときだけ行う。確かめてから書くまでの間に
  パス規則が外された・サイトの削除が始まったなら 409（使えないリンクを返さない）
- `DELETE /v1/sites/:site/invite-links/:id` で失効させる（すでに失効していても 200。無い ID は 404、
  サイトが削除中なら 409）。share 権限のあるトークンなら、発行した本人でなくても失効させられる。
  失効させても、そのリンクで参加した人の招待は残る（外すなら招待を外す）
- 対象の消失は、発行したときのサイトの代（`sites.created_at`）とパス規則の作成時刻で見分ける。
  サイトを消して同じ名前で作り直しても、前のサイトのリンクは使えず、一覧にも出ない
- editor のリンクは、参加した人に（サイト単位なら）デプロイの権限まで与えうる。`maxUses` と期限を絞って配る

## 管理セッション

管理 Web UI のように、API トークンを持たないブラウザから管理 API を使うための入口
（管理 Web UI からの呼び出し方は下の「管理 Web UI からの呼び出し」）。
管理用の Access アプリ（[SETUP.md](SETUP.md) の手順 3）を通ったリクエストに Access が付ける
`Cf-Access-Jwt-Assertion` ヘッダの JWT を検証し、15 分の Bearer トークンを返す。

```bash
curl -X POST -H "Cf-Access-Jwt-Assertion: $JWT" https://api.example.com/v1/session
```

```json
{
  "id": "ses_0123456789abcdef",
  "token": "yoyou_...",
  "email": "you@example.com",
  "admin": true,
  "scopes": ["admin"],
  "namespaces": ["*"],
  "expiresAt": "2026-11-15T00:15:00.000Z"
}
```

- JWT は署名・発行者（`https://<ACCESS_TEAM_DOMAIN>`）・AUD（`ADMIN_ACCESS_AUD`）・期限を確かめる。
  ヘッダだけを見て Cookie は見ない（別サイトから押し込める Cookie で交換させない）。無い・通らなければ 401
- `ADMIN_ACCESS_AUD` が空なら 503（管理セッションを使わない構成。CLI と API トークンには影響しない）。
  サイトのホストで閲覧者を同定する `ACCESS_AUD` と同じ AUD を含んでいても 503（サイトのホストで受け取った JWT で
  交換させない。`npm run configure` も設定エラーにする）
- **権限はメールアドレスで決める。** `ADMIN_EMAILS`（カンマ区切り、大文字小文字は区別しない）に入っていれば
  admin（名前空間 `*`）。それ以外の人は `deploy` ＋ `@invited`（editor として招待されたサイトだけを扱える。
  招待した友人に渡す API トークンと同じ）
- 管理者でない人のセッションでも、editor として招待されたサイトにはデプロイできる。editor の招待リンクで
  参加した人も、管理用の Access アプリのポリシーを通れば同じ。管理用のポリシーには管理に使う人だけを入れる
- 寿命は 15 分。JWT の期限のほうが先ならそこまで。admin のセッションは `POST /v1/tokens` で期限の無い
  API トークンも発行できる（監査ログの `token.issue` の `token_id` が `ses_…` になる）。切れたら同じように交換し直す。
  発行したときの権限のまま切れるまで使えるので、`ADMIN_EMAILS` から外した人のセッションも最大 15 分は残る
  （すぐ止めるなら `DELETE /v1/tokens/:id` で失効させる）
- 得たトークンは既存の `/v1/*` に `Authorization: Bearer` で使う（API トークンと同じ扱い）。
  `DELETE /v1/session` で自分のセッションを失効させる（API トークンで呼ぶと 400）
- 監査ログ: 交換は `session.issue`（`token_id` がセッションの `ses_…`、`actor_email` がメールアドレス、
  `detail` に `admin` と `expiresAt`）、失効は `session.revoke`。セッションで行った変更は、どの操作も
  `token_id` が `ses_…` で残るので、`session.issue` と突き合わせれば誰の操作か分かる
- Access の JWT は Access が自分の `CF_Authorization` Cookie から作る。全サイトが同じ親ドメインの下にあるので、
  別サイトがその Cookie を押し込めば、交換の身元が押し込んだ側になりうる（[DELIVERY.md](DELIVERY.md) の
  「ログイン CSRF と `__Host-` Cookie」と同じ性質）。応答の `email` を画面に出して、誰としてログインしているかを見せる
- セッションの行は D1 の `tokens` に `kind = 'session'` で置く。`GET /v1/tokens` は既定で出さず、
  `?kind=session` で見られる。別オリジンのブラウザ要求（`Origin` 不一致・`Sec-Fetch-Site` が `same-origin` 以外）は 403、
  交換回数はメールアドレス（60 秒 10 回）と接続元 IP（60 秒 30 回）で制限（429）する。
  同一メールの有効セッションは最大 10 件（超過時は古い方から失効）、期限切れ行とセッション監査ログ
  （`session.issue` / `session.revoke`、最大 30 日・5,000 件）は交換時に上限内へ片付ける

## 管理 Web UI からの呼び出し（CORS を付けない）

管理 Web UI（`apps/admin`、`https://admin.<BASE_DOMAIN>/`）は、管理 API を**同じオリジンの `/api/*` から**呼ぶ。
管理 Web UI の Worker（`yoyou-admin`）が `/api/v1/*` を受け、サービスバインディング（`API` → `yoyou-api`）で
API Worker の `/v1/*` に渡す。ブラウザから見れば同一オリジンなので、**API Worker には CORS を付けない**
（`api.<BASE_DOMAIN>` は今までどおり、ブラウザの別オリジンからは読めない）。

```text
ブラウザ ── admin.example.com ──（Access がホスト全体を守り、Cf-Access-Jwt-Assertion を付ける）
             ├─ /               静的アセット（SPA）
             └─ /api/v1/*       yoyou-admin ──（サービスバインディング）──► yoyou-api の /v1/*
```

- **交換。** ページを開くと `POST /api/v1/session` を呼ぶ。Access が管理画面のホストへのリクエストに付けた JWT を、
  中継がこの経路にだけ渡し、API Worker が `ADMIN_ACCESS_AUD` で検証する（管理画面のホストを `ADMIN_ACCESS_AUD` の
  Access アプリに入れておく。[SETUP.md](SETUP.md) の手順 3）。得たトークンはメモリにだけ置き、以後の `/api/v1/*` に
  `Authorization: Bearer` で付ける。期限の 1 分前を過ぎたら次の呼び出しの前に交換し直し、401 なら 1 度だけ交換し直して呼び直す
- **別オリジンを弾く。** 中継は `Origin` が自分のオリジンと違う、または `Sec-Fetch-Site` が `same-origin` でない呼び出しを
  403 にする。Access の Cookie はホストに付くので、弾かないと別のサイト（同じ親ドメインのサイトを含む）のページが
  `POST /api/v1/session` を撃てる（応答は読めなくても、セッションの行と監査ログが増える）
- **渡すもの。** パスは `/api/v1/*` だけ（プラットフォーム API には届かない）。ヘッダは `Accept`・`Authorization`・
  `Content-Type` と、交換のときの `Cf-Access-Jwt-Assertion` だけ。Cookie は渡さず、応答の `Set-Cookie` は落とし、
  `Cache-Control: no-store` を付ける
- **Access のログインが切れたら**、Access は `/api/*` をログイン画面へリダイレクトする。管理画面はリダイレクトを追わずに
  （`redirect: "manual"`）知らせ、読み込み直すと Access のログインに進む

**CORS にしなかった理由。** `api.<BASE_DOMAIN>` に管理画面のオリジンだけの CORS を付ける案もあるが、
交換の `POST /v1/session` は Access の Cookie で認証するので、別オリジンからは資格情報付きの fetch になる。
そのためには Access のアプリ側にも CORS の設定（プリフライトを Access に通させる・許可するオリジンを合わせる）が要り、
API Worker と Access の 2 か所で同じオリジンの許可を持ち続けることになる。同一オリジンの中継なら、
CORS・プリフライト・資格情報付きの fetch のどれも要らず、API Worker の表面も変わらない（サービスバインディングは
同じアカウントの内側を通り、公開のインターネットを経ない）。

## デプロイ

`POST /v1/sites/:site/revisions` に `multipart/form-data` でファイルを送る。
**フィールド名がサイト内の相対パス**になる（例: `index.html`、`assets/app.js`）。

```bash
curl -H "Authorization: Bearer $YOYOU_TOKEN" \
  -F "index.html=@site/index.html" \
  -F "assets/app.js=@site/assets/app.js" \
  https://api.example.com/v1/sites/lunch/revisions
```

- サイトが無ければ名前空間の範囲で自動作成する（フォルダを投げるだけで公開まで進む）
- 予約名（`admin` / `api` / `www`）のサイトは作れず、デプロイもできない（400）。予約名を足す前からあるサイトも、
  閲覧・削除はできるがデプロイはできない
- 新しいリビジョン番号を採番し、R2 の `sites/<site>/<incarnation>/revisions/<n>/` に不変で保存する（`incarnation` はサイトの代 `sites.created_at` を URL エンコードした値）
- 既定で現行ポインタ（D1 の `sites.current_revision` と R2 の `sites/<site>/current.json`）を切り替える。
  `?activate=false` ならアップロードだけ行い、`/rev/<n>/` でプレビューできる
- 保持数（`REVISION_RETENTION`）を設定していれば、そのあとで古いリビジョンを片付ける（下の「リビジョンの保持」）。
  片付けたリビジョンの番号を `prunedRevisions` で返す（片付けなければ `[]`）
- Content-Type は拡張子から決める。`..`・空セグメント・制御文字を含むパスは 400
- サイト直下の `rev/`（プレビュー）と `_yoyou/`（ログイン導線）以下は配信 Worker が使うため置けない（400）
- 上限: 1 回 900 ファイル、1 ファイル 25MiB。本文全体は Workers のリクエスト本体の上限（100MB）に収める（CLI は合計 95MB で断る）

応答例:

```json
{
  "site": "lunch",
  "revision": 3,
  "active": true,
  "url": "https://lunch.example.com/",
  "previewUrl": "https://lunch.example.com/rev/3/",
  "fileCount": 2,
  "totalBytes": 1234,
  "prunedRevisions": []
}
```

## リビジョンの保持

API Worker の vars の `REVISION_RETENTION`（0 以上の整数。`.env` に書いて `npm run configure`）で、
デプロイのたびに残すリビジョンの数を決める。既定は `30`。`0` で無制限（何も消さない）。

- 新しい `ready` のリビジョンを N 件と、現行ポインタのリビジョンを残す。それより古い `ready` / `failed` の
  スナップショットを R2 から消し、リビジョンの行も消す（監査ログに `revision.prune`）
- **ロールバックとプレビューができるのは残したリビジョンだけ。** 消したリビジョンへのロールバックは 404
- 現行ポインタのリビジョンは古くても消さない（ロールバックしたまま新しいリビジョンを `?activate=false` で重ねても、
  表示中のサイトは壊れない）
- 消すときは、まず `failed` にして配信とロールバックの対象から外し、R2 から消してから行を消す。R2 で失敗したものは
  `failed` のまま残り、次のデプロイでやり直す。片付けに失敗してもデプロイは成功のまま
- 費用の見積もりは [COST.md](COST.md)

## ロールバック

`POST /v1/sites/:site/rollback` はポインタを既存の `ready` リビジョンへ付け替えるだけで、
ファイルは動かさない。`revision` を省略すると現行の 1 つ前。指定すれば前進にも使える。
本文は空か JSON（壊れた JSON は 400）。
応答は `{ site, revision, previous, url }`（`previous` は切り替える前の現行リビジョン、無ければ `null`）。
付け替え先が `ready` でなければ（保持数を超えて片付けられた・片付けている最中を含む）404 で、ポインタは動かさない
（確かめる文と付け替える文を 1 つにしてあるので、片付けと同時に走っても食い違わない）。

現行ポインタは D1 が正で、配信 Worker も D1 を読む（公開範囲の判定で D1 を引くため）。
R2 の `current.json` は D1 を読み直して書き出す控え。
R2 への書き出しに失敗した（500 が返った）ときは、現行と同じリビジョンを指定して
ロールバックすれば揃え直せる。

## サイトの削除

`DELETE /v1/sites/:site`（admin のみ）は、サイトのデータをすべて消して名前を空ける。

| 置き場 | 消すもの |
| --- | --- |
| D1 | サイト・リビジョン・パス規則・招待（サイト単位・パス単位）・Database の文書・ファイルのメタデータ・表示名（監査ログと招待リンクの行は残す。リンクは対象の消失として使えなくなる） |
| R2 | `sites/<site>/`（全リビジョンと現行ポインタ）と `uploads/<site>/`（File uploads の本体） |
| Durable Object | Data warehouse の中身（Durable Object に用意した内部の `clear` をバインディング経由で呼ぶ） |

D1・R2・Durable Object は 1 つのトランザクションでは消せないので、次の順に進める。

1. D1 の `sites.deleting_at` を立てる（監査ログ `site.delete.start`）。以後このサイトは削除中で、
   配信とプラットフォーム API は 404、デプロイ・ロールバック・共有設定の変更・同じ名前での作成は 409
2. 進行中のデプロイ（15 分以内に確保された `uploading` のリビジョン）があれば 409 で止める
3. Data warehouse の中身を消す
4. R2 を消す。1 回の呼び出しで消すのは接頭辞ごとに 20,000 件（一覧 20 ページ）まで。残れば 202。
   アップロード中だったデプロイは仕上げの段階で削除中に気づき、書いたファイルを消して 409 を返す
   （リビジョンは failed になる）。現行ポインタを書いている間に削除が始まったときも、書いたポインタを消す
5. D1 の行をすべて消す（監査ログ `site.delete`）。ここで名前が空く

応答:

```json
{
  "site": "lunch",
  "deleted": true,
  "removedObjects": 42,
  "warehouseCleared": true
}
```

- `deleted: false`（202）なら R2 に残りがある。同じ DELETE をもう一度呼ぶと続きを消す
- `removedObjects` はその呼び出しで R2 から消した数。`warehouseCleared` は Warehouse のバインディングが無ければ `false`

**失敗したとき。** 2〜5 のどこかで失敗したら、サイトは削除中のまま残り（名前は塞がったまま）、
監査ログに `site.delete.failed`（`detail` に失敗した段階 `step`: `begin` / `deploys` / `warehouse` / `objects` / `records`
とエラーの種類 `error`）を書いて、そのエラー（進行中のデプロイなら 409、D1 / R2 / Durable Object の失敗なら 500）を返す。
どの段階も何度やっても同じ結果になるので、**同じ DELETE をやり直せば続きから進む**。
名前が空くのは最後の段階のあとだけなので、同じ名前で作り直したサイトに前の Warehouse の中身やファイルが残ることはない
（Warehouse はさらにサイトの代を覚えていて、作り直したサイトが前の中身を見ない。[PLATFORM.md](PLATFORM.md)）。

## エラー

`{ "error": "<Tag>", "message": "..." }` の形で返す。

| ステータス | error |
| --- | --- |
| 400 | `BadRequest`（入力の検証エラー） |
| 401 | `Unauthorized` |
| 403 | `Forbidden`（スコープ・名前空間の不足） |
| 404 | `NotFound` |
| 409 | `Conflict`（重複・削除中のサイトへの変更・進行中のデプロイがあるときの削除） |
| 413 | `PayloadTooLarge` |
| 500 | `StorageError`（D1 / R2 / Durable Object の失敗。詳細はログのみ） |
| 503 | `NotConfigured`（管理セッションが未設定） |

## 監査ログの action

`site.create` / `revision.deploy` / `revision.rollback` / `revision.prune` / `site.visibility` / `site.pathRule.put` / `site.pathRule.delete` / `site.invitation.put` / `site.invitation.delete` / `site.inviteLink.create` / `site.inviteLink.join` / `site.inviteLink.revoke` / `site.delete.start` / `site.delete.failed` / `site.delete` / `token.issue` / `token.revoke` / `session.issue` / `session.revoke`

- `site.invitation.put` / `site.invitation.delete` の `detail` に `path`（サイト単位なら `null`）
- `site.inviteLink.join` は配信 Worker が書く。`token_id` は無く、`actor_email` が参加した人、`detail` に
  リンクの `id`・`path`・`role`
