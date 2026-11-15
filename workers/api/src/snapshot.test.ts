import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

import {
  MAX_FILES,
  collectFiles,
  contentTypeFor,
  normalizePath,
} from "./snapshot.ts";

const formOf = (entries: Record<string, string>): FormData => {
  const form = new FormData();

  for (const [path, content] of Object.entries(entries)) {
    form.append(path, new Blob([content]));
  }

  return form;
};

const failureTag = async (form: FormData) => {
  const exit = await Effect.runPromiseExit(collectFiles(form));

  return Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "success";
};

describe(normalizePath, () => {
  it("先頭の ./ と / を落とす", () => {
    expect(normalizePath("./index.html")).toBe("index.html");
    expect(normalizePath("/assets/app.js")).toBe("assets/app.js");
    expect(normalizePath("rev")).toBe("rev");
    expect(normalizePath("_yoyou")).toBe("_yoyou");
  });

  it.each([
    "../secret",
    "a/../../b",
    "a//b",
    "a/./b",
    String.raw`a\b`,
    "a\u0000b",
    "",
    "dir/",
    "x".repeat(513),
    "rev/1/index.html",
    "_yoyou/login",
  ])("不正なパス %j は拒否", (raw) => {
    expect(normalizePath(raw)).toBeNull();
  });
});

describe(contentTypeFor, () => {
  it("拡張子から決める", () => {
    expect(contentTypeFor("index.html")).toBe("text/html; charset=utf-8");
    expect(contentTypeFor("a/B.PNG")).toBe("image/png");
    expect(contentTypeFor("data.bin")).toBe("application/octet-stream");
    expect(contentTypeFor("Makefile")).toBe("application/octet-stream");
  });
});

describe(collectFiles, () => {
  it("フィールド名をパスとしてファイル群を返す", async () => {
    const files = await Effect.runPromise(
      collectFiles(formOf({ "./css/site.css": "body{}", "index.html": "<h1>" }))
    );

    expect(files.map((file) => file.path)).toStrictEqual([
      "css/site.css",
      "index.html",
    ]);
  });

  it("空・不正パス・文字列フィールド・重複・上限超過を拒否", async () => {
    await expect(failureTag(new FormData())).resolves.toContain("BadRequest");
    await expect(failureTag(formOf({ "../x": "a" }))).resolves.toContain(
      "BadRequest"
    );

    const stringField = new FormData();
    stringField.append("index.html", "not a file");
    await expect(failureTag(stringField)).resolves.toContain("BadRequest");

    const duplicated = formOf({ "./a.html": "1", "a.html": "2" });
    await expect(failureTag(duplicated)).resolves.toContain("BadRequest");

    const tooMany = formOf(
      Object.fromEntries(
        Array.from({ length: MAX_FILES + 1 }, (_, index) => [
          `f${index}.txt`,
          "",
        ])
      )
    );

    await expect(failureTag(tooMany)).resolves.toContain("PayloadTooLarge");
  });
});
