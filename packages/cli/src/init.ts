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
 *
 * 読み書きはいずれもプロジェクトルートを実体パスで固定したディレクトリハンドルから
 * シンボリックリンクを拒み、一時ファイル経由の原子的 rename で行う（悪意あるリポジトリ内の
 * シンボリックリンクでプロジェクト外のファイルが書き換えられるのを防ぐ）。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

import { Data, Effect, Schema } from "effect";

import {
  errnoOf,
  openRootDir,
  readTextNoFollow,
  writeTextAtomicNoFollow,
} from "./safe-fs.ts";
import type { DirHandle } from "./safe-fs.ts";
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

const SKILL_SEGMENTS = [".claude", "skills", "yoyou"] as const;
const SKILL_DIR = path.join(...SKILL_SEGMENTS);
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

const fsErrorMessage = (
  label: string,
  action: "read" | "write",
  error: Error | null
): string => {
  const code = error === null ? null : errnoOf(error);

  if (code === "ELOOP") {
    return `${label}（または親ディレクトリ）にシンボリックリンクが含まれるため変更しませんでした`;
  }

  return action === "read"
    ? `${label} を読めません`
    : `${label} に書き込めません`;
};

const readIfExists = (
  rootDir: DirHandle,
  dirSegments: readonly string[],
  fileName: string
): Effect.Effect<string | null, InitError> => {
  const label = path.join(...dirSegments, fileName);

  return Effect.tryPromise({
    catch: (error) =>
      new InitError({
        message: fsErrorMessage(
          label,
          "read",
          error instanceof Error ? error : null
        ),
      }),
    try: async () => await readTextNoFollow(rootDir, dirSegments, fileName),
  });
};

const write = (
  rootDir: DirHandle,
  dirSegments: readonly string[],
  fileName: string,
  content: string
): Effect.Effect<void, InitError> => {
  const label = path.join(...dirSegments, fileName);

  return Effect.tryPromise({
    catch: (error) =>
      new InitError({
        message: fsErrorMessage(
          label,
          "write",
          error instanceof Error ? error : null
        ),
      }),
    try: async () => {
      await writeTextAtomicNoFollow(rootDir, dirSegments, fileName, content);
    },
  });
};

const readTemplate = (name: string): Effect.Effect<string, InitError> =>
  Effect.tryPromise({
    catch: () =>
      new InitError({ message: `同梱のテンプレート ${name} を読めません` }),
    try: async () =>
      await readFile(path.join(TEMPLATE_DIR, "skill", name), "utf-8"),
  });

const placeSkillFile = (
  rootDir: DirHandle,
  name: string,
  force: boolean
): Effect.Effect<Action, InitError> =>
  Effect.gen(function* place() {
    const existing = yield* readIfExists(rootDir, SKILL_SEGMENTS, name);
    const content = yield* readTemplate(name);

    if (existing === content) {
      return "unchanged";
    }

    if (existing !== null && !force) {
      return "skipped";
    }

    yield* write(rootDir, SKILL_SEGMENTS, name, content);

    return existing === null ? "created" : "updated";
  });

const placeMcpConfig = (
  rootDir: DirHandle,
  force: boolean
): Effect.Effect<Action, InitError> =>
  Effect.gen(function* place() {
    const existing = yield* readIfExists(rootDir, [], MCP_FILE);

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

    yield* write(rootDir, [], MCP_FILE, `${JSON.stringify(next, null, 2)}\n`);

    return existing === null ? "created" : "updated";
  });

const openProjectRoot = (root: string): Effect.Effect<DirHandle, InitError> =>
  Effect.tryPromise({
    catch: () => new InitError({ message: `${root} を開けません` }),
    try: async () => await openRootDir(root),
  });

export const initProject = (
  root: string,
  options: { readonly force: boolean }
): Effect.Effect<InitResult, InitError> =>
  Effect.acquireUseRelease(
    openProjectRoot(root),
    (rootDir) =>
      Effect.gen(function* init() {
        const result: Record<Action, string[]> = {
          created: [],
          skipped: [],
          unchanged: [],
          updated: [],
        };

        for (const name of SKILL_FILES) {
          const action = yield* placeSkillFile(rootDir, name, options.force);

          result[action].push(path.join(SKILL_DIR, name));
        }

        result[yield* placeMcpConfig(rootDir, options.force)].push(MCP_FILE);

        return result;
      }),
    (rootDir) =>
      Effect.promise(async () => {
        await rootDir.close().catch(() => {
          // close 時のエラーは無視する。
        });
      })
  );
