import { describe, expect, it } from "vitest";

import { parseSiteSubdomain } from "./lib.ts";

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
    expect(parseSiteSubdomain("admin.example.com", "example.com")).toBeNull();
  });

  it("別ドメインは null", () => {
    expect(parseSiteSubdomain("demo.other.example", "example.com")).toBeNull();
  });
});
