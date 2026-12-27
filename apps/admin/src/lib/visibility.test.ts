import { describe, expect, it } from "vitest";

import type { PathRule } from "./api/schema.ts";
import {
  effectiveVisibility,
  openUrl,
  pathRuleProblem,
  ruleFor,
  ruleMatches,
} from "./visibility.ts";

const rule = (
  pathPrefix: string,
  visibility: PathRule["visibility"]
): PathRule => ({
  createdAt: "2026-11-01T00:00:00.000Z",
  pathPrefix,
  visibility,
});

describe(ruleMatches, () => {
  it("/ で終わる規則は前方一致", () => {
    expect(ruleMatches("/docs/", "/docs/index.html")).toBeTruthy();
    expect(ruleMatches("/docs/", "/docs")).toBeFalsy();
  });

  it("/ で終わらない規則はそのパス自身かその配下だけ", () => {
    expect(ruleMatches("/admin", "/admin")).toBeTruthy();
    expect(ruleMatches("/admin", "/admin/x")).toBeTruthy();
    expect(ruleMatches("/admin", "/administrator.html")).toBeFalsy();
  });
});

describe("ruleFor / effectiveVisibility", () => {
  const rules = [
    rule("/docs/", "invited"),
    rule("/docs/secret/", "private"),
    rule("/blog", "public"),
  ];

  it("最長一致の規則を採る", () => {
    expect(ruleFor(rules, "/docs/secret/a.html")?.pathPrefix).toBe(
      "/docs/secret/"
    );
    expect(effectiveVisibility("public", rules, "/docs/a.html")).toBe(
      "invited"
    );
  });

  it("index.html を補ってから当てる", () => {
    expect(effectiveVisibility("public", rules, "/docs/")).toBe("invited");
  });

  it("当たらなければサイトの公開範囲", () => {
    expect(effectiveVisibility("private", rules, "/index.html")).toBe(
      "private"
    );
  });

  it("同じ長さの規則が競合したら制限の強いほう", () => {
    expect(
      effectiveVisibility(
        "public",
        [rule("/a/", "invited"), rule("/a/", "private")],
        "/a/x"
      )
    ).toBe("private");
  });
});

describe(pathRuleProblem, () => {
  it("API と同じ規則で弾く", () => {
    expect(pathRuleProblem("docs/")).toMatch("/ で始め");
    expect(pathRuleProblem("/a//b/")).toMatch("空のセグメント");
    expect(pathRuleProblem("/a/../b")).toMatch("..");
    expect(pathRuleProblem(`/${"a".repeat(600)}`)).toMatch("512");
    expect(pathRuleProblem("/a\u0001")).toMatch("制御文字");
  });

  it("正しいパスは通す", () => {
    expect(pathRuleProblem("/")).toBeNull();
    expect(pathRuleProblem("/docs/")).toBeNull();
    expect(pathRuleProblem("/admin")).toBeNull();
  });
});

describe(openUrl, () => {
  const site = {
    url: "https://memo.example.com/",
    visibility: "public",
    pathRules: [rule("/docs/", "private"), rule("/docs/free/", "public")],
  } as const;

  it("非公開のパスはログイン後に戻し、公開パスは直接開く", () => {
    const login = new URL(openUrl(site, "/docs/旅の予定/"));
    expect(login.origin).toBe("https://memo.example.com");
    expect(login.pathname).toBe("/_yoyou/login");
    expect(login.searchParams.get("next")).toBe("/docs/旅の予定/");
    expect(openUrl(site, "/docs/free/")).toBe(
      "https://memo.example.com/docs/free/"
    );
  });

  it("公開期間外は public のパスもログインを通す", () => {
    expect(openUrl({ ...site, publishUntil: "2020-01-01T00:00:00Z" })).toBe(
      "https://memo.example.com/_yoyou/login?next=%2F"
    );
  });

  it("public のサイトはサイトの URL をそのまま開く", () => {
    expect(
      openUrl({ url: "https://lunch.example.com/", visibility: "public" })
    ).toBe("https://lunch.example.com/");
  });

  it("public 以外のサイトはログインの入口を通してトップへ戻す", () => {
    expect(
      openUrl({ url: "https://memo.example.com/", visibility: "private" })
    ).toBe("https://memo.example.com/_yoyou/login?next=%2F");
    expect(
      openUrl({ url: "https://memo.example.com/", visibility: "invited" })
    ).toBe("https://memo.example.com/_yoyou/login?next=%2F");
  });
});
