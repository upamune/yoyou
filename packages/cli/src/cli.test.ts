import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import type { AdminAction } from "./admin-commands.ts";
import { parseCommand } from "./cli.ts";

const parse = async (argv: readonly string[]) =>
  await Effect.runPromise(parseCommand(argv));

const parseError = async (argv: readonly string[]) =>
  await Effect.runPromise(Effect.flip(parseCommand(argv)));

const messageOf = async (argv: readonly string[]) => {
  const error = await parseError(argv);

  return error.message;
};

describe(parseCommand, () => {
  it("引数なし・--help は help", async () => {
    await expect(parse([])).resolves.toStrictEqual({ kind: "help" });
    await expect(parse(["deploy", "--help"])).resolves.toStrictEqual({
      kind: "help",
    });
  });

  it("--version", async () => {
    await expect(parse(["-v"])).resolves.toStrictEqual({ kind: "version" });
  });

  it("deploy の既定はカレントディレクトリ・サイト名はフォルダ名・公開する", async () => {
    await expect(parse(["deploy"])).resolves.toStrictEqual({
      activate: true,
      api: undefined,
      directory: ".",
      json: false,
      kind: "deploy",
      site: undefined,
      yes: false,
    });
  });

  it("deploy はフォルダとサイト名を位置引数でも --site でも受ける", async () => {
    await expect(parse(["deploy", "site", "lunch"])).resolves.toMatchObject({
      directory: "site",
      site: "lunch",
    });
    await expect(
      parse(["deploy", "site", "--site", "lunch", "--no-activate", "--json"])
    ).resolves.toMatchObject({
      activate: false,
      directory: "site",
      json: true,
      site: "lunch",
    });
  });

  it("init / login / whoami / mcp", async () => {
    await expect(parse(["init", "--force"])).resolves.toStrictEqual({
      directory: ".",
      force: true,
      kind: "init",
    });
    await expect(
      parse(["login", "--api", "https://api.example.com"])
    ).resolves.toStrictEqual({ api: "https://api.example.com", kind: "login" });
    await expect(parse(["whoami"])).resolves.toMatchObject({ kind: "whoami" });
    await expect(parse(["mcp"])).resolves.toStrictEqual({ kind: "mcp" });
  });

  it("未知のコマンド・未知のオプション・余分な引数は UsageError", async () => {
    await expect(parseError(["frobnicate"])).resolves.toMatchObject({
      _tag: "UsageError",
    });
    await expect(parseError(["deploy", "--token", "x"])).resolves.toMatchObject(
      { _tag: "UsageError" }
    );
    await expect(parseError(["deploy", "a", "b", "c"])).resolves.toMatchObject({
      _tag: "UsageError",
    });
  });
});

const admin = (action: AdminAction, api?: string, json = false) => ({
  action,
  api,
  json,
  kind: "admin",
});

