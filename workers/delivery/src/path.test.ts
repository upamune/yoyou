import { describe, expect, it } from "vitest";

import {
  decodePathname,
  decodePathPrefix,
  legacyObjectKey,
  objectKey,
  parseRoute,
  resolveFilePath,
  safeNextUrl,
} from "./path.ts";

describe(decodePathname, () => {
  it("セグメントごとに percent-decode する", () => {
    expect(decodePathname("/%E6%97%A5%E6%9C%AC/a%20b.html")).toStrictEqual([
      "日本",
      "a b.html",
    ]);
  });

  it("+ は空白にしない（パスではクエリと違う）", () => {
    expect(decodePathname("/a+b.html")).toStrictEqual(["a+b.html"]);
  });

  it("末尾スラッシュは空セグメントとして残す", () => {
    expect(decodePathname("/")).toStrictEqual([""]);
    expect(decodePathname("/docs/")).toStrictEqual(["docs", ""]);
  });

  it.each([
    ["エンコードされた /", "/a%2Fb"],
    ["エンコードされた ..", "/%2E%2E/secret"],
    ["エンコードされた .", "/a/%2e/b"],
    ["NUL", "/a%00b"],
    ["その他の制御文字", "/a%0Ab"],
    ["壊れた percent エンコード", "/%E6%97"],
    ["% 単体", "/100%"],
    ["途中の空セグメント", "/a//b"],
  ])("%s は拒否", (_label, pathname) => {
    expect(decodePathname(pathname)).toBeNull();
  });
});

describe(parseRoute, () => {
  it("通常のパスは現行リビジョン", () => {
    expect(parseRoute("/assets/app%20v2.js")).toStrictEqual({
      kind: "current",
      path: "/assets/app v2.js",
    });
  });

  it("/rev/<n>/ はプレビュー", () => {
    expect(parseRoute("/rev/3/")).toStrictEqual({
      kind: "preview",
      path: "/",
      revision: 3,
    });
    expect(parseRoute("/rev/12/docs/%E8%A1%A8.html")).toStrictEqual({
      kind: "preview",
      path: "/docs/表.html",
      revision: 12,
    });
  });

  it("/rev/<n> は末尾スラッシュへリダイレクト", () => {
    expect(parseRoute("/rev/3")).toStrictEqual({
      kind: "redirect",
      location: "/rev/3/",
    });
  });

  it.each(["/rev/", "/rev/0/", "/rev/01/", "/rev/abc/", "/rev/-1/"])(
    "予約済みの %s で番号が不正なら null",
    (pathname) => {
      expect(parseRoute(pathname)).toBeNull();
    }
  );

  it("子を持たない rev / _yoyou はただのファイル", () => {
    expect(parseRoute("/rev")).toStrictEqual({ kind: "current", path: "/rev" });
    expect(parseRoute("/_yoyou")).toStrictEqual({
      kind: "current",
      path: "/_yoyou",
    });
  });

  it("/_yoyou/login・auth・logout は導線、それ以外の _yoyou/ は null", () => {
    expect(parseRoute("/_yoyou/login")).toStrictEqual({ kind: "login" });
    expect(parseRoute("/_yoyou/auth")).toStrictEqual({ kind: "auth" });
    expect(parseRoute("/_yoyou/logout")).toStrictEqual({ kind: "logout" });
    expect(
      ["/_yoyou/logout/", "/_yoyou/other", "/_yoyou/login/"].map(parseRoute)
    ).toStrictEqual([null, null, null]);
  });

  it("/_yoyou/client.js は同梱クライアント（似た名前は null）", () => {
    expect(parseRoute("/_yoyou/client.js")).toStrictEqual({ kind: "client" });
    expect(parseRoute("/_yoyou/%63lient.js")).toStrictEqual({
      kind: "client",
    });
    expect(
      ["/_yoyou/client.js/", "/_yoyou/client", "/_yoyou/client.mjs"].map(
        parseRoute
      )
    ).toStrictEqual([null, null, null]);
  });

  it("デコードできないパスは null", () => {
    expect(parseRoute("/rev/1/%2E%2E/x")).toBeNull();
  });
});

describe(decodePathPrefix, () => {
  it("規則の接頭辞もデコードする", () => {
    expect(decodePathPrefix("/%E8%B3%87%E6%96%99/")).toBe("/資料/");
    expect(decodePathPrefix("/docs")).toBe("/docs");
    expect(decodePathPrefix("/")).toBe("/");
  });

  it("デコードできなければそのまま", () => {
    expect(decodePathPrefix("/100%/")).toBe("/100%/");
  });
});

describe(resolveFilePath, () => {
  it("ディレクトリは index.html を補う", () => {
    expect(resolveFilePath("/")).toBe("/index.html");
    expect(resolveFilePath("/docs/")).toBe("/docs/index.html");
    expect(resolveFilePath("/docs/a.html")).toBe("/docs/a.html");
  });
});

describe(objectKey, () => {
  it("サイトの代（incarnation）を含む R2 のキーにする", () => {
    expect(
      objectKey("demo", "2026-11-15T05:00:00.000Z", 3, "/assets/app.js")
    ).toBe("sites/demo/2026-11-15T05%3A00%3A00.000Z/revisions/3/assets/app.js");
  });

  it("移行前の旧キーを組み立てられる", () => {
    expect(legacyObjectKey("demo", 3, "/assets/app.js")).toBe(
      "sites/demo/revisions/3/assets/app.js"
    );
  });
});

describe(safeNextUrl, () => {
  const origin = "https://demo.example.com";

  it("同じオリジンのパスとクエリは絶対 URL にして通す", () => {
    expect(safeNextUrl("/secret/?a=1", origin)).toBe(
      "https://demo.example.com/secret/?a=1"
    );
  });

  it.each([
    null,
    "",
    "https://evil.example/",
    "//evil.example/",
    String.raw`/\evil.example/`,
    "data:text/html,x",
  ])("%j はサイトのトップに倒す", (next) => {
    expect(safeNextUrl(next, origin)).toBe("https://demo.example.com/");
  });

  it.each([
    "/.//evil.example",
    "/%2e//evil.example",
    "/a/..//evil.example/x",
    String.raw`/./\evil.example`,
  ])("正規化で // 始まりになる %j も別ホストへは飛ばない", (next) => {
    expect(new URL(safeNextUrl(next, origin)).host).toBe("demo.example.com");
  });
});
