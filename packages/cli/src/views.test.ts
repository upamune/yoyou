import { describe, expect, it } from "vitest";

import {
  auditTable,
  formatBytes,
  siteDetailText,
  sitesTable,
  tokensTable,
} from "./views";
import type { SiteDetail } from "./views";

const detail: SiteDetail = {
  createdAt: "2026-01-01T00:00:00Z",
  currentRevision: 2,
  deletingAt: null,
  invitations: [
    {
      createdAt: "2026-01-02T00:00:00Z",
      email: "a@example.com",
      role: "viewer",
    },
  ],
  name: "lunch",
  ownerEmail: null,
  pathRules: [],
  revisions: [
    {
      createdAt: "2026-01-01T00:00:00Z",
      fileCount: 2,
      number: 2,
      status: "ready",
      totalBytes: 2048,
    },
    {
      createdAt: "2026-01-01T00:00:00Z",
      fileCount: 1,
      number: 1,
      status: "ready",
      totalBytes: 10,
    },
  ],
  updatedAt: "2026-01-03T00:00:00Z",
  url: "https://lunch.example.com/",
  visibility: "private",
};

describe(formatBytes, () => {
  it("単位をつける", () => {
    expect(formatBytes(10)).toBe("10 B");
    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MiB");
  });
});

describe(siteDetailText, () => {
  it("現行リビジョンに印を付け、空の節は「なし」と書く", () => {
    const text = siteDetailText(detail);

    expect(text).toContain("サイト: lunch");
    expect(text).toMatch(/2 \*\s+ready\s+2\s+2\.0 KiB/u);
    expect(text).toMatch(/\n1\s+ready/u);
    expect(text).toContain("パス規則\n  なし");
    expect(text).toMatch(/a@example\.com\s+viewer/u);
  });

  it("招待が null なら権限が無いと書く。削除中も出す", () => {
    const text = siteDetailText({
      ...detail,
      deletingAt: "2026-02-01T00:00:00Z",
      invitations: null,
    });

    expect(text).toContain("share スコープが無い");
    expect(text).toContain("削除中: 2026-02-01T00:00:00Z");
  });
});

describe(sitesTable, () => {
  it("現行が無ければ - と書く", () => {
    const out = sitesTable([
      {
        createdAt: "x",
        currentRevision: null,
        name: "a",
        ownerEmail: null,
        updatedAt: "x",
        url: "https://a.example.com/",
        visibility: "public",
      },
    ]);

    expect(out).toMatch(/a\s+public\s+-\s+https:\/\/a\.example\.com\//u);
  });
});

describe(tokensTable, () => {
  const base = {
    createdAt: "2026-01-01T00:00:00Z",
    expiresAt: null,
    id: "tok_1",
    lastUsedAt: null,
    name: "ci",
    namespaces: ["a-*", "b"],
    ownerEmail: null,
    revokedAt: null,
    scopes: ["deploy"],
  };

  it("状態（有効・失効・期限切れ）を出し、トークンの値は持たない", () => {
    const out = tokensTable(
      [
        base,
        { ...base, id: "tok_2", revokedAt: "2026-01-02T00:00:00Z" },
        { ...base, expiresAt: "2026-01-02T00:00:00Z", id: "tok_3" },
      ],
      Date.parse("2026-06-01T00:00:00Z")
    );

    expect(out).toMatch(/tok_1\s+ci\s+有効\s+deploy\s+a-\*,b/u);
    expect(out).toMatch(/tok_2\s+ci\s+失効/u);
    expect(out).toMatch(/tok_3\s+ci\s+期限切れ/u);
  });
});

describe(auditTable, () => {
  it("実行者はメール、無ければトークン ID", () => {
    const out = auditTable([
      {
        action: "site.create",
        actorEmail: null,
        at: "2026-01-01T00:00:00Z",
        detail: "{}",
        id: 1,
        site: null,
        tokenId: "tok_1",
      },
    ]);

    expect(out).toMatch(/site\.create\s+-\s+tok_1\s+\{\}/u);
  });
});