describe("管理コマンドの解釈", () => {
  it("rollback は revision を省略できる", async () => {
    await expect(parse(["rollback", "lunch"])).resolves.toStrictEqual(
      admin({ kind: "rollback", revision: undefined, site: "lunch" })
    );
    await expect(
      parse(["rollback", "lunch", "3", "--json", "--api", "http://localhost:1"])
    ).resolves.toStrictEqual(
      admin(
        { kind: "rollback", revision: 3, site: "lunch" },
        "http://localhost:1",
        true
      )
    );
  });

  it("sites は list が既定", async () => {
    await expect(parse(["sites"])).resolves.toStrictEqual(
      admin({ kind: "sites.list" })
    );
    await expect(parse(["sites", "list"])).resolves.toStrictEqual(
      admin({ kind: "sites.list" })
    );
    await expect(parse(["sites", "show", "lunch"])).resolves.toStrictEqual(
      admin({ kind: "sites.show", site: "lunch" })
    );
    await expect(
      parse(["sites", "create", "lunch", "--visibility", "public"])
    ).resolves.toStrictEqual(
      admin({ kind: "sites.create", site: "lunch", visibility: "public" })
    );
  });

  it("sites delete は --yes が必須", async () => {
    await expect(messageOf(["sites", "delete", "lunch"])).resolves.toContain(
      "--yes"
    );
    await expect(
      parse(["sites", "delete", "lunch", "-y"])
    ).resolves.toStrictEqual(admin({ kind: "sites.delete", site: "lunch" }));
  });

  it("visibility set / clear", async () => {
    await expect(
      parse(["visibility", "set", "lunch", "invited"])
    ).resolves.toStrictEqual(
      admin({
        kind: "visibility.set",
        path: undefined,
        site: "lunch",
        visibility: "invited",
      })
    );
    await expect(
      parse(["visibility", "set", "lunch", "private", "--path", "/a/"])
    ).resolves.toMatchObject({ action: { path: "/a/" } });
    await expect(
      parse(["visibility", "clear", "lunch", "--path", "/a/"])
    ).resolves.toStrictEqual(
      admin({ kind: "visibility.clear", path: "/a/", site: "lunch" })
    );
  });

  it("visibility の不正な入力は UsageError", async () => {
    await expect(
      messageOf(["visibility", "clear", "lunch"])
    ).resolves.toContain("--path");
    await expect(
      parseError(["visibility", "set", "lunch", "secret"])
    ).resolves.toMatchObject({ _tag: "UsageError" });
    await expect(
      parseError(["visibility", "set", "lunch", "public", "--path", "a"])
    ).resolves.toMatchObject({ _tag: "UsageError" });
  });

  it("invites の既定ロールは viewer。不正なロール・メールは UsageError", async () => {
    await expect(
      parse(["invites", "add", "lunch", "a@example.com"])
    ).resolves.toStrictEqual(
      admin({
        email: "a@example.com",
        kind: "invites.add",
        path: undefined,
        role: "viewer",
        site: "lunch",
      })
    );
    await expect(
      parse(["invites", "add", "lunch", "a@example.com", "--role", "editor"])
    ).resolves.toMatchObject({ action: { role: "editor" } });
    await expect(
      parseError([
        "invites",
        "add",
        "lunch",
        "a@example.com",
        "--role",
        "owner",
      ])
    ).resolves.toMatchObject({ _tag: "UsageError" });
    await expect(
      parseError(["invites", "remove", "lunch", "not-an-email"])
    ).resolves.toMatchObject({ _tag: "UsageError" });
    await expect(parse(["invites", "list", "lunch"])).resolves.toMatchObject({
      action: { kind: "invites.list" },
    });
  });

  it("invites の --path は add / remove で受け、/ で始まらなければ UsageError", async () => {
    await expect(
      parse(["invites", "add", "lunch", "a@example.com", "--path", "/docs/"])
    ).resolves.toMatchObject({
      action: { kind: "invites.add", path: "/docs/", role: "viewer" },
    });
    await expect(
      parse(["invites", "remove", "lunch", "a@example.com", "--path", "/docs/"])
    ).resolves.toMatchObject({
      action: { kind: "invites.remove", path: "/docs/" },
    });
    await expect(
      parse(["invites", "remove", "lunch", "a@example.com"])
    ).resolves.toMatchObject({ action: { path: undefined } });
    await expect(
      parseError(["invites", "add", "lunch", "a@example.com", "--path", "docs"])
    ).resolves.toMatchObject({ _tag: "UsageError" });
  });

  it("links create の既定は viewer・サイト全体・期限と回数は未指定", async () => {
    await expect(parse(["links", "create", "lunch"])).resolves.toStrictEqual(
      admin({
        expiresAt: undefined,
        kind: "links.create",
        maxUses: undefined,
        path: undefined,
        role: "viewer",
        site: "lunch",
      })
    );
    await expect(
      parse([
        "links",
        "create",
        "lunch",
        "--role",
        "editor",
        "--path",
        "/docs/",
        "--expires",
        "2027-01-01T00:00:00Z",
        "--max-uses",
        "5",
      ])
    ).resolves.toMatchObject({
      action: {
        expiresAt: "2027-01-01T00:00:00Z",
        maxUses: 5,
        path: "/docs/",
        role: "editor",
      },
    });
  });

  it("links create の --expires は 7d / 24h を ISO に直す", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));

    try {
      await expect(
        parse(["links", "create", "lunch", "--expires", "7d"])
      ).resolves.toMatchObject({
        action: { expiresAt: "2026-06-08T00:00:00.000Z" },
      });
      await expect(
        parse(["links", "create", "lunch", "--expires", "24h"])
      ).resolves.toMatchObject({
        action: { expiresAt: "2026-06-02T00:00:00.000Z" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("links create の不正な入力は UsageError", async () => {
    const cases = [
      ["links", "create", "lunch", "--role", "owner"],
      ["links", "create", "lunch", "--path", "docs"],
      ["links", "create", "lunch", "--max-uses", "0"],
      ["links", "create", "lunch", "--max-uses", "1001"],
      ["links", "create", "lunch", "--max-uses", "1.5"],
      ["links", "create", "lunch", "--expires", "soon"],
      ["links", "create", "lunch", "--expires", "0d"],
      ["links", "create"],
      ["links", "bogus", "lunch"],
    ];

    const errors = await Promise.all(cases.map(parseError));

    for (const error of errors) {
      expect(error).toMatchObject({ _tag: "UsageError" });
    }
  });

  it("links list / revoke。ID の形が違えば UsageError", async () => {
    await expect(parse(["links", "list", "lunch"])).resolves.toStrictEqual(
      admin({ kind: "links.list", site: "lunch" })
    );
    await expect(
      parse(["links", "revoke", "lunch", "lnk_0123456789abcdef"])
    ).resolves.toStrictEqual(
      admin({
        id: "lnk_0123456789abcdef",
        kind: "links.revoke",
        site: "lunch",
      })
    );
    await expect(
      parseError(["links", "revoke", "lunch", "lnk_xyz"])
    ).resolves.toMatchObject({ _tag: "UsageError" });
    await expect(
      parseError(["links", "revoke", "lunch"])
    ).resolves.toMatchObject({ _tag: "UsageError" });
  });

  it("tokens issue は --scope と --namespace が必須（複数指定可）", async () => {
    await expect(
      parse([
        "tokens",
        "issue",
        "ci",
        "--scope",
        "deploy",
        "--scope",
        "share",
        "--namespace",
        "ci-*",
        "--owner-email",
        "a@example.com",
        "--expires-at",
        "2099-01-01T00:00:00Z",
      ])
    ).resolves.toStrictEqual(
      admin({
        expiresAt: "2099-01-01T00:00:00Z",
        kind: "tokens.issue",
        name: "ci",
        namespaces: ["ci-*"],
        ownerEmail: "a@example.com",
        scopes: ["deploy", "share"],
      })
    );
  });

  it("tokens issue の --scope・--namespace・--expires-at の不正は UsageError", async () => {
    await expect(
      messageOf(["tokens", "issue", "ci", "--namespace", "x"])
    ).resolves.toContain("--scope");
    await expect(
      messageOf(["tokens", "issue", "ci", "--scope", "deploy"])
    ).resolves.toContain("--namespace");
    await expect(
      parseError([
        "tokens",
        "issue",
        "ci",
        "--scope",
        "root",
        "--namespace",
        "x",
      ])
    ).resolves.toMatchObject({ _tag: "UsageError" });
    await expect(
      parseError([
        "tokens",
        "issue",
        "ci",
        "--scope",
        "deploy",
        "--namespace",
        "x",
        "--expires-at",
        "tomorrow",
      ])
    ).resolves.toMatchObject({ _tag: "UsageError" });
  });

  it("tokens list / revoke、audit", async () => {
    await expect(parse(["tokens", "list"])).resolves.toMatchObject({
      action: { kind: "tokens.list" },
    });
    await expect(parse(["tokens", "revoke", "tok_1"])).resolves.toMatchObject({
      action: { id: "tok_1", kind: "tokens.revoke" },
    });
    await expect(parse(["audit"])).resolves.toStrictEqual(
      admin({ kind: "audit", limit: undefined, site: undefined })
    );
    await expect(
      parse(["audit", "--site", "lunch", "--limit", "50"])
    ).resolves.toMatchObject({ action: { limit: 50, site: "lunch" } });
  });

  it("数値・サイト名・サブコマンドの不正は UsageError", async () => {
    const cases = [
      ["rollback", "lunch", "0"],
      ["rollback", "lunch", "1.5"],
      ["rollback", "lunch", "abc"],
      ["audit", "--limit", "0"],
      ["audit", "--limit", "501"],
      ["audit", "--site", "Bad_Name"],
      ["sites", "show", "API"],
      ["sites", "show"],
      ["sites", "frobnicate"],
      ["sites", "list", "extra"],
      ["tokens"],
      ["rollback"],
    ];

    const errors = await Promise.all(cases.map(parseError));

    for (const error of errors) {
      expect(error._tag).toBe("UsageError");
    }
  });
});

describe("コマンドごとに使えるオプションだけを受ける", () => {
  it("使えないオプションは UsageError（既存のコマンドも含む）", async () => {
    const cases = [
      ["deploy", "--role", "viewer"],
      ["deploy", "--force"],
      ["init", "--json"],
      ["login", "--yes"],
      ["whoami", "--site", "x"],
      ["mcp", "--api", "http://localhost:1"],
      ["rollback", "lunch", "--yes"],
      ["sites", "list", "--visibility", "public"],
      ["sites", "show", "lunch", "--path", "/"],
      ["invites", "list", "lunch", "--role", "editor"],
      ["invites", "list", "lunch", "--path", "/a/"],
      ["links", "list", "lunch", "--role", "editor"],
      ["links", "revoke", "lunch", "lnk_0123456789abcdef", "--expires", "7d"],
      ["tokens", "list", "--scope", "admin"],
      ["audit", "--namespace", "x"],
    ];

    const messages = await Promise.all(cases.map(messageOf));

    for (const message of messages) {
      expect(message).toContain("使えません");
    }
  });

  it("使えるオプションは通る。--help / --version はどのコマンドでも効く", async () => {
    await expect(
      parse(["deploy", "-y", "--no-activate"])
    ).resolves.toMatchObject({
      activate: false,
      yes: true,
    });
    await expect(parse(["tokens", "list", "--help"])).resolves.toStrictEqual({
      kind: "help",
    });
  });
});
