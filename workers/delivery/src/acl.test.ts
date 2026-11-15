import { describe, expect, it } from "vitest";

import {
  effectiveVisibility,
  isOwner,
  previewVisibility,
  roleCanView,
} from "./acl";
import type { PathRule } from "./acl";

describe(effectiveVisibility, () => {
  const rules: PathRule[] = [
    { pathPrefix: "/docs/", visibility: "public" },
    { pathPrefix: "/docs/secret/", visibility: "private" },
    { pathPrefix: "/admin", visibility: "private" },
    { pathPrefix: "/promo.html", visibility: "public" },
  ];

  it("規則に当たらなければサイトの既定", () => {
    expect(effectiveVisibility("invited", rules, "/index.html")).toBe(
      "invited"
    );
  });

  it("最長一致の規則を採る", () => {
    expect(effectiveVisibility("invited", rules, "/docs/a.html")).toBe(
      "public"
    );
    expect(effectiveVisibility("invited", rules, "/docs/secret/a.html")).toBe(
      "private"
    );
  });

  it("末尾 / の無い規則はセグメント単位で当てる", () => {
    expect(effectiveVisibility("public", rules, "/admin")).toBe("private");
    expect(effectiveVisibility("public", rules, "/admin/index.html")).toBe(
      "private"
    );
    expect(effectiveVisibility("public", rules, "/administrator.html")).toBe(
      "public"
    );
  });

  it("ファイル単位の規則", () => {
    expect(effectiveVisibility("private", rules, "/promo.html")).toBe("public");
  });

  it("ルートの規則はサイト全体に効く", () => {
    expect(
      effectiveVisibility(
        "private",
        [{ pathPrefix: "/", visibility: "public" }],
        "/a/b.html"
      )
    ).toBe("public");
  });
});

describe(previewVisibility, () => {
  it("プレビューは public を invited に引き上げる", () => {
    expect(previewVisibility("public")).toBe("invited");
    expect(previewVisibility("invited")).toBe("invited");
    expect(previewVisibility("private")).toBe("private");
  });
});

describe(roleCanView, () => {
  it("invited は viewer と editor", () => {
    expect(roleCanView("invited", "viewer")).toBeTruthy();
    expect(roleCanView("invited", "editor")).toBeTruthy();
    expect(roleCanView("invited", null)).toBeFalsy();
  });

  it("private は editor だけ", () => {
    expect(roleCanView("private", "editor")).toBeTruthy();
    expect(roleCanView("private", "viewer")).toBeFalsy();
    expect(roleCanView("private", null)).toBeFalsy();
  });
});

describe(isOwner, () => {
  it("大文字小文字を区別しない", () => {
    expect(isOwner("Owner@Example.test", "owner@example.test")).toBeTruthy();
    expect(isOwner(null, "owner@example.test")).toBeFalsy();
    expect(isOwner("owner@example.test", "other@example.test")).toBeFalsy();
  });
});
