/**
 * 環境変数（リポジトリ直下の .env。npm run configure が node の --env-file-if-exists で読む）から、
 * 各 Worker のデプロイ用設定 workers/api/wrangler.local.jsonc・workers/delivery/wrangler.local.jsonc・
 * apps/admin/wrangler.local.jsonc（管理 Web UI）を作る。
 *
 *   npm run configure
 *
 * 以後のデプロイ・マイグレーションは `--config wrangler.local.jsonc` を付けて実行する（docs/SETUP.md）。
 */
import { readFile, writeFile } from "node:fs/promises";

import { Effect, Schema } from "effect";

import {
  AdminWranglerConfigSchema,
  buildAdminConfig,
  buildLocalConfigs,
  parseJsonc,
  parseSetupEnv,
  renderLocalConfig,
  SetupError,
  WranglerConfigSchema,
} from "./local-config.ts";
import type { AdminWranglerConfig, WranglerConfig } from "./local-config.ts";

/** リポジトリ直下からのディレクトリ。 */
type Worker = "workers/api" | "workers/delivery" | "apps/admin";

const workerFile = (worker: Worker, name: string): URL =>
  new URL(`../../../${worker}/${name}`, import.meta.url);

/** リポジトリの wrangler.jsonc（JSONC）を読み、触るところの形を検証する。 */
const readConfig = <A>(worker: Worker, schema: Schema.Decoder<A>) =>
  Effect.tryPromise({
    catch: (cause) =>
      new SetupError({
        message: `${worker}/wrangler.jsonc を読めない: ${String(cause)}`,
      }),
    try: async () =>
      await readFile(workerFile(worker, "wrangler.jsonc"), "utf-8"),
  }).pipe(
    Effect.flatMap((text) => parseJsonc(text, `${worker}/wrangler.jsonc`)),
    Effect.flatMap((value) =>
      Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(
          (issue) =>
            new SetupError({
              message: `${worker}/wrangler.jsonc の形が想定と違う: ${issue.message}`,
            })
        )
      )
    )
  );

const writeConfig = (
  worker: Worker,
  config: WranglerConfig | AdminWranglerConfig
) =>
  Effect.tryPromise({
    catch: (cause) =>
      new SetupError({
        message: `${worker}/wrangler.local.jsonc を書けない: ${String(cause)}`,
      }),
    try: async () => {
      await writeFile(
        workerFile(worker, "wrangler.local.jsonc"),
        renderLocalConfig(config)
      );
      process.stdout.write(`書き出した: ${worker}/wrangler.local.jsonc\n`);
    },
  });

const program = Effect.gen(function* configure() {
  const settings = yield* parseSetupEnv(process.env);

  const base = yield* Effect.all({
    admin: readConfig("apps/admin", AdminWranglerConfigSchema),
    api: readConfig("workers/api", WranglerConfigSchema),
    delivery: readConfig("workers/delivery", WranglerConfigSchema),
  });

  const configs = yield* buildLocalConfigs(base, settings);

  yield* writeConfig("workers/api", configs.api);
  yield* writeConfig("workers/delivery", configs.delivery);
  yield* writeConfig("apps/admin", buildAdminConfig(base.admin, settings));

  for (const warning of settings.warnings) {
    process.stderr.write(`注意: ${warning}\n`);
  }
});

await Effect.runPromise(
  program.pipe(
    Effect.catchTag("SetupError", (failure) =>
      Effect.sync(() => {
        process.stderr.write(
          `設定を作れませんでした（.env.example と docs/SETUP.md を参照）:\n  ${failure.message}\n`
        );
        process.exitCode = 1;
      })
    )
  )
);
