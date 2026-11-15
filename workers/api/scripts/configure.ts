/**
 * 環境変数（リポジトリ直下の .env。npm run configure が node の --env-file-if-exists で読む）から、
 * 両 Worker のデプロイ用設定 workers/api/wrangler.local.jsonc と workers/delivery/wrangler.local.jsonc を作る。
 *
 *   npm run configure
 *
 * 以後のデプロイ・マイグレーションは `--config wrangler.local.jsonc` を付けて実行する（docs/SETUP.md）。
 */
import { readFile, writeFile } from "node:fs/promises";

import { Effect, Schema } from "effect";

import {
  buildLocalConfigs,
  parseJsonc,
  parseSetupEnv,
  renderLocalConfig,
  SetupError,
  WranglerConfigSchema,
} from "./local-config.ts";
import type { WranglerConfig } from "./local-config.ts";

type Worker = "api" | "delivery";

const workerFile = (worker: Worker, name: string): URL =>
  new URL(`../../${worker}/${name}`, import.meta.url);

const decodeConfig = Schema.decodeUnknownEffect(WranglerConfigSchema);

/** リポジトリの wrangler.jsonc（JSONC）を読み、触るところの形を検証する。 */
const readConfig = (worker: Worker) =>
  Effect.tryPromise({
    catch: (cause) =>
      new SetupError({
        message: `workers/${worker}/wrangler.jsonc を読めない: ${String(cause)}`,
      }),
    try: async () =>
      await readFile(workerFile(worker, "wrangler.jsonc"), "utf-8"),
  }).pipe(
    Effect.flatMap((text) =>
      parseJsonc(text, `workers/${worker}/wrangler.jsonc`)
    ),
    Effect.flatMap((value) =>
      decodeConfig(value).pipe(
        Effect.mapError(
          (issue) =>
            new SetupError({
              message: `workers/${worker}/wrangler.jsonc の形が想定と違う: ${issue.message}`,
            })
        )
      )
    )
  );

const writeConfig = (worker: Worker, config: WranglerConfig) =>
  Effect.tryPromise({
    catch: (cause) =>
      new SetupError({
        message: `workers/${worker}/wrangler.local.jsonc を書けない: ${String(cause)}`,
      }),
    try: async () => {
      await writeFile(
        workerFile(worker, "wrangler.local.jsonc"),
        renderLocalConfig(config)
      );
      process.stdout.write(
        `書き出した: workers/${worker}/wrangler.local.jsonc\n`
      );
    },
  });

const program = Effect.gen(function* configure() {
  const settings = yield* parseSetupEnv(process.env);

  const base = yield* Effect.all({
    api: readConfig("api"),
    delivery: readConfig("delivery"),
  });

  const configs = yield* buildLocalConfigs(base, settings);

  yield* writeConfig("api", configs.api);
  yield* writeConfig("delivery", configs.delivery);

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
