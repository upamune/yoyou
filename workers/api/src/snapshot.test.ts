import { setTimeout as delay } from "node:timers/promises";

import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

import {
  MAX_FILES,
  MAX_R2_KEY_BYTES,
  collectFiles,
  contentTypeFor,
  normalizePath,
  revisionPrefix,
  validateSnapshotKeys,
  writeSnapshot,
} from "./snapshot.ts";
import type { UploadFile } from "./snapshot.ts";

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

const fileOf = (path: string): UploadFile => ({
  body: new Blob(["x"]),
  path,
});

describe(validateSnapshotKeys, () => {
  const INCARNATION = "2026-11-28T07:00:00.000Z";

  it("マルチバイト文字で完全な R2 キーが 1,024 バイトを超えるパスを BadRequest で拒否する", async () => {
    // 256 個のサロゲートペア（絵文字）は UTF-16 で 512 文字だが UTF-8 では 1,024 バイト。
    const emojiPath = "😀".repeat(256);

    expect(normalizePath(emojiPath)).toBe(emojiPath);

    const prefixBytes = new TextEncoder().encode(
      revisionPrefix("lunch", INCARNATION, 9_999_999_999)
    ).byteLength;

    const exactFit = "a".repeat(MAX_R2_KEY_BYTES - prefixBytes);
    const oneOver = `${exactFit}b`;

    const [emojiExit, fitExit, overExit] = await Promise.all([
      Effect.runPromiseExit(
        validateSnapshotKeys("lunch", INCARNATION, [fileOf(emojiPath)])
      ),
      Effect.runPromiseExit(
        validateSnapshotKeys("lunch", INCARNATION, [fileOf(exactFit)])
      ),
      Effect.runPromiseExit(
        validateSnapshotKeys("lunch", INCARNATION, [fileOf(oneOver)])
      ),
    ]);

    expect({
      emojiFailed:
        Exit.isFailure(emojiExit) &&
        JSON.stringify(emojiExit.cause).includes("BadRequest"),
      fitOk: Exit.isSuccess(fitExit),
      overFailed:
        Exit.isFailure(overExit) &&
        JSON.stringify(overExit.cause).includes("BadRequest"),
    }).toStrictEqual({
      emojiFailed: true,
      fitOk: true,
      overFailed: true,
    });
  });
});

describe(writeSnapshot, () => {
  it("並列 put の 1 件が先に失敗しても、開始済みの全 put の完了を待ってから失敗し未着手ファイルは開始しない", async () => {
    let inFlight = 0;
    const started: string[] = [];
    const settled: string[] = [];

    const fakeBucket = {
      put: async (key: string) => {
        started.push(key);
        inFlight += 1;

        try {
          if (key.endsWith("/0-fail.txt")) {
            throw new Error("simulated r2 put failure");
          }

          await delay(40);
          settled.push(key);

          return null;
        } finally {
          inFlight -= 1;
        }
      },
    };

    const files: UploadFile[] = [
      { body: new Blob(["boom"]), path: "0-fail.txt" },
      ...Array.from({ length: 12 }, (_, index) => ({
        body: new Blob(["ok"]),
        path: `${index + 1}-file.txt`,
      })),
    ];

    const exit = await Effect.runPromiseExit(
      writeSnapshot(
        // SAFETY: writeSnapshot は R2Bucket.put のみ呼ぶ。
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- 使うメソッドだけを持つ偽物
        fakeBucket as unknown as R2Bucket,
        "lunch",
        "2026-11-28T07:00:00.000Z",
        1,
        files
      )
    );

    expect({
      failed: Exit.isFailure(exit),
      inFlightAfterExit: inFlight,
      settledAllSucceededStarted: settled.length === started.length - 1,
      skippedUnstarted: started.length < files.length,
    }).toStrictEqual({
      failed: true,
      inFlightAfterExit: 0,
      settledAllSucceededStarted: true,
      skippedUnstarted: true,
    });
  });
});
