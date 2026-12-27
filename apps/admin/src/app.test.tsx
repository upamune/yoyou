/**
 * 画面の組み立てのテスト。ルートの表と、共有パネルの中身をサーバー描画（renderToStaticMarkup）で確かめる。
 * 管理 API には出ない（キャッシュに応答を置いてから描画し、管理セッションの交換だけ偽の fetch で返す）。
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ShareBody } from "./components/share-panel.tsx";
import { VisibilityBadge } from "./components/visibility.tsx";
import {
  aclCoordinator,
  invitationPendingKey,
  pathRulePendingKey,
  visibilityPendingKey,
} from "./lib/acl-coordinator.ts";
import { runApi } from "./lib/api/client.ts";
import type { InviteLink, SiteDetail } from "./lib/api/schema.ts";
import { keys } from "./lib/queries.ts";
import { session } from "./lib/runtime.ts";
import { router } from "./router.tsx";
import { AccessTab } from "./routes/site/access.tsx";
import { RevisionsTab } from "./routes/site/revisions.tsx";
import { VisibilityCell } from "./routes/sites.tsx";

const SITE: SiteDetail = {
  createdAt: "2026-11-01T00:00:00.000Z",
  currentRevision: 2,
  deletingAt: null,
  invitations: [
    {
      createdAt: "2026-11-02T00:00:00.000Z",
      email: "alice@example.test",
      path: null,
      role: "editor",
    },
    {
      createdAt: "2026-11-02T00:00:00.000Z",
      email: "bob@example.test",
      path: "/docs/",
      role: "viewer",
    },
  ],
  name: "team-wiki",
  ownerEmail: "owner@example.test",
  pathRules: [
    {
      createdAt: "2026-11-02T00:00:00.000Z",
      pathPrefix: "/docs/",
      visibility: "invited",
    },
    {
      createdAt: "2026-11-02T00:00:00.000Z",
      pathPrefix: "/docs/secret/",
      visibility: "private",
    },
  ],
  revisions: [],
  updatedAt: "2026-11-02T00:00:00.000Z",
  url: "https://team-wiki.example.test/",
  visibility: "private",
};

const LINK: InviteLink = {
  createdAt: "2026-11-02T00:00:00.000Z",
  createdBy: "owner@example.test",
  createdByToken: "ses_1",
  expiresAt: "2099-01-01T00:00:00.000Z",
  id: "lnk_0123456789abcdef",
  maxUses: 5,
  path: "/docs/",
  revokedAt: null,
  role: "viewer",
  site: "team-wiki",
  status: "active",
  useCount: 2,
};

const signIn = async (scopes: readonly string[]) => {
  vi.stubGlobal(
    "fetch",
    async () =>
      await Promise.resolve(
        Response.json(
          {
            admin: scopes.includes("admin"),
            email: "owner@example.test",
            expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            id: "ses_test",
            namespaces: ["*"],
            scopes,
            token: "t",
          },
          { status: 201 }
        )
      )
  );
  await runApi(session.refresh);
};

const render = (path: string | null) => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });

  client.setQueryData(keys.site(SITE.name), SITE);
  client.setQueryData(keys.links(SITE.name), [LINK]);

  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ShareBody target={{ path, site: SITE.name }} />
    </QueryClientProvider>
  );
};

describe("ルート", () => {
  it("サイト一覧・サイト詳細・トークン・監査ログを持つ", () => {
    expect(Object.keys(router.routesByPath)).toStrictEqual(
      expect.arrayContaining([
        "/",
        "/sites",
        "/sites/$site",
        "/tokens",
        "/audit",
      ])
    );
  });
});

describe("共有パネル", () => {
  beforeEach(async () => {
    await signIn(["admin"]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([null, "/docs/", "/docs/secret/"])(
    "共有パネルの「開く」はログインを通し、表示用 URL はそのままにする（%s）",
    (path) => {
      const html = render(path);
      const next = path ?? "/";

      expect(html).toContain(
        `href="${SITE.url}_yoyou/login?next=${encodeURIComponent(next)}"`
      );
      expect(html).toContain(`title="${SITE.url}${next.slice(1)}"`);
    }
  );

  it("パスの共有では、そのパスの招待とサイト全体の招待・所有者を並べる", () => {
    const html = render("/docs/");

    expect(html).toContain("https://team-wiki.example.test/docs/");
    expect(html).toContain("bob@example.test");
    expect(html).toContain("alice@example.test");
    expect(html).toContain("サイト全体の招待");
    expect(html).toContain("所有者");
  });

  it("そのパス向けの招待リンクだけを、状態と参加人数つきで出す", () => {
    expect(render("/docs/")).toContain("2/5");
    expect(render(null)).not.toContain("2/5");
  });

  it("見え方のプレビューで、招待の対象外の区画を示す", () => {
    const html = render("/docs/");

    expect(html).toContain("招待の対象外");
    expect(html).toContain("デプロイ・ロールバック");
  });

  it("規則の無いパスは、公開範囲を決めるまで招待できないと案内する", () => {
    expect(render("/other/")).toContain("公開範囲を決めると");
  });

  it("share 権限の無いセッションには変更の操作を出さない", async () => {
    await signIn(["deploy"]);

    const html = render(null);

    expect(html).toContain("share か admin の権限が要ります");
    expect(html).not.toContain("招待するメールアドレス");
  });
});

describe("リビジョン", () => {
  it.each(["private", "public"] as const)(
    "%s のプレビューはログイン後に選んだ版を開く",
    (visibility) => {
      const site: SiteDetail = {
        ...SITE,
        visibility,
        revisions: [
          {
            createdAt: SITE.createdAt,
            fileCount: 1,
            number: 1,
            status: "ready",
            tokenId: null,
            totalBytes: 10,
          },
        ],
      };

      const html = renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <RevisionsTab site={site} />
        </QueryClientProvider>
      );

      expect(html).toContain(
        `href="${SITE.url}_yoyou/login?next=%2Frev%2F1%2F"`
      );
    }
  );
});

describe("公開範囲のバッジ", () => {
  it("引き継いだ公開範囲は、その旨を title に出す", () => {
    const html = renderToStaticMarkup(
      <VisibilityBadge inherited visibility="invited" />
    );

    expect(html).toContain("招待のみ");
    expect(html).toContain("サイトの設定を引き継ぐ");
  });
});

describe("ACL 変更中の操作無効化", () => {
  beforeEach(async () => {
    await signIn(["admin"]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("サイト一覧の公開範囲メニューは変更中トリガーを無効化する", () => {
    const client = new QueryClient();

    const ticket = aclCoordinator.begin(SITE.name, [
      visibilityPendingKey(SITE.name),
    ]);

    try {
      const html = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <VisibilityCell site={SITE} />
        </QueryClientProvider>
      );

      expect(html).toMatch(
        /aria-label="team-wiki の公開範囲を変える"[^>]*disabled=""|disabled=""[^>]*aria-label="team-wiki の公開範囲を変える"/u
      );
    } finally {
      ticket.finish();
    }
  });

  it("公開期間は開始と終了を個別に解除できる", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AccessTab
          site={{
            ...SITE,
            publishFrom: null,
            publishUntil: "2027-01-01T00:00:00Z",
          }}
        />
      </QueryClientProvider>
    );

    expect(html).toMatch(/aria-label="開始日時を解除"[^>]*disabled=""/u);
    expect(html).toMatch(/aria-label="終了日時を解除"(?![^>]*disabled)/u);
    expect(html).toContain("公開期間を保存");
  });

  it("アクセスタブは変更中の公開範囲・パス規則・招待の操作を無効化する", () => {
    const client = new QueryClient();

    const visTicket = aclCoordinator.begin(SITE.name, [
      visibilityPendingKey(SITE.name),
    ]);

    const ruleTicket = aclCoordinator.begin(SITE.name, [
      pathRulePendingKey(SITE.name, "/docs/"),
    ]);

    const inviteTicket = aclCoordinator.begin(SITE.name, [
      invitationPendingKey(SITE.name, null, "alice@example.test"),
    ]);

    try {
      const html = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <AccessTab site={SITE} />
        </QueryClientProvider>
      );

      expect(html).toMatch(
        /aria-label="サイト全体の公開範囲"[^>]*disabled=""|disabled=""[^>]*aria-label="サイト全体の公開範囲"/u
      );
      expect(html).toMatch(
        /aria-label="\/docs\/ の規則を外す"[^>]*disabled=""|disabled=""[^>]*aria-label="\/docs\/ の規則を外す"/u
      );
      expect(html).toMatch(
        /aria-label="alice@example\.test の招待を外す"[^>]*disabled=""|disabled=""[^>]*aria-label="alice@example\.test の招待を外す"/u
      );
    } finally {
      inviteTicket.finish();
      ruleTicket.finish();
      visTicket.finish();
    }
  });

  it("共有パネルはパス規則の遅延削除が保留中の間、公開範囲セレクタを無効化して案内を出す", () => {
    const unregister = aclCoordinator.registerPathRuleDelete(
      SITE.name,
      "/docs/",
      { cancel: () => true }
    );

    try {
      const html = render("/docs/");

      expect(html).toContain("このパス規則を外しています");
      expect(html).toMatch(
        /aria-label="公開範囲"[^>]*data-disabled=""|data-disabled=""[^>]*aria-label="公開範囲"/u
      );
    } finally {
      unregister();
    }
  });
});
