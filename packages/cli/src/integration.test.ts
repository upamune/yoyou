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

import { makeClient } from "./api";
import { main } from "./cli";
import type { Io } from "./cli";
import { clientFromEnv, PROTOCOLS, registrations } from "./mcp";
import type { ToolDeps } from "./mcp";
import { LOCAL_BASE_DOMAIN, startLocalApi } from "./testing/local-api";
import type { LocalApi } from "./testing/local-api";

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
        "create_site",
        "delete_path_rule",
        "deploy",
        "get_site",
        "invite",
        "issue_token",
        "list_sites",
        "list_tokens",
        "revoke_token",
        "rollback",
        "set_path_rule",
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
