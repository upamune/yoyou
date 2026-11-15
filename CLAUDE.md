# yoyou

Shopify Quick の体験を Cloudflare（Workers / R2 / D1 / Access）に再構成する OSS。
仕様の正は `docs/SPEC.md`。実装前に該当節を読むこと。

## コマンド

- `mise run ci`: format / lint / typecheck / test / build の一式
- `mise run dev`: API Worker の dev サーバ（`mise run dev:admin` で管理 Web UI の dev サーバ）
- タスク管理は backlog（`backlog task list` / `backlog task add`）
- 管理 Web UI（`apps/admin`）の実装とレビューでは `.claude/skills/` の UI スキル（`emil-design-eng`・`review-animations`・
  `web-design-guidelines` など。`skills-lock.json` で固定）を参照する。動きはデザイントークン（`src/styles.css`）だけで付け、
  アニメーションのライブラリは入れない

## 制約

- ツール管理は mise、Actions の `uses:` は完全なタグ＋ `.github/workflows/actions.lock` で固定
- 個人値（ドメイン、アカウント ID、トークン、メールアドレス）をコードや設定にハードコードしない。
  設定は環境変数と wrangler の vars / secrets で与える。シークレットは絶対にコミットしない
- 能力セットは固定の 6 点（DB / File / AI / Warehouse / WebSocket / Identity）から増やさない。
  カスタムバックエンド・cron は提供しない
- デプロイは「フォルダを投げる」体験を崩さない（ビルド・設定ファイルをサイト側に要求しない）
- 業務処理と副作用は Effect を返す。`Effect.runPromise` は handler などの境界に置く。
  外部入力は Effect Schema で検証する。例外はサイトに配る `packages/client`
  （依存なしのブラウザ向けライブラリなので Promise で書く）
- 生成ファイル（`dist/`、`.wrangler/`）はコミットしない。例外は配信 Worker に束ねる
  `workers/delivery/src/client-script.generated.ts`（鮮度はテストで守る）
