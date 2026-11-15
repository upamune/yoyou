/**
 * 環境変数（リポジトリ直下の .env。Bun が自動で読む）から、両 Worker のデプロイ用設定
 * workers/api/wrangler.local.jsonc と workers/delivery/wrangler.local.jsonc を作る。
 *
 *   bun run configure
 *
 * 以後のデプロイ・マイグレーションは `--config wrangler.local.jsonc` を付けて実行する（docs/SETUP.md）。
 */
import { Effect, Schema } from "effect";

import {
  buildLocalConfigs,
  parseSetupEnv,
  renderLocalConfig,
  SetupError,
  WranglerConfigSchema,
} from "./local-config";
import type { WranglerConfig } from "./local-config";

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
      Bun.JSONC.parse(
        await Bun.file(workerFile(worker, "wrangler.jsonc")).text()
      ),
  }).pipe(
    Effect.flatMap(decodeConfig),
    Effect.mapError((issue) =>
      issue instanceof SetupError
        ? issue
        : new SetupError({
            message: `workers/${worker}/wrangler.jsonc の形が想定と違う: ${issue.message}`,
          })
    )
  );

const writeConfig = (worker: Worker, config: WranglerConfig) =>
  Effect.tryPromise({
    catch: (cause) =>
      new SetupError({
        message: `workers/${worker}/wrangler.local.jsonc を書けない: ${String(cause)}`,
      }),
    try: async () => {
      await Bun.write(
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
