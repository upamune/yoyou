import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeClient } from "./api.ts";

interface Call {
  readonly url: string;
  readonly method: string | undefined;
  readonly body: string | undefined;
}

/** fetch を差し替えて、送ったリクエストを記録する。応答は呼ぶたびに先頭から消費する。 */
const stubFetch = (...responses: readonly string[]) => {
  const calls: Call[] = [];
  const queue = [...responses];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const text = await new Response(init.body).text();

      calls.push({
        body: text === "" ? undefined : text,
        method: init.method,
        url,
      });

      return await Promise.resolve(new Response(queue.shift() ?? "{}"));
    })
  );

  return calls;
};

const client = makeClient({ apiUrl: "http://localhost:8787", token: "tok" });

const BASE = "http://localhost:8787/v1/sites/lunch";

describe("招待・招待リンクの API クライアント", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("putInvitation は path を本文に載せる", async () => {
    const calls = stubFetch();

    await Effect.runPromise(
      client.putInvitation("lunch", {
        email: "a@example.com",
        path: "/docs/",
        role: "viewer",
      })
    );

    expect(calls).toStrictEqual([
      {
        body: JSON.stringify({
          email: "a@example.com",
          path: "/docs/",
          role: "viewer",
        }),
        method: "PUT",
        url: `${BASE}/invitations`,
      },
    ]);
  });

  it("removeInvitation は path があるときだけ ?path= を付ける（URL エンコード）", async () => {
    const calls = stubFetch();

    await Effect.runPromise(client.removeInvitation("lunch", "a@example.com"));
    await Effect.runPromise(
      client.removeInvitation("lunch", "a@example.com", "/my docs/")
    );

    expect(calls.map((call) => call.url)).toStrictEqual([
      `${BASE}/invitations/a%40example.com`,
      `${BASE}/invitations/a%40example.com?path=%2Fmy+docs%2F`,
    ]);
    expect(calls.map((call) => call.method)).toStrictEqual([
      "DELETE",
      "DELETE",
    ]);
  });

  it("listInvitations は GET /invitations", async () => {
    const calls = stubFetch("[]");

    await Effect.runPromise(client.listInvitations("lunch"));

    expect(calls[0]).toMatchObject({
      method: "GET",
      url: `${BASE}/invitations`,
    });
  });

  it("招待リンクの作成・一覧・失効", async () => {
    const calls = stubFetch("{}", "[]", "{}");

    await Effect.runPromise(
      client.createInviteLink("lunch", {
        expiresAt: "2027-01-01T00:00:00.000Z",
        maxUses: 2,
        role: "editor",
      })
    );
    await Effect.runPromise(client.listInviteLinks("lunch"));
    await Effect.runPromise(
      client.revokeInviteLink("lunch", "lnk_0123456789abcdef")
    );

    expect(calls).toStrictEqual([
      {
        body: JSON.stringify({
          expiresAt: "2027-01-01T00:00:00.000Z",
          maxUses: 2,
          role: "editor",
        }),
        method: "POST",
        url: `${BASE}/invite-links`,
      },
      { body: undefined, method: "GET", url: `${BASE}/invite-links` },
      {
        body: undefined,
        method: "DELETE",
        url: `${BASE}/invite-links/lnk_0123456789abcdef`,
      },
    ]);
  });
});
