/**
 * サイト名（= サブドメインのラベル）。規則は workers/api/src/domain.ts の SiteName と揃える。
 */
import { Data, Effect } from "effect";

export class SiteNameError extends Data.TaggedError("SiteNameError")<{
  readonly message: string;
}> {}

const SITE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const RESERVED_SITE_NAMES: ReadonlySet<string> = new Set(["api", "www"]);
const MAX_LENGTH = 63;

/**
 * ビルドの出力先によくある名前。これらのフォルダを投げたときは、
 * 親フォルダ（プロジェクト）の名前をサイト名にする（どのプロジェクトも "dist" にならないように）。
 */
const GENERIC_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  "_site",
  "build",
  "dist",
  "docs",
  "html",
  "out",
  "output",
  "public",
  "site",
  "static",
  "www",
]);

export const isValidSiteName = (name: string): boolean =>
  SITE_NAME_PATTERN.test(name) && !RESERVED_SITE_NAMES.has(name);

export const checkSiteName = (
  name: string
): Effect.Effect<string, SiteNameError> =>
  isValidSiteName(name)
    ? Effect.succeed(name)
    : Effect.fail(
        new SiteNameError({
          message: RESERVED_SITE_NAMES.has(name)
            ? `${name} は予約済みのサイト名です`
            : `サイト名 "${name}" は使えません（小文字英数とハイフン、先頭末尾は英数で 63 文字まで）`,
        })
      );

/** フォルダ名をサイト名の形に寄せる（小文字化、英数以外はハイフン）。 */
export const slugify = (raw: string): string =>
  raw
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, MAX_LENGTH)
    .replace(/-+$/u, "");

/**
 * フォルダの絶対パスからサイト名を決める。決められなければ null（--site を求める）。
 * dist / public のような汎用名なら親フォルダの名前を使う。
 */
export const deriveSiteName = (absoluteDirectory: string): string | null => {
  const segments = absoluteDirectory.split(/[\\/]/u).filter((s) => s !== "");
  const last = segments.at(-1) ?? "";
  const parent = segments.at(-2);

  const base =
    GENERIC_DIRECTORY_NAMES.has(last.toLowerCase()) && parent !== undefined
      ? parent
      : last;

  const name = slugify(base);

  return isValidSiteName(name) ? name : null;
};
