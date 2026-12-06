// @vitest-environment happy-dom
/**
 * サイト一覧の公開範囲の絞り込みを、ルータごとブラウザ相当の DOM（happy-dom）で操作して確かめる。
 * 管理 API には出ない（キャッシュにサイト一覧を置き、管理セッションの交換だけ偽の fetch で返す）。
 */
import { setTimeout as sleep } from "node:timers/promises";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runApi } from "./lib/api/client.ts";
import type { Site } from "./lib/api/schema.ts";
import { keys } from "./lib/queries.ts";
import { session } from "./lib/runtime.ts";
import { router as appRouter } from "./router.tsx";

const site = (name: string, visibility: Site["visibility"]): Site => ({
  createdAt: "2026-11-01T00:00:00.000Z",
  currentRevision: 1,
  deletingAt: null,
  name,
  ownerEmail: "owner@example.test",
  updatedAt: "2026-11-02T00:00:00.000Z",
  url: `https://${name}.example.test/`,
  visibility,
});

const SITES: readonly Site[] = [
  site("lunch", "public"),
  site("blog", "public"),
  site("landing", "invited"),
  site("memo", "private"),
  site("hello", "private"),
];

const signIn = async () => {
  vi.stubGlobal(
    "fetch",
    async () =>
      await Promise.resolve(
        Response.json(
          {
            admin: true,
            email: "owner@example.test",
            expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            id: "ses_test",
            namespaces: ["*"],
            scopes: ["admin"],
            token: "t",
          },
          { status: 201 }
        )
      )
  );
  await runApi(session.refresh);
};

/** 1 回だけイベントループを回す（TanStack Table や React が予約した後続の更新を走らせる）。 */
const macrotask = async () => {
  await sleep(0);
};

const click = async (button: HTMLElement) => {
  await act(async () => {
    button.click();
    await macrotask();
    await macrotask();
  });
};

describe("サイト一覧の公開範囲の絞り込み", () => {
  let container: HTMLElement;
  let root: Root;

  const mount = async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
    });

    client.setQueryData(keys.sites, SITES);

    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/sites"] }),
      routeTree: appRouter.routeTree,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      );
      await macrotask();
    });

    return router;
  };

  const tab = (label: RegExp) => {
    const group = container.querySelector(
      '[role="group"][aria-label="公開範囲で絞り込む"]'
    );

    const button = [...(group?.querySelectorAll("button") ?? [])].find(
      (candidate) => label.test(candidate.textContent)
    );

    if (button === undefined) {
      throw new Error(`タブが無い: ${String(label)}`);
    }

    return button;
  };

  const rows = () =>
    [...container.querySelectorAll("tbody tr")].map(
      (row) => row.querySelector("td")?.textContent ?? ""
    );

  beforeEach(async () => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    await signIn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("タブを押すと 1 回だけ遷移して行を絞る", async () => {
    const router = await mount();
    const navigate = vi.spyOn(router, "navigate");

    await click(tab(/^招待のみ/u));

    expect(navigate).toHaveBeenCalledOnce();
    expect({ ...router.state.location.search }).toStrictEqual({
      visibility: "invited",
    });
    expect(rows()).toStrictEqual([
      expect.stringContaining("landing.example.test"),
    ]);
  });

  it("タブを切り替えても戻るボタンに絞り込みの履歴を積まない", async () => {
    const router = await mount();

    expect(rows()).toHaveLength(SITES.length);

    const navigate = vi.spyOn(router, "navigate");
    const entries = router.history.length;

    await click(tab(/^招待のみ/u));
    await click(tab(/^非公開/u));
    await click(tab(/^すべて/u));

    expect(navigate).toHaveBeenCalledTimes(3);
    expect(router.history).toHaveLength(entries);
    expect(rows()).toHaveLength(SITES.length);
  });

  it("選ばれているタブをもう一度押しても遷移しない", async () => {
    const router = await mount();

    await click(tab(/^公開/u));

    const navigate = vi.spyOn(router, "navigate");

    await click(tab(/^公開/u));

    expect(navigate).not.toHaveBeenCalled();
    expect({ ...router.state.location.search }).toStrictEqual({
      visibility: "public",
    });
    expect(tab(/^公開/u).getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toHaveLength(2);
  });
});
