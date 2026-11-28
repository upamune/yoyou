import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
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
import {
  openChildFileNoFollow,
  openDirBeneath,
  openRootDir,
  readBoundedFile,
  readDirEntries,
} from "./safe-fs.ts";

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

  it("収集後にファイルを外部へのシンボリックリンクへ差し替えても、toFormData は外部ファイルを読まない", async () => {
    await write(root, "index.html", "SAFE_ORIGINAL");
    await write(base, "secret.txt", "TOP_SECRET_VALUE");

    const bundle = await collect(root);

    // 収集後・toFormData 前に通常ファイルを外部へのシンボリックリンクへ差し替える。
    await rm(path.join(root, "index.html"));
    await symlink(path.join(base, "secret.txt"), path.join(root, "index.html"));

    const form = await Effect.runPromise(toFormData(bundle));
    const file = form.get("index.html");

    if (!(file instanceof Blob)) {
      throw new TypeError("index.html は Blob で送る");
    }

    await expect(file.text()).resolves.toBe("SAFE_ORIGINAL");
  });

  it("フォルダ内のリンク先ファイルを収集後に外部リンクへ差し替えても、toFormData は外部ファイルを読まない", async () => {
    await write(root, "index.html", "INSIDE_ORIGINAL");
    await symlink(path.join(root, "index.html"), path.join(root, "alias.html"));
    await write(base, "secret.txt", "TOP_SECRET_VALUE");

    const bundle = await collect(root);

    await rm(path.join(root, "index.html"));
    await symlink(path.join(base, "secret.txt"), path.join(root, "index.html"));

    const form = await Effect.runPromise(toFormData(bundle));
    const alias = form.get("alias.html");

    if (!(alias instanceof Blob)) {
      throw new TypeError("alias.html は Blob で送る");
    }

    await expect(alias.text()).resolves.toBe("INSIDE_ORIGINAL");
  });

  it("フォルダ内の多段シンボリックリンクが外へ出る場合は送らない", async () => {
    await write(root, "index.html", "ok");
    await write(base, "secret.txt", "SECRET");
    await symlink(path.join(base, "secret.txt"), path.join(root, "step2.txt"));
    await symlink(path.join(root, "step2.txt"), path.join(root, "step1.txt"));

    const bundle = await collect(root);

    expect(bundle.entries.map((entry) => entry.path)).toStrictEqual([
      "index.html",
    ]);
    expect(bundle.skipped).toStrictEqual([
      "step1.txt（フォルダの外へのリンク）",
      "step2.txt（フォルダの外へのリンク）",
    ]);
  });

  it("1 ファイル上限を超えるファイルは収集時に読み込みを打ち切る", async () => {
    const oversized = Buffer.alloc(25 * 1024 * 1024 + 1, 0x61);

    await writeFile(path.join(root, "big.bin"), oversized);

    const error = await collectError(root);

    expect(error.message).toContain("大きすぎます");
  });

  it("openChildFileNoFollow はシンボリックリンクを辿らず、親フォルダ差し替え後も外部を読まない", async () => {
    const outside = path.join(base, "outside");

    await mkdir(outside);
    await write(root, "index.html", "PINNED_INSIDE");
    await write(outside, "index.html", "OUTSIDE_SECRET");
    await symlink(
      path.join(outside, "index.html"),
      path.join(root, "swapped.html")
    );

    const dir = await openRootDir(root);
    let afterSwap: string;

    try {
      await expect(
        openChildFileNoFollow(dir, "swapped.html")
      ).rejects.toMatchObject({ code: "ELOOP" });

      await rename(root, path.join(base, "site-moved"));
      await symlink(outside, root);

      if (dir.useProcFd) {
        const handle = await openChildFileNoFollow(dir, "index.html");

        try {
          const result = await readBoundedFile(handle, {
            maxFileBytes: 1024,
            remainingTotalBytes: 1024,
          });

          afterSwap =
            result.kind === "ok" ? await result.blob.text() : result.kind;
        } finally {
          await handle.close();
        }
      } else {
        afterSwap = await openChildFileNoFollow(dir, "index.html")
          .then(async (handle) => {
            await handle.close();

            return "UNEXPECTED_OPEN";
          })
          .catch(() => "REJECTED_SWAP");
      }
    } finally {
      await dir.close();
    }

    expect(afterSwap).toBe(dir.useProcFd ? "PINNED_INSIDE" : "REJECTED_SWAP");
  });

  it("workspace 指定時はワークスペース内だけを許可し、外へ出る相対・絶対・シンボリックリンク経路を断る", async () => {
    const workspace = path.join(base, "ws");
    const outside = path.join(base, "outside");

    await mkdir(workspace);
    await mkdir(outside);
    await write(workspace, "app/index.html", "<h1>ok</h1>");
    await write(outside, "id_rsa", "PRIVATE_KEY");
    await symlink(outside, path.join(workspace, "keys"));
    await symlink(path.join(workspace, "app"), path.join(workspace, "alias"));

    const ok = await Effect.runPromise(
      collectDirectory("app", { allowProjectRoot: false, workspace })
    );

    const viaInternalLink = await Effect.runPromise(
      collectDirectory("alias", { allowProjectRoot: false, workspace })
    );

    const rejected = await Promise.all([
      Effect.runPromise(
        Effect.flip(
          collectDirectory("../outside", { allowProjectRoot: false, workspace })
        )
      ),
      Effect.runPromise(
        Effect.flip(
          collectDirectory(outside, { allowProjectRoot: false, workspace })
        )
      ),
      Effect.runPromise(
        Effect.flip(
          collectDirectory("keys", { allowProjectRoot: false, workspace })
        )
      ),
    ]);

    expect(ok.entries.map((entry) => entry.path)).toStrictEqual(["index.html"]);
    expect(viaInternalLink.entries.map((entry) => entry.path)).toStrictEqual([
      "index.html",
    ]);
    expect(
      rejected.every((error) => error.message.includes("プロジェクト"))
    ).toBeTruthy();
  });

  it("openDirBeneath は対象フォルダを開いた直後に外部リンクへ差し替えられても外部を読まない", async () => {
    const workspace = path.join(base, "ws-race");
    const outside = path.join(base, "outside-race");

    await mkdir(workspace);
    await mkdir(outside);
    await write(workspace, "site/index.html", "SAFE_WS");
    await write(outside, "id_rsa", "SSH_PRIVATE_KEY");

    const opened = await openDirBeneath(workspace, "site");

    expect(opened.kind).toBe("ok");

    if (opened.kind !== "ok") {
      throw new Error("openDirBeneath should open workspace/site");
    }

    let entries: string[];

    try {
      await rename(path.join(workspace, "site"), path.join(base, "moved-site"));
      await symlink(outside, path.join(workspace, "site"));

      if (opened.dir.useProcFd) {
        const listed = await readDirEntries(opened.dir);

        entries = listed.map((item) => item.name);
      } else {
        entries = await readDirEntries(opened.dir)
          .then((listed) => listed.map((item) => item.name))
          .catch(() => ["REJECTED_SWAP"]);
      }
    } finally {
      await opened.dir.close();
    }

    expect(entries).toStrictEqual(
      opened.dir.useProcFd ? ["index.html"] : ["REJECTED_SWAP"]
    );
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
