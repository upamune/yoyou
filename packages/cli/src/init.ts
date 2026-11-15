/**
 * `yoyou init`: プロジェクトに yoyou のスキルと MCP の定義を置く（SPEC 1.4 / 2）。
 *
 * - .claude/skills/yoyou/: エージェントが yoyou の API を使うためのスキル
 *   （ページからプラットフォーム API を呼ぶ同梱クライアント /_yoyou/client.js の使い方を含む）
 * - .mcp.json: yoyou の MCP サーバー（`yoyou mcp`）の定義。既存の他のサーバーは残す
 *
 * どちらにもトークンや URL は書かない（コミットされうる場所なので）。
 * MCP サーバーは起動した環境の YOYOU_API_URL / YOYOU_TOKEN か、`yoyou login` の設定ファイルを読む。
 * 既にあるファイルは --force が無ければ上書きしない。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { Data, Effect, Schema } from "effect";

import { readTextIfExists } from "./files.ts";
import { VERSION } from "./version.ts";

export class InitError extends Data.TaggedError("InitError")<{
  readonly message: string;
}> {}

const TEMPLATE_DIR = path.resolve(import.meta.dirname, "../templates");

/** init が置くスキルのファイル（公開前チェックの scripts/release-check.ts も使う）。 */
export const SKILL_FILES = [
  "SKILL.md",
  "client.md",
  "platform-api.md",
] as const;

const SKILL_DIR = path.join(".claude", "skills", "yoyou");
const MCP_FILE = ".mcp.json";
const MCP_SERVER_NAME = "yoyou";

/**
 * .mcp.json に書く yoyou の MCP サーバー。npm の @upamune/yoyou を npx で起動する
 * （-y で、初回の取得の確認を出さない）。
 * 版を固定して、置いたスキルの内容とサーバーがずれないようにする（更新は init --force）。
 */
export const MCP_SERVER_ENTRY = {
  args: ["-y", `@upamune/yoyou@${VERSION}`, "mcp"],
  command: "npx",
} as const;

export interface InitResult {
  readonly created: readonly string[];
  readonly updated: readonly string[];
  /** 同梱のものと同じだった（何もしていない）。 */
  readonly unchanged: readonly string[];
  /** 手を入れたものがあるので残した（--force で置き換える）。 */
  readonly skipped: readonly string[];
}

type Action = "created" | "skipped" | "unchanged" | "updated";

const JsonObject = Schema.Record(Schema.String, Schema.Unknown);

const readIfExists = (file: string): Effect.Effect<string | null, InitError> =>
  readTextIfExists(file).pipe(
    Effect.mapError(() => new InitError({ message: `${file} を読めません` }))
  );

const write = (file: string, content: string): Effect.Effect<void, InitError> =>
  Effect.tryPromise({
    catch: () => new InitError({ message: `${file} に書き込めません` }),
    try: async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    },
  });

const readTemplate = (name: string): Effect.Effect<string, InitError> =>
  Effect.tryPromise({
    catch: () =>
      new InitError({ message: `同梱のテンプレート ${name} を読めません` }),
    try: async () =>
      await readFile(path.join(TEMPLATE_DIR, "skill", name), "utf-8"),
  });

const placeSkillFile = (
  root: string,
  name: string,
  force: boolean
): Effect.Effect<Action, InitError> =>
  Effect.gen(function* place() {
    const target = path.join(root, SKILL_DIR, name);
    const existing = yield* readIfExists(target);
    const content = yield* readTemplate(name);

    if (existing === content) {
      return "unchanged";
    }

    if (existing !== null && !force) {
      return "skipped";
    }

    yield* write(target, content);

    return existing === null ? "created" : "updated";
  });

const placeMcpConfig = (
  root: string,
  force: boolean
): Effect.Effect<Action, InitError> =>
  Effect.gen(function* place() {
    const target = path.join(root, MCP_FILE);
    const existing = yield* readIfExists(target);

    const invalid = new InitError({
      message: `${MCP_FILE} の形式が不正なので変更しませんでした。直してから再実行してください`,
    });

    const parsed =
      existing === null
        ? {}
        : yield* Schema.decodeEffect(Schema.fromJsonString(JsonObject))(
            existing
          ).pipe(Effect.mapError(() => invalid));

    const servers = parsed.mcpServers ?? {};

    if (!Schema.is(JsonObject)(servers)) {
      return yield* invalid;
    }

    if (
      JSON.stringify(servers[MCP_SERVER_NAME]) ===
      JSON.stringify(MCP_SERVER_ENTRY)
    ) {
      return "unchanged";
    }

    if (MCP_SERVER_NAME in servers && !force) {
      return "skipped";
    }

    const next = {
      ...parsed,
      mcpServers: { ...servers, [MCP_SERVER_NAME]: MCP_SERVER_ENTRY },
    };

    yield* write(target, `${JSON.stringify(next, null, 2)}\n`);

    return existing === null ? "created" : "updated";
  });

export const initProject = (
  root: string,
  options: { readonly force: boolean }
): Effect.Effect<InitResult, InitError> =>
  Effect.gen(function* init() {
    const result: Record<Action, string[]> = {
      created: [],
      skipped: [],
      unchanged: [],
      updated: [],
    };

    for (const name of SKILL_FILES) {
      const action = yield* placeSkillFile(root, name, options.force);

      result[action].push(path.join(SKILL_DIR, name));
    }

    result[yield* placeMcpConfig(root, options.force)].push(MCP_FILE);

    return result;
  });
