import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

import type { Visibility } from "../domain.ts";
import {
  checkUploadLength,
  parseRange,
  sanitizeContentType,
  sanitizeFileName,
} from "./files.ts";
import { buildQuery, MAX_PARAMS } from "./query.ts";
import { isCrossOriginWrite } from "./routes.ts";
import { canRead, siteFromHost } from "./viewer.ts";
import type { ViewerRole } from "./viewer.ts";

describe(siteFromHost, () => {
  it.each([
    ["lunch.example.com", "lunch"],
    ["LUNCH.Example.com", "lunch"],
    ["api.example.com", null],
    ["www.example.com", null],
    ["admin.example.com", null],
    ["example.com", null],
    ["a.b.example.com", null],
    ["lunch.example.org", null],
    ["-bad.example.com", null],
    ["lunchexample.com", null],
  ])("%s → %s", (host, expected) => {
    expect(siteFromHost(host, "example.com")).toBe(expected);
  });
});

describe(canRead, () => {
  it.each<[Visibility, ViewerRole | null, boolean]>([
    ["public", null, true],
    ["invited", null, false],
    ["invited", "viewer", true],
    ["private", "viewer", false],
    ["private", "editor", true],
    ["private", "owner", true],
  ])("%s / %s → %s", (visibility, role, expected) => {
    expect(canRead(visibility, role)).toBe(expected);
  });
});

const siteRequest = (method: string, headers: Record<string, string>) =>
  new Request("https://lunch.example.com/_yoyou/api/db/x", { headers, method });

describe(isCrossOriginWrite, () => {
  it.each<[string, Record<string, string>, boolean]>([
    ["GET", { Origin: "https://evil.example.com" }, false],
    ["POST", { Origin: "https://lunch.example.com" }, false],
    ["DELETE", { Origin: "https://evil.example.com" }, true],
    ["PUT", { Origin: "null" }, true],
    ["PATCH", { "Sec-Fetch-Site": "cross-site" }, true],
    ["POST", { "Sec-Fetch-Site": "same-site" }, true],
    ["POST", {}, false],
    // WebSocket のハンドシェイクは GET でも Origin を確かめる。
    ["GET", { Origin: "https://evil.example.com", Upgrade: "websocket" }, true],
    [
      "GET",
      { Origin: "https://lunch.example.com", Upgrade: "websocket" },
      false,
    ],
    ["GET", { "Sec-Fetch-Site": "same-site", Upgrade: "websocket" }, true],
    ["GET", { Upgrade: "websocket" }, false],
  ])("%s %j → %s", (method, headers, expected) => {
    expect(isCrossOriginWrite(siteRequest(method, headers))).toBe(expected);
  });
});

describe(sanitizeFileName, () => {
  it.each([
    ["menu.png", "menu.png"],
    ["../../etc/passwd", "passwd"],
    ["C:\\Users\\me\\a.txt", "a.txt"],
    ["a\u0000b\n.txt", "ab.txt"],
    ["   ", "file"],
    ["", "file"],
  ])("%j → %j", (raw, expected) => {
    expect(sanitizeFileName(raw)).toBe(expected);
  });

  it("長すぎる名前は 255 文字に切り、サロゲートの片割れを残さない", () => {
    expect(sanitizeFileName("あ".repeat(300))).toHaveLength(255);
    expect(sanitizeFileName("😀".repeat(200))).toBe("😀".repeat(127));
  });
});

describe(sanitizeContentType, () => {
  it.each([
    ["image/png", "image/png"],
    ["Text/Plain; charset=utf-8", "text/plain"],
    ["", "application/octet-stream"],
    ["not a type", "application/octet-stream"],
    ["text/html\r\nx: y", "application/octet-stream"],
  ])("%j → %j", (raw, expected) => {
    expect(sanitizeContentType(raw)).toBe(expected);
  });
});

describe(buildQuery, () => {
  it("フィールド名と値・サイトの代はバインド変数で渡す", () => {
    const built = buildQuery("lunch", "2026-01-01T00:00:00.000Z", "posts", {
      where: [{ field: "title", op: "eq", value: "x' OR 1=1" }],
    });

    expect(built?.sql).not.toContain("OR 1=1");
    expect(built?.sql).toContain("created_at = ?2 AND deleting_at IS NULL");
    expect(built?.params).toStrictEqual([
      "lunch",
      "2026-01-01T00:00:00.000Z",
      "posts",
      "$.title",
      "x' OR 1=1",
      101,
      0,
    ]);
  });

  it("バインド変数が上限を超えるなら null", () => {
    const where = Array.from({ length: 4 }, () => ({
      field: "n",
      op: "in" as const,
      value: Array.from({ length: 30 }, (_, i) => i),
    }));

    expect(4 * 31).toBeGreaterThan(MAX_PARAMS);
    expect(
      buildQuery("lunch", "2026-01-01T00:00:00.000Z", "posts", { where })
    ).toBeNull();
  });
});

describe(checkUploadLength, () => {
  it.each([
    [undefined, true],
    ["1024", true],
    [String(25 * 1024 * 1024), true],
    [String(100 * 1024 * 1024), false],
  ])("Content-Length %s → 受け付ける: %s", (header, accepted) => {
    expect(Exit.isSuccess(Effect.runSyncExit(checkUploadLength(header)))).toBe(
      accepted
    );
  });
});

const range = (start: number, end: number) => ({
  end,
  kind: "range",
  start,
});

describe(parseRange, () => {
  it.each([
    ["bytes=0-3", 10, range(0, 3)],
    ["bytes=4-", 10, range(4, 9)],
    ["bytes=-3", 10, range(7, 9)],
    ["bytes=-100", 10, range(0, 9)],
    ["bytes=5-100", 10, range(5, 9)],
    ["  bytes=1-2  ", 10, range(1, 2)],
    ["bytes = 1 - 2", 10, range(1, 2)],
    ["BYTES=1-2", 10, range(1, 2)],
  ])("%s (size %d) → 範囲", (header, size, expected) => {
    expect(parseRange(header, size)).toStrictEqual(expected);
  });

  it.each([
    ["bytes=10-", 10],
    ["bytes=10-12", 10],
    ["bytes=-0", 10],
    ["bytes=0-", 0],
    ["bytes=-5", 0],
  ])("%s (size %d) → 満たせない", (header, size) => {
    expect(parseRange(header, size)).toStrictEqual({ kind: "unsatisfiable" });
  });

  it.each([
    undefined,
    "",
    "bytes=0-1,5-6",
    "garbage",
    "bytes=",
    "bytes=-",
    "bytes=a-b",
    "items=0-1",
    "bytes=5-2",
  ])("%s は無視する", (header) => {
    expect(parseRange(header, 10)).toStrictEqual({ kind: "none" });
  });
});
