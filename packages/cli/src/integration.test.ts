// McpTest（effect/ai）は unstable 扱いの API。
// @effect-diagnostics unstableApiUsage:off
/**
 * ローカルで立ち上げた管理 API Worker（wrangler dev と同じ仕組み）を相手に、
 * CLI と MCP サーバーを HTTP 越しに動かす結合テスト。
 */
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Effect, Schema } from "effect";
import { McpTest } from "effect/ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { makeClient } from "./api.ts";
import { main } from "./cli.ts";
import type { Io } from "./cli.ts";
import { clientFromEnv, PROTOCOLS, registrations } from "./mcp.ts";
import type { ToolDeps } from "./mcp.ts";
import { LOCAL_BASE_DOMAIN, startLocalApi } from "./testing/local-api.ts";
import type { LocalApi } from "./testing/local-api.ts";

// 起動（バンドルと workerd の立ち上げ）に数秒かかる。
const STARTUP_TIMEOUT = 60_000;

const siteUrl = (site: string) => `https://${site}.${LOCAL_BASE_DOMAIN}/`;

interface Captured {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

type ToolCall = Parameters<McpTest.Client["callTool"]>[0];

type ToolArguments = ToolCall["arguments"];

const Issued = Schema.Struct({ id: Schema.String, token: Schema.String });

const RollbackJson = Schema.fromJsonString(
  Schema.Struct({
    previous: Schema.NullOr(Schema.Int),
    revision: Schema.Int,
    site: Schema.String,
  })
);

const NamesJson = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String }))
);

const ActionsJson = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ action: Schema.String }))
);

const IssuedJson = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    scopes: Schema.Array(Schema.String),
    token: Schema.String,
  })
);

const lines = (text: string) => text.split("\n").filter((line) => line !== "");

const DeployJson = Schema.fromJsonString(
  Schema.Struct({
    active: Schema.Boolean,
    fileCount: Schema.Int,
    previewUrl: Schema.String,
    revision: Schema.Int,
    site: Schema.String,
    totalBytes: Schema.Int,
    url: Schema.String,
  })
);

/** ファイルの権限（下 3 桁の 8 進数）。 */
const permissions = async (file: string): Promise<string> => {
  const info = await stat(file);

  return info.mode.toString(8).slice(-3);
};

/** MCP のクライアントを繋いでツールを順に呼ぶ（JSON-RPC の符号化を含めて通す）。 */
const callTools = async (deps: ToolDeps, calls: readonly ToolCall[]) =>
  await Effect.runPromise(
    Effect.gen(function* run() {
      const client = yield* McpTest.makeClient(registrations(deps), {
        protocols: PROTOCOLS,
      });

      return yield* Effect.forEach(calls, (call) => client.callTool(call));
    }).pipe(Effect.scoped)
  );

