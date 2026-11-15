import { describe, expect, it } from "vitest";

import {
  auditTable,
  formatBytes,
  inviteLinksTable,
  invitationsTable,
  siteDetailText,
  sitesTable,
  tokensTable,
} from "./views.ts";
import type { SiteDetail } from "./views.ts";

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

describe(invitationsTable, () => {
  it("パスの列を出す。サイト単位（null・未指定）は（サイト全体）", () => {
    const out = invitationsTable([
      {
        createdAt: "2026-01-01T00:00:00Z",
        email: "a@example.com",
        path: null,
        role: "viewer",
      },
      {
        createdAt: "2026-01-02T00:00:00Z",
        email: "b@example.com",
        path: "/docs/",
        role: "editor",
      },
      { createdAt: "x", email: "c@example.com", role: "viewer" },
    ]);

    expect(out).toMatch(/a@example\.com\s+viewer\s+（サイト全体）/u);
    expect(out).toMatch(/b@example\.com\s+editor\s+\/docs\//u);
    expect(out).toMatch(/c@example\.com\s+viewer\s+（サイト全体）/u);
  });

  it("sites show の招待にもパスが出る", () => {
    const text = siteDetailText({
      ...detail,
      invitations: [
        {
          createdAt: "x",
          email: "p@example.com",
          path: "/docs/",
          role: "viewer",
        },
      ],
    });

    expect(text).toMatch(/p@example\.com\s+viewer\s+\/docs\//u);
  });
});

describe(inviteLinksTable, () => {
  const base = {
    createdAt: "2026-01-01T00:00:00Z",
    expiresAt: "2026-01-08T00:00:00Z",
    id: "lnk_0123456789abcdef",
    maxUses: 3,
    path: null,
    role: "viewer" as const,
    status: "active",
    useCount: 1,
  };

  it("使用回数・期限・状態を出す", () => {
    const out = inviteLinksTable([
      base,
      { ...base, path: "/docs/", status: "exhausted", useCount: 3 },
      { ...base, status: "target-gone" },
      { ...base, status: "future-status" },
    ]);

    expect(out).toMatch(
      /lnk_0123456789abcdef\s+（サイト全体）\s+viewer\s+1\/3\s+2026-01-08T00:00:00Z\s+有効/u
    );
    expect(out).toMatch(/\/docs\/\s+viewer\s+3\/3\s+\S+\s+使い切り/u);
    expect(out).toContain("対象なし");
    expect(out).toContain("future-status");
  });
});
