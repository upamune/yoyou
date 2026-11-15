import { describe, expect, it } from "vitest";

import { parseSiteSubdomain, toObjectKey } from "./lib";

describe(parseSiteSubdomain, () => {
  it("サイトのサブドメインを取り出す", () => {
    expect(parseSiteSubdomain("demo.yoyou.win", "yoyou.win")).toBe("demo");
  });

  it("ポート付き Host でも取り出す", () => {
    expect(parseSiteSubdomain("demo.example.com:8787", "example.com")).toBe(
      "demo"
    );
  });

  it("ベースドメイン自体は null", () => {
    expect(parseSiteSubdomain("example.com", "example.com")).toBeNull();
  });

  it("深い階層は null", () => {
    expect(parseSiteSubdomain("a.b.example.com", "example.com")).toBeNull();
  });

  it("予約済みサブドメインは null", () => {
    expect(parseSiteSubdomain("api.example.com", "example.com")).toBeNull();
    expect(parseSiteSubdomain("www.example.com", "example.com")).toBeNull();
  });

  it("別ドメインは null", () => {
    expect(parseSiteSubdomain("demo.other.example", "example.com")).toBeNull();
  });
});

describe(toObjectKey, () => {
  it("通常パスをキーへ変換する", () => {
    expect(toObjectKey("demo", 3, "/assets/app.js")).toBe(
      "sites/demo/revisions/3/assets/app.js"
    );
  });

  it("ディレクトリは index.html を補う", () => {
    expect(toObjectKey("demo", 3, "/")).toBe(
      "sites/demo/revisions/3/index.html"
    );
    expect(toObjectKey("demo", 3, "/docs/")).toBe(
      "sites/demo/revisions/3/docs/index.html"
    );
  });
});
