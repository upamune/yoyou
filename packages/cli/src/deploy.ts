/**
 * デプロイの流れ（CLI の `yoyou deploy` と MCP の deploy ツールで共有）。
 * ファイルを集めて検証し、管理 API の POST /v1/sites/:site/revisions に送る。
 * サイトが無ければ API が名前空間の範囲で自動作成する。
 */
import path from "node:path";

import { Effect } from "effect";

import type { Client, DeployResult } from "./api.ts";
import { hasIndexHtml, toFormData } from "./bundle.ts";
import type { Bundle } from "./bundle.ts";
import { checkSiteName, deriveSiteName, SiteNameError } from "./site-name.ts";

interface DeployOutcome {
  readonly site: string;
  readonly result: DeployResult;
  readonly bundle: Bundle;
  readonly warnings: readonly string[];
}

/** 明示されたサイト名を検証し、無ければフォルダ名から決める。 */
export const resolveSiteName = (
  explicit: string | undefined,
  directory: string | undefined
): Effect.Effect<string, SiteNameError> => {
  if (explicit !== undefined) {
    return checkSiteName(explicit);
  }

  const derived =
    directory === undefined ? null : deriveSiteName(path.resolve(directory));

  return derived === null
    ? Effect.fail(
        new SiteNameError({
          message:
            "フォルダ名からサイト名を決められません。サイト名を指定してください（小文字英数とハイフン）",
        })
      )
    : Effect.succeed(derived);
};

export const deployBundle = (
  client: Client,
  options: {
    readonly site: string;
    readonly bundle: Bundle;
    readonly activate: boolean;
  }
) =>
  Effect.gen(function* run() {
    const form = yield* toFormData(options.bundle);
    const result = yield* client.deploy(options.site, form, options.activate);

    const warnings = hasIndexHtml(options.bundle)
      ? []
      : [
          "index.html がありません。サイトのトップ（/）は表示されないので、ファイルのパスを直接開いてください",
        ];

    return {
      bundle: options.bundle,
      result,
      site: options.site,
      warnings,
    } satisfies DeployOutcome;
  });
