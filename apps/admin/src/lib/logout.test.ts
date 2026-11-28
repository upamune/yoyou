import { describe, expect, it, vi } from "vitest";

import { dispatchTokenRevoke } from "../routes/tokens.tsx";
import { AccessExpired } from "./api/access-expired.ts";
import { makeApi } from "./api/api.ts";
import { runApi } from "./api/client.ts";
import type { Fetch } from "./api/client.ts";
import type { Token } from "./api/schema.ts";
import { makeSessionStore } from "./api/session.ts";
import { makeLogout } from "./logout.ts";

const NOW = Date.parse("2026-11-16T00:00:00.000Z");

const makeToken = (id: string, kind: "api" | "session"): Token => ({
  createdAt: "2026-11-16T00:00:00.000Z",
  expiresAt: "2026-11-16T00:15:00.000Z",
  id,
  kind,
  lastUsedAt: null,
  name: `session:${id}`,
  namespaces: ["*"],
  ownerEmail: "owner@example.test",
  revokedAt: null,
  scopes: ["admin"],
});

describe("現在の管理セッションの失効とログアウト", () => {
  it("現在のセッション行の失効は遅延失効に回さず、セッション破棄と Access ログアウトへ進み再交換しない", async () => {
    const calls: { readonly method: string; readonly url: string }[] = [];

    const fetcher: Fetch = async (url, init) => {
      calls.push({ method: init.method ?? "GET", url });

      if (init.method === "POST" && url === "/api/v1/session") {
        return await Promise.resolve(
          Response.json(
            {
              admin: true,
              email: "owner@example.test",
              expiresAt: new Date(NOW + 15 * 60 * 1000).toISOString(),
              id: "ses_current",
              namespaces: ["*"],
              scopes: ["admin"],
              token: "tok_current",
            },
            { status: 201 }
          )
        );
      }

      if (init.method === "DELETE" && url === "/api/v1/session") {
        return await Promise.resolve(Response.json({ ok: true }));
      }

      throw new Error(`想定外の呼び出し: ${init.method ?? "GET"} ${url}`);
    };

    const store = makeSessionStore(fetcher, () => NOW);
    const api = makeApi(fetcher, store);
    const flush = vi.fn<() => void>();
    const navigate = vi.fn<(url: string) => void>();

    const revokeOther =
      vi.fn<(token: Token, kind: "api" | "session") => void>();

    const performLogout = makeLogout({ flush, navigate, session: store });

    const current = await runApi(store.ensure);
    let logoutPromise: Promise<void> | undefined;

    const action = dispatchTokenRevoke({
      kind: "session",
      logoutCurrent: () => {
        logoutPromise = performLogout();
      },
      revokeOther,
      selfId: current.id,
      token: makeToken("ses_current", "session"),
    });

    await logoutPromise;

    // ログアウト後にクエリ再取得が走っても新しいセッションを自動交換しない。
    await expect(runApi(api.tokens("session"))).rejects.toBeInstanceOf(
      AccessExpired
    );
    expect({
      action,
      calls,
      current: store.current(),
      flushed: flush.mock.calls.length,
      navigatedTo: navigate.mock.calls[0]?.[0],
      revokedOther: revokeOther.mock.calls.length,
    }).toStrictEqual({
      action: "logout",
      calls: [
        { method: "POST", url: "/api/v1/session" },
        { method: "DELETE", url: "/api/v1/session" },
      ],
      current: null,
      flushed: 1,
      navigatedTo: "/cdn-cgi/access/logout",
      revokedOther: 0,
    });
  });

  it("別のセッションや API トークンの失効は従来どおり失効ミューテーションへ渡す", () => {
    const logoutCurrent = vi.fn<() => void>();

    const revokeOther =
      vi.fn<(token: Token, kind: "api" | "session") => void>();

    const other = makeToken("ses_other", "session");

    const action = dispatchTokenRevoke({
      kind: "session",
      logoutCurrent,
      revokeOther,
      selfId: "ses_current",
      token: other,
    });

    expect(action).toBe("revoke");
    expect(logoutCurrent).not.toHaveBeenCalled();
    expect(revokeOther).toHaveBeenCalledWith(other, "session");
  });

  it("ログアウトを重ねて呼んでも 1 回にまとめる", async () => {
    const calls: string[] = [];

    const fetcher: Fetch = async (url, init) => {
      calls.push(`${init.method ?? "GET"} ${url}`);

      return await Promise.resolve(Response.json({ ok: true }));
    };

    const store = makeSessionStore(fetcher, () => NOW);
    const flush = vi.fn<() => void>();
    const navigate = vi.fn<(url: string) => void>();
    const performLogout = makeLogout({ flush, navigate, session: store });

    await Promise.all([performLogout(), performLogout()]);

    expect(flush).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledOnce();
    expect(calls).toStrictEqual([]);
  });
});