describe("ローカルの管理 API を相手にした結合テスト", () => {
  let api: LocalApi;
  let workspace: string;

  beforeAll(async () => {
    api = await startLocalApi();
    workspace = await mkdtemp(path.join(tmpdir(), "yoyou-workspace-"));
  }, STARTUP_TIMEOUT);

  afterAll(async () => {
    await api.dispose();
    await rm(workspace, { force: true, recursive: true });
  });

  const write = async (file: string, content: string) => {
    const target = path.join(workspace, file);

    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  };

  /** CLI を 1 回動かす。既定では設定ファイルを使わず、環境変数で接続先とトークンを渡す。 */
  const cli = async (
    argv: readonly string[],
    env: Readonly<Record<string, string>> = {},
    readSecret?: Io["readSecret"]
  ): Promise<Captured> => {
    let out = "";
    let err = "";

    const io: Io = {
      cwd: workspace,
      env: {
        YOYOU_API_URL: api.url,
        YOYOU_CONFIG: path.join(workspace, "no-config.json"),
        YOYOU_TOKEN: api.adminToken,
        ...env,
      },
      err: (text) => {
        err += text;
      },
      out: (text) => {
        out += text;
      },
      readSecret,
    };

    const code = await main(argv, io);

    return { code, err, out };
  };

  const admin = () => makeClient({ apiUrl: api.url, token: api.adminToken });

  const issueToken = async (namespaces: readonly string[]) =>
    Schema.decodeUnknownSync(Issued)(
      await Effect.runPromise(
        admin().issueToken({ name: "agent", namespaces, scopes: ["deploy"] })
      )
    );

  const configFile = () => path.join(workspace, "config", "yoyou.json");

  const loginEnv = () => ({
    YOYOU_API_URL: "",
    YOYOU_CONFIG: configFile(),
    YOYOU_TOKEN: "",
  });

  const deps = (token = api.adminToken): ToolDeps => ({
    client: Effect.succeed(makeClient({ apiUrl: api.url, token })),
    workspace,
  });

  const callTool = async (
    name: string,
    args: ToolArguments = {},
    token: string = api.adminToken
  ) => {
    const [result] = await callTools(deps(token), [{ arguments: args, name }]);

    if (result === undefined) {
      throw new Error(`${name} の結果がありません`);
    }

    return result;
  };

  describe("yoyou deploy", () => {
    it("フォルダをデプロイして URL を標準出力に、経過を標準エラーに出す", async () => {
      await write("lunch/index.html", "<h1>lunch</h1>");
      await write("lunch/app.js", "console.log(1)");
      await write("lunch/.env", "SECRET=do-not-upload");

      const result = await cli(["deploy", "lunch"]);

      expect(result).toMatchObject({ code: 0, out: `${siteUrl("lunch")}\n` });
      expect(result.err).toMatch(
        /lunch にデプロイします（2 ファイル[^\n]*\n送らないもの: \.env\n/u
      );
    });

    it("デプロイしたリビジョンが現行になり、.env は送られていない", async () => {
      const site = await Effect.runPromise(admin().getSite("lunch"));

      expect(site).toMatchObject({
        currentRevision: 1,
        revisions: [{ fileCount: 2, number: 1, status: "ready" }],
        visibility: "private",
      });
    });

    it("--no-activate はプレビューの URL を出し、現行を切り替えない", async () => {
      await write("lunch/index.html", "<h1>lunch v2</h1>");

      const result = await cli(["deploy", "lunch", "--no-activate"]);
      const site = await Effect.runPromise(admin().getSite("lunch"));

      expect(result).toMatchObject({
        code: 0,
        out: `${siteUrl("lunch")}rev/2/\n`,
      });
      expect(site).toMatchObject({ currentRevision: 1 });
    });

    it("--json は API の応答をそのまま出す。サイト名は位置引数で指定できる", async () => {
      await write("dist/index.html", "<p>board</p>");

      const result = await cli(["deploy", "dist", "team-board", "--json"]);

      expect(result.code).toBe(0);
      expect(Schema.decodeSync(DeployJson)(result.out)).toStrictEqual({
        active: true,
        fileCount: 1,
        previewUrl: `${siteUrl("team-board")}rev/1/`,
        revision: 1,
        site: "team-board",
        totalBytes: 12,
        url: siteUrl("team-board"),
      });
    });

    it("名前空間の外へのデプロイは 403 を伝え、トークンを出力に含めない", async () => {
      const issued = await issueToken(["agent-*"]);

      const result = await cli(["deploy", "lunch"], {
        YOYOU_TOKEN: issued.token,
      });

      expect(result).toMatchObject({ code: 1 });
      expect(result.err).toContain("HTTP 403");
      expect(`${result.out}${result.err}`).not.toContain(issued.token);
    });

    it("無効なトークンは 401 と設定し直し方を伝える", async () => {
      const token = "yoyou_invalid-token-for-test";
      const result = await cli(["deploy", "lunch"], { YOYOU_TOKEN: token });

      expect(result).toMatchObject({ code: 1 });
      expect(result.err).toContain("yoyou login");
      expect(result.err).not.toContain(token);
    });
  });

  describe("yoyou login / whoami", () => {
    it("トークンを確かめてから、本人だけが読める設定ファイルに保存する", async () => {
      const login = await cli(
        ["login", "--api", `${api.url}/`],
        loginEnv(),
        () => Effect.succeed(api.adminToken)
      );

      expect(login).toMatchObject({ code: 0 });
      expect(login.out).toContain("local-admin（admin）");
      expect(login.err).not.toContain(api.adminToken);
      await expect(permissions(configFile())).resolves.toBe("600");
      await expect(readFile(configFile(), "utf-8")).resolves.toBe(
        `${JSON.stringify({ apiUrl: api.url, token: api.adminToken }, null, 2)}\n`
      );
    });

    it("保存した設定で接続でき、whoami はトークンの値を出さない", async () => {
      const whoami = await cli(["whoami"], loginEnv());

      expect(whoami).toMatchObject({ code: 0 });
      expect(whoami.out).toContain("トークン: local-admin");
      expect(whoami.out).not.toContain(api.adminToken);
    });

    it("API が受け付けないトークンは保存しない", async () => {
      const rejected = path.join(workspace, "config", "rejected.json");

      const login = await cli(
        ["login", "--api", api.url],
        { YOYOU_CONFIG: rejected },
        () => Effect.succeed("yoyou_rejected-token-for-test")
      );

      expect(login).toMatchObject({ code: 1 });
      await expect(stat(rejected)).rejects.toThrow("ENOENT");
    });
  });

  describe("管理コマンド", () => {
    it("sites create は URL を標準出力に出す", async () => {
      const created = await cli(["sites", "create", "adm"]);

      expect(created).toMatchObject({ code: 0, out: `${siteUrl("adm")}\n` });
      expect(created.err).toContain("private");
    });

    it("不正な公開範囲は API に送らず断る", async () => {
      const invalid = await cli([
        "sites",
        "create",
        "adm2",
        "--visibility",
        "x",
      ]);

      expect(invalid.code).toBe(1);
      expect(invalid.err).toContain("公開範囲");
    });

    it("sites は書けるサイトを表にする", async () => {
      const table = await cli(["sites"]);

      expect(table.code).toBe(0);
      expect(lines(table.out)[0]).toContain("サイト");
      expect(table.out).toContain(siteUrl("adm"));
    });

    it("sites list --json は配列をそのまま出す", async () => {
      const json = await cli(["sites", "list", "--json"]);

      expect(Schema.decodeSync(NamesJson)(json.out)).toContainEqual({
        name: "adm",
      });
    });

    it("書けるサイトが無ければ、空だと stderr で伝える", async () => {
      const issued = await issueToken(["nothing-*"]);
      const result = await cli(["sites"], { YOYOU_TOKEN: issued.token });

      expect(result).toMatchObject({ code: 0, out: "" });
      expect(result.err).toContain("サイトはありません");
    });

    it("deploy のあと rollback で現行を付け替え、公開中の URL を出す", async () => {
      await write("adm/index.html", "<h1>v1</h1>");
      await cli(["deploy", "adm"]);
      await write("adm/index.html", "<h1>v2</h1>");
      await cli(["deploy", "adm"]);

      const back = await cli(["rollback", "adm"]);

      expect(back).toMatchObject({ code: 0, out: `${siteUrl("adm")}\n` });
      expect(back.err).toContain("リビジョン 1");
    });

    it("rollback はリビジョンを指定して未公開の版を公開でき、--json は応答をそのまま出す", async () => {
      await write("adm/index.html", "<h1>v3</h1>");
      await cli(["deploy", "adm", "--no-activate"]);

      const forward = await cli(["rollback", "adm", "3", "--json"]);

      expect(Schema.decodeSync(RollbackJson)(forward.out)).toStrictEqual({
        previous: 1,
        revision: 3,
        site: "adm",
      });
    });

    it("存在しないリビジョンは 404 で失敗する", async () => {
      const missing = await cli(["rollback", "adm", "99"]);

      expect(missing.code).toBe(1);
      expect(missing.err).toContain("HTTP 404");
    });

    it("sites show は詳細（リビジョン・パス規則・招待）を出す", async () => {
      const result = await cli(["sites", "show", "adm"]);

      expect(result.code).toBe(0);
      expect(result.out).toContain("サイト: adm");
      expect(result.out).toContain("現行リビジョン: 3");
      expect(result.out).toMatch(/3 \*\s+ready/u);
      expect(result.out).toContain("パス規則\n  なし");
    });

    it("sites schedule で終了だけ指定してから解除する", async () => {
      await cli(["sites", "create", "period"]);

      const end = "2027-01-01T00:00:00Z";
      await expect(
        cli(["sites", "schedule", "period", "--end", end])
      ).resolves.toMatchObject({ code: 0 });
      const scheduled = await cli(["sites", "show", "period"]);
      expect(scheduled.out).toContain(`公開期間: 制限なし 〜 ${end}`);
      await expect(cli(["sites", "schedule", "period"])).resolves.toMatchObject(
        {
          code: 0,
        }
      );
      const cleared = await cli(["sites", "show", "period"]);
      expect(cleared.out).toContain("公開期間: 制限なし 〜 制限なし");
    });

    it("visibility set でサイト全体とパス規則を変える", async () => {
      const site = await cli(["visibility", "set", "adm", "invited"]);

      expect(site).toMatchObject({ code: 0, out: "invited\n" });

      const rule = await cli([
        "visibility",
        "set",
        "adm",
        "public",
        "--path",
        "/open/",
      ]);

      expect(rule).toMatchObject({ code: 0, out: "public\n" });

      const shown = await cli(["sites", "show", "adm"]);

      expect(shown.out).toContain("公開範囲: invited");
      expect(shown.out).toMatch(/\/open\/\s+public/u);
    });

    it("visibility clear でパス規則を外す", async () => {
      const cleared = await cli([
        "visibility",
        "clear",
        "adm",
        "--path",
        "/open/",
      ]);

      const shown = await cli(["sites", "show", "adm"]);

      expect(cleared).toMatchObject({ code: 0, out: "/open/\n" });
      expect(shown.out).toContain("パス規則\n  なし");
    });

    it("invites add は既定で viewer、--role でロールを変える", async () => {
      const added = await cli(["invites", "add", "adm", "Alice@Example.com"]);

      expect(added).toMatchObject({
        code: 0,
        out: "alice@example.com viewer\n",
      });

      const changed = await cli([
        "invites",
        "add",
        "adm",
        "alice@example.com",
        "--role",
        "editor",
      ]);

      expect(changed.out).toBe("alice@example.com editor\n");
    });

    it("invites list / remove", async () => {
      const listed = await cli(["invites", "list", "adm"]);

      expect(listed.out).toMatch(/alice@example\.com\s+editor/u);

      const removed = await cli([
        "invites",
        "remove",
        "adm",
        "alice@example.com",
      ]);

      expect(removed).toMatchObject({ code: 0, out: "alice@example.com\n" });

      const empty = await cli(["invites", "list", "adm"]);

      expect(empty).toMatchObject({ code: 0, out: "" });
      expect(empty.err).toContain("招待はありません");
    });

    it("share スコープが無いトークンでは invites list が失敗する", async () => {
      const issued = await issueToken(["adm"]);

      const result = await cli(["invites", "list", "adm"], {
        YOYOU_TOKEN: issued.token,
      });

      expect(result.code).toBe(1);
      expect(result.err).toContain("HTTP 403");
    });

    // 以下の 2 つはサーバー側の招待リンク・パス招待の実装が前提。
    it("パス招待: 規則が無いと 404、規則を作れば add / list / remove できる", async () => {
      const missing = await cli([
        "invites",
        "add",
        "adm",
        "pat@example.com",
        "--path",
        "/docs/",
      ]);

      expect(missing.code).toBe(1);
      expect(missing.err).toContain("HTTP 404");

      await cli(["visibility", "set", "adm", "private", "--path", "/docs/"]);

      const added = await cli([
        "invites",
        "add",
        "adm",
        "pat@example.com",
        "--path",
        "/docs/",
      ]);

      expect(added).toMatchObject({ code: 0, out: "pat@example.com viewer\n" });

      const listed = await cli(["invites", "list", "adm"]);

      expect(listed.out).toMatch(/pat@example\.com\s+viewer\s+\/docs\//u);

      const removed = await cli([
        "invites",
        "remove",
        "adm",
        "pat@example.com",
        "--path",
        "/docs/",
      ]);

      expect(removed).toMatchObject({ code: 0, out: "pat@example.com\n" });

      await cli(["visibility", "clear", "adm", "--path", "/docs/"]);
    });

    it("links create / list / revoke", async () => {
      const created = await cli([
        "links",
        "create",
        "adm",
        "--role",
        "viewer",
        "--expires",
        "1d",
        "--max-uses",
        "3",
      ]);

      expect(created.code).toBe(0);
      expect(created.out).toMatch(/^https?:\/\/\S+\/_yoyou\/join\/\S+\n$/u);

      const listed = await cli(["links", "list", "adm"]);
      const id = /lnk_[0-9a-f]{16}/u.exec(listed.out)?.[0] ?? "";

      expect(listed.out).toMatch(/0\/3/u);

      const revoked = await cli(["links", "revoke", "adm", id]);

      expect(revoked).toMatchObject({ code: 0, out: `${id}\n` });

      const after = await cli(["links", "list", "adm"]);

      expect(after.out).toContain("失効");
    });

    describe("tokens", () => {
      let plain = "";
      let id = "";

      it("issue は平文を標準出力の 1 行だけに出し、説明は標準エラーに出す", async () => {
        const issued = await cli([
          "tokens",
          "issue",
          "ci",
          "--scope",
          "deploy",
          "--namespace",
          "ci-*",
          "--namespace",
          "docs",
          "--owner-email",
          "ci@example.com",
          "--expires-at",
          "2099-01-01T00:00:00Z",
        ]);

        plain = issued.out.trim();
        id = /tok_[0-9a-f]+/u.exec(issued.err)?.[0] ?? "";

        expect(issued.out).toMatch(/^yoyou_[A-Za-z0-9_-]+\n$/u);
        expect(issued.err).toContain("再表示できません");
        expect(issued.err).toContain("ci-*, docs");
        expect(issued.err).not.toContain(plain);
      });

      it("list は状態を出し、トークンの値は出さない", async () => {
        const list = await cli(["tokens", "list"]);

        expect(list.out).toMatch(/ci\s+有効\s+deploy\s+ci-\*,docs/u);
        expect(list.out).not.toContain(plain);
      });

      it("revoke で失効し、そのトークンでは入れなくなる", async () => {
        const revoked = await cli(["tokens", "revoke", id]);

        expect(revoked).toMatchObject({ code: 0, out: `${id}\n` });

        const list = await cli(["tokens", "list"]);
        const used = await cli(["whoami"], { YOYOU_TOKEN: plain });

        expect(list.out).toMatch(/ci\s+失効/u);
        expect(used.code).toBe(1);
        expect(used.err).not.toContain(plain);
      });

      it("issue --json は応答全体を出す", async () => {
        const json = await cli([
          "tokens",
          "issue",
          "j",
          "--scope",
          "share",
          "--namespace",
          "j",
          "--json",
        ]);

        const parsed = Schema.decodeSync(IssuedJson)(json.out);

        expect(parsed).toMatchObject({ name: "j", scopes: ["share"] });
        expect(parsed.token).toMatch(/^yoyou_/u);
      });

      it("--scope が無ければ API に送らず断る", async () => {
        const result = await cli(["tokens", "issue", "j", "--namespace", "j"]);

        expect(result.code).toBe(1);
        expect(result.err).toContain("--scope");
      });
    });

    it("admin でないトークンは tokens list で 403", async () => {
      const issued = await issueToken(["adm"]);

      const result = await cli(["tokens", "list"], {
        YOYOU_TOKEN: issued.token,
      });

      expect(result.code).toBe(1);
      expect(result.err).toContain("HTTP 403");
    });

    it("admin でないトークンは audit で 403", async () => {
      const issued = await issueToken(["adm"]);
      const result = await cli(["audit"], { YOYOU_TOKEN: issued.token });

      expect(result.code).toBe(1);
      expect(result.err).toContain("HTTP 403");
    });

    it("audit はサイトで絞れる", async () => {
      const result = await cli(["audit", "--site", "adm"]);

      expect(result.out).toContain("revision.rollback");
      expect(result.out).toContain("site.visibility");
    });

    it("audit は件数で絞れ、--json は配列をそのまま出す", async () => {
      const one = await cli(["audit", "--site", "adm", "--limit", "1"]);
      const json = await cli(["audit", "--limit", "2", "--json"]);

      expect(lines(one.out)).toHaveLength(2);
      expect(Schema.decodeSync(ActionsJson)(json.out)).toHaveLength(2);
    });

    it("sites delete は --yes が無ければ削除しない", async () => {
      const refused = await cli(["sites", "delete", "adm"]);
      const shown = await cli(["sites", "show", "adm"]);

      expect(refused.code).toBe(1);
      expect(refused.err).toContain("--yes");
      expect(shown.code).toBe(0);
    });

    it("sites delete --yes は名前を空ける", async () => {
      const deleted = await cli(["sites", "delete", "adm", "--yes"]);
      const gone = await cli(["sites", "show", "adm"]);

      expect(deleted).toMatchObject({ code: 0, out: "adm\n" });
      expect(gone.code).toBe(1);
      expect(gone.err).toContain("HTTP 404");
    });
  });

  describe("MCP サーバー", () => {
    it("管理 API の主要な操作をツールとして公開する", async () => {
      const tools = await Effect.runPromise(
        Effect.gen(function* run() {
          const client = yield* McpTest.makeClient(
            registrations({ client: Effect.never, workspace }),
            { protocols: PROTOCOLS }
          );

          return yield* client.listTools();
        }).pipe(Effect.scoped)
      );

      expect(tools.tools.map((tool) => tool.name).toSorted()).toStrictEqual([
        "audit_log",
        "create_invite_link",
        "create_site",
        "delete_path_rule",
        "deploy",
        "get_site",
        "invite",
        "issue_token",
        "list_invite_links",
        "list_sites",
        "list_tokens",
        "revoke_invite_link",
        "revoke_token",
        "rollback",
        "set_path_rule",
        "set_publication",
        "set_visibility",
        "uninvite",
        "whoami",
      ]);
    });

    it("files でデプロイできる", async () => {
      const result = await callTool("deploy", {
        files: { "index.html": "<h1>vote</h1>", "style.css": "h1{}" },
        site: "vote",
      });

      expect(result).toMatchObject({
        isError: false,
        structuredContent: {
          fileCount: 2,
          revision: 1,
          url: siteUrl("vote"),
          warnings: [],
        },
      });
    });

    it("directory でデプロイでき、.env は送らない", async () => {
      await write("vote-site/index.html", "<h1>vote v2</h1>");
      await write("vote-site/.env", "SECRET=1");

      const result = await callTool("deploy", {
        directory: "vote-site",
        site: "vote",
      });

      expect(result.structuredContent).toMatchObject({
        fileCount: 1,
        revision: 2,
        skipped: [".env"],
      });
    });

    it("作業ディレクトリの外のフォルダはデプロイしない", async () => {
      const result = await callTool("deploy", {
        directory: "../",
        site: "leak",
      });

      expect(result.isError).toBeTruthy();
      expect(JSON.stringify(result.content)).toContain("プロジェクト");
    });

    it("作業ディレクトリの中から外を指すシンボリックリンクでも外には出さない", async () => {
      const outside = await mkdtemp(path.join(tmpdir(), "yoyou-outside-"));

      try {
        await writeFile(path.join(outside, "id_rsa"), "PRIVATE KEY");
        await symlink(outside, path.join(workspace, "keys"));

        const result = await callTool("deploy", {
          directory: "keys",
          site: "leak",
        });

        expect(result.isError).toBeTruthy();
        expect(JSON.stringify(result.content)).toContain("プロジェクト");
      } finally {
        await rm(outside, { force: true, recursive: true });
      }
    });

    it("プロジェクトのルート（index.html なし）はデプロイしない", async () => {
      await write("package.json", "{}");

      const result = await callTool("deploy", { directory: ".", site: "root" });

      expect(result.isError).toBeTruthy();
      expect(JSON.stringify(result.content)).toContain("プロジェクトのルート");
    });

    it("公開範囲・パス規則・招待を変え、サイトの詳細に反映される", async () => {
      const results = await callTools(deps(), [
        {
          arguments: { name: "share", visibility: "invited" },
          name: "create_site",
        },
        {
          arguments: { files: { "index.html": "share" }, site: "share" },
          name: "deploy",
        },
        {
          arguments: { path: "/admin/", site: "share", visibility: "private" },
          name: "set_path_rule",
        },
        {
          arguments: {
            email: "friend@example.test",
            role: "viewer",
            site: "share",
          },
          name: "invite",
        },
        {
          arguments: { site: "share", visibility: "public" },
          name: "set_visibility",
        },
        { arguments: { site: "share" }, name: "get_site" },
      ]);

      expect(results.map((result) => result.isError)).not.toContain(true);
      expect(results.at(-1)?.structuredContent).toMatchObject({
        invitations: [{ email: "friend@example.test", role: "viewer" }],
        pathRules: [{ pathPrefix: "/admin/", visibility: "private" }],
        visibility: "public",
      });
    });

    it("招待とパス規則を外せる", async () => {
      const results = await callTools(deps(), [
        {
          arguments: { email: "friend@example.test", site: "share" },
          name: "uninvite",
        },
        {
          arguments: { path: "/admin/", site: "share" },
          name: "delete_path_rule",
        },
        { arguments: { site: "share" }, name: "get_site" },
      ]);

      expect(results.at(-1)?.structuredContent).toMatchObject({
        invitations: [],
        pathRules: [],
      });
    });

    it("rollback で前のリビジョンに戻す", async () => {
      const results = await callTools(deps(), [
        {
          arguments: { files: { "index.html": "1" }, site: "roll" },
          name: "deploy",
        },
        {
          arguments: { files: { "index.html": "2" }, site: "roll" },
          name: "deploy",
        },
        { arguments: { site: "roll" }, name: "rollback" },
      ]);

      expect(results.at(-1)).toMatchObject({
        isError: false,
        structuredContent: { previous: 2, revision: 1 },
      });
    });

    it("発行したトークンは API が絞った権限で動く", async () => {
      const issued = await callTool("issue_token", {
        name: "mcp-agent",
        namespaces: ["agent-*"],
        scopes: ["deploy"],
      });

      const { token } = Schema.decodeUnknownSync(Issued)(
        issued.structuredContent
      );

      const whoami = await callTool("whoami", {}, token);

      const allowed = await callTool(
        "deploy",
        { files: { "index.html": "agent" }, site: "agent-demo" },
        token
      );

      const denied = await callTool(
        "deploy",
        { files: { "index.html": "agent" }, site: "lunch" },
        token
      );

      const notAdmin = await callTool("list_tokens", {}, token);

      expect(whoami.structuredContent).toMatchObject({
        name: "mcp-agent",
        namespaces: ["agent-*"],
        scopes: ["deploy"],
      });
      expect([allowed.isError, denied.isError, notAdmin.isError]).toStrictEqual(
        [false, true, true]
      );
      expect(JSON.stringify(denied.content)).toContain("HTTP 403");
    });

    it("issue_token は scopes の指定を求める（admin を既定にしない）", async () => {
      const result = await callTool("issue_token", {
        name: "no-scopes",
        namespaces: ["agent-*"],
      });

      expect(result.isError).toBeTruthy();
    });

    it("トークンの一覧は平文を含まず、失効させたトークンは使えない", async () => {
      const { id, token } = await issueToken(["agent-*"]);

      const listed = await callTool("list_tokens");
      const revoked = await callTool("revoke_token", { id });
      const afterRevoke = await callTool("whoami", {}, token);

      expect(JSON.stringify(listed.structuredContent)).toContain(id);
      expect(JSON.stringify(listed.structuredContent)).not.toContain(token);
      expect([revoked.isError, afterRevoke.isError]).toStrictEqual([
        false,
        true,
      ]);
      expect(JSON.stringify(afterRevoke.content)).toContain("HTTP 401");
    });

    it("監査ログを返す", async () => {
      const result = await callTool("audit_log", { limit: 5, site: "roll" });

      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result.structuredContent)).toContain(
        "revision.rollback"
      );
    });

    it("設定が無ければ、設定の仕方をツールの結果で伝える", async () => {
      const [result] = await callTools(
        {
          client: clientFromEnv({
            YOYOU_CONFIG: path.join(workspace, "no-config.json"),
          }),
          workspace,
        },
        [{ arguments: {}, name: "whoami" }]
      );

      expect(result?.isError).toBeTruthy();
      expect(JSON.stringify(result?.content)).toContain("yoyou login");
    });
  });
});
