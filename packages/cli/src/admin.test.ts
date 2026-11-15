import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseAdmin } from "./admin-commands.ts";
import { runAdmin } from "./admin.ts";
import { parse } from "./args.ts";

const run = async (argv: readonly string[], response: string) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => await Promise.resolve(new Response(response)))
  );

  const out: string[] = [];
  const err: string[] = [];
  const parsed = await Effect.runPromise(parse(argv));
  const [name = "", ...rest] = parsed.positionals;
  const command = await Effect.runPromise(parseAdmin(name, rest, parsed));

  await Effect.runPromise(
    runAdmin(
      {
        env: { YOYOU_API_URL: "http://localhost:8787", YOYOU_TOKEN: "tok" },
        err: (text) => {
          err.push(text);
        },
        out: (text) => {
          out.push(text);
        },
      },
      command
    )
  );

  return { err: err.join(""), out: out.join("") };
};

const created = {
  createdAt: "2026-01-01T00:00:00Z",
  expiresAt: "2026-01-08T00:00:00Z",
  id: "lnk_0123456789abcdef",
  maxUses: 1,
  path: null,
  role: "viewer",
  site: "lunch",
  token: "secret-token",
  url: "https://lunch.example.test/_yoyou/join/secret-token",
  useCount: 0,
};

describe("links", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("create は URL だけを標準出力の 1 行に出し、説明は標準エラーに出す", async () => {
    const result = await run(
      ["links", "create", "lunch"],
      JSON.stringify(created)
    );

    expect(result.out).toBe(`${created.url}\n`);
    expect(result.err).toContain("lnk_0123456789abcdef");
    expect(result.err).toContain("（サイト全体）");
    expect(result.err).not.toContain("secret-token");
  });

  it("create --json は応答をそのまま出す", async () => {
    const result = await run(
      ["links", "create", "lunch", "--json"],
      JSON.stringify(created)
    );

    expect(JSON.parse(result.out)).toStrictEqual(created);
  });

  it("list は表、空なら標準エラー", async () => {
    const link = { ...created, createdBy: null, revokedAt: null };

    const listed = await run(
      ["links", "list", "lunch"],
      JSON.stringify([{ ...link, status: "active", useCount: 0 }])
    );

    expect(listed.out).toMatch(/lnk_0123456789abcdef.*0\/1.*有効/u);

    const empty = await run(["links", "list", "lunch"], "[]");

    expect(empty.out).toBe("");
    expect(empty.err).toContain("招待リンクはありません");
  });

  it("revoke は ID を標準出力に出す", async () => {
    const result = await run(
      ["links", "revoke", "lunch", "lnk_0123456789abcdef"],
      '{"ok":true}'
    );

    expect(result.out).toBe("lnk_0123456789abcdef\n");
  });
});

describe("invites list", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("パス列つきの表と、--json は配列そのまま", async () => {
    const rows = [
      {
        createdAt: "2026-01-01T00:00:00Z",
        email: "a@example.com",
        path: "/docs/",
        role: "viewer",
      },
    ];

    const table = await run(["invites", "list", "lunch"], JSON.stringify(rows));

    expect(table.out).toMatch(/a@example\.com\s+viewer\s+\/docs\//u);

    const json = await run(
      ["invites", "list", "lunch", "--json"],
      JSON.stringify(rows)
    );

    expect(JSON.parse(json.out)).toStrictEqual(rows);
  });
});
