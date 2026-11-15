import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  collectDirectory,
  collectInline,
  MAX_FILES,
  toFormData,
} from "./bundle.ts";

const write = async (root: string, file: string, content = "x") => {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
};

const collect = async (directory: string) =>
  await Effect.runPromise(
    collectDirectory(directory, { allowProjectRoot: false })
  );

const collectError = async (directory: string) =>
  await Effect.runPromise(
    Effect.flip(collectDirectory(directory, { allowProjectRoot: false }))
  );

describe(collectDirectory, () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), "yoyou-bundle-"));
    root = path.join(base, "site");
    await mkdir(root);
  });

  afterEach(async () => {
    await rm(base, { force: true, recursive: true });
  });

  it("サイト内の相対パス（/ 区切り）で集め、合計の大きさを数える", async () => {
    await write(root, "index.html", "<h1>hi</h1>");
    await write(root, "assets/app.js", "1;");

    const bundle = await collect(root);

    expect(bundle.entries.map((entry) => entry.path)).toStrictEqual([
      "assets/app.js",
      "index.html",
    ]);
    expect(bundle.totalBytes).toBe(13);
    expect(bundle.skipped).toStrictEqual([]);
  });

  it("ドットファイル・node_modules は送らず、.well-known は送る", async () => {
    await write(root, "index.html");
    await write(root, ".env", "SECRET=1");
    await write(root, ".git/config");
    await write(root, "node_modules/lib/index.js");
    await write(root, "sub/.DS_Store");
    await write(root, ".well-known/security.txt");

    const bundle = await collect(root);

    expect(bundle.entries.map((entry) => entry.path)).toStrictEqual([
      ".well-known/security.txt",
      "index.html",
    ]);
    expect(bundle.skipped).toStrictEqual([
      ".env",
      ".git/",
      "node_modules/",
      "sub/.DS_Store",
    ]);
  });

  it("フォルダの外を指すリンクはたどらず、中を指すリンクは送る", async () => {
    await write(root, "index.html", "inside");
    await write(base, "secret.txt", "outside");
    await symlink(path.join(base, "secret.txt"), path.join(root, "leak.txt"));
    await symlink(path.join(root, "index.html"), path.join(root, "alias.html"));

    const bundle = await collect(root);

    expect(bundle.entries.map((entry) => entry.path)).toStrictEqual([
      "alias.html",
      "index.html",
    ]);
    expect(bundle.skipped).toStrictEqual([
      "leak.txt（フォルダの外へのリンク）",
    ]);
  });

  it("フォルダの中でも、送らないファイル（.env など）を指すリンクは送らない", async () => {
    await write(root, "index.html");
    await write(root, ".env", "SECRET=1");
    await symlink(path.join(root, ".env"), path.join(root, "config.txt"));

    const bundle = await collect(root);

    expect(bundle.entries.map((entry) => entry.path)).toStrictEqual([
      "index.html",
    ]);
    expect(bundle.skipped).toContain(
      "config.txt（送らないファイルへのリンク）"
    );
  });

  it("プロジェクトのルートらしいフォルダ（index.html なし）は既定で断る", async () => {
    await write(root, "package.json", "{}");
    await write(root, "src/main.ts", "export {};");

    const refused = await collectError(root);

    const allowed = await Effect.runPromise(
      collectDirectory(root, { allowProjectRoot: true })
    );

    expect(refused.message).toContain("プロジェクトのルート");
    expect(allowed.entries).toHaveLength(2);
  });

  it("上限を超えるファイル数は走査の途中で打ち切る", async () => {
    await Promise.all(
      Array.from({ length: MAX_FILES + 1 }, async (_, index) => {
        await write(root, `f${index}.txt`);
      })
    );

    const error = await collectError(root);

    expect(error.message).toContain("多すぎます");
  });

  it("サイト直下の rev/ と _yoyou/ は断る（同名のファイルは置ける）", async () => {
    await write(root, "rev");
    await write(root, "index.html");

    await expect(collect(root)).resolves.toBeDefined();

    await rm(path.join(root, "rev"));
    await write(root, "rev/1/index.html");

    const error = await collectError(root);

    expect(error.message).toContain("rev/");
  });

  it("空のフォルダ・無いフォルダ・ファイルは断る", async () => {
    await expect(collectError(root)).resolves.toMatchObject({
      message: "デプロイするファイルがありません",
    });
    await expect(collectError(path.join(base, "none"))).resolves.toMatchObject({
      _tag: "BundleError",
    });

    await write(base, "file.txt");

    const notDirectory = await collectError(path.join(base, "file.txt"));

    expect(notDirectory.message).toContain("フォルダを指定");
  });

  it("toFormData はフィールド名をサイト内のパスにする", async () => {
    await write(root, "index.html", "<h1>hi</h1>");
    await write(root, "a/b.css", "b{}");

    const form = await Effect.runPromise(
      collectDirectory(root, { allowProjectRoot: false }).pipe(
        Effect.flatMap(toFormData)
      )
    );

    expect([...form.keys()]).toStrictEqual(["a/b.css", "index.html"]);

    const file = form.get("index.html");

    if (!(file instanceof Blob)) {
      throw new TypeError("index.html は Blob で送る");
    }

    await expect(file.text()).resolves.toBe("<h1>hi</h1>");
  });
});

const inline = async (files: Record<string, string>) =>
  await Effect.runPromise(Effect.flip(collectInline(files)));

describe(collectInline, () => {
  it("先頭の ./ と / を落とす", async () => {
    const bundle = await Effect.runPromise(
      collectInline({ "./index.html": "a", "/css/x.css": "b" })
    );

    expect(bundle.entries.map((entry) => entry.path)).toStrictEqual([
      "css/x.css",
      "index.html",
    ]);
  });

  it("不正なパス・重複・多すぎるファイルは断る", async () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_FILES + 1 }, (_, index) => [`f${index}.txt`, ""])
    );

    const errors = await Promise.all([
      inline({ "a/../b": "x" }),
      inline({ "./a": "x", a: "y" }),
      inline({ "a\u0000b": "x" }),
      inline({ 'say"hi".html': "x" }),
      inline(many),
    ]);

    expect(errors.map((error) => error._tag)).toStrictEqual([
      "BundleError",
      "BundleError",
      "BundleError",
      "BundleError",
      "BundleError",
    ]);
    expect(errors[1]?.message).toContain("2 回");
    expect(errors[4]?.message).toContain("多すぎます");
  });

  it("合計が Workers のリクエスト上限を超えるものは送る前に断る", async () => {
    const chunk = "x".repeat(20 * 1024 * 1024);

    const files = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [`big${index}.bin`, chunk])
    );

    const error = await inline(files);

    expect(error.message).toContain("合計が大きすぎます");
  });
});
