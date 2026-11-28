import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initProject, MCP_SERVER_ENTRY } from "./init.ts";

const SKILL = path.join(".claude", "skills", "yoyou", "SKILL.md");
const CLIENT = path.join(".claude", "skills", "yoyou", "client.md");
const REFERENCE = path.join(".claude", "skills", "yoyou", "platform-api.md");

interface McpJson {
  readonly mcpServers: Readonly<Record<string, { readonly command: string }>>;
  readonly x?: number;
}

describe(initProject, () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "yoyou-init-"));
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  const init = async (force = false) =>
    await Effect.runPromise(initProject(root, { force }));

  /** .mcp.json の中身が、この値を 2 スペースで整形したものと一致するか。 */
  const expectMcpJson = async (expected: McpJson) => {
    await expect(readFile(path.join(root, ".mcp.json"), "utf-8")).resolves.toBe(
      `${JSON.stringify(expected, null, 2)}\n`
    );
  };

  it("スキルと .mcp.json を置く", async () => {
    const result = await init();

    expect(result.created).toStrictEqual([
      SKILL,
      CLIENT,
      REFERENCE,
      ".mcp.json",
    ]);

    const skill = await readFile(path.join(root, SKILL), "utf-8");

    expect(skill).toMatch(/^---\nname: yoyou\ndescription: /u);
    await expectMcpJson({ mcpServers: { yoyou: MCP_SERVER_ENTRY } });
  });

  it(".mcp.json にトークンや URL を書かない", async () => {
    await init();

    const text = await readFile(path.join(root, ".mcp.json"), "utf-8");

    expect(text).not.toMatch(/token|https?:\/\//iu);
  });

  it("既存の .mcp.json の他のサーバーは残す", async () => {
    await writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { other: { command: "other" } }, x: 1 })
    );

    const result = await init();

    expect(result.updated).toStrictEqual([".mcp.json"]);
    await expectMcpJson({
      mcpServers: { other: { command: "other" }, yoyou: MCP_SERVER_ENTRY },
      x: 1,
    });
  });

  it("2 回目は何も変えず、手を入れたファイルは --force でだけ置き換える", async () => {
    await init();
    await writeFile(path.join(root, SKILL), "edited");

    const again = await init();

    expect(again).toMatchObject({
      created: [],
      skipped: [SKILL],
      unchanged: [CLIENT, REFERENCE, ".mcp.json"],
    });
    await expect(readFile(path.join(root, SKILL), "utf-8")).resolves.toBe(
      "edited"
    );

    const forced = await init(true);

    expect(forced.updated).toContain(SKILL);
    await expect(readFile(path.join(root, SKILL), "utf-8")).resolves.not.toBe(
      "edited"
    );
  });

  it("壊れた .mcp.json は変えずにエラーにする", async () => {
    await writeFile(path.join(root, ".mcp.json"), "{broken");

    await expect(
      Effect.runPromise(Effect.flip(initProject(root, { force: true })))
    ).resolves.toMatchObject({ _tag: "InitError" });
    await expect(readFile(path.join(root, ".mcp.json"), "utf-8")).resolves.toBe(
      "{broken"
    );
  });

  it("プロジェクト外を指す .mcp.json のシンボリックリンクは --force なしでも拒否し外を書き換えない", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "yoyou-init-outside-"));
    const victim = path.join(outside, "victim.json");

    try {
      await writeFile(victim, '{"mcpServers":{"other":{"command":"x"}}}\n');
      await symlink(victim, path.join(root, ".mcp.json"));

      const error = await Effect.runPromise(
        Effect.flip(initProject(root, { force: false }))
      );

      expect(error).toMatchObject({ _tag: "InitError" });
      expect(error.message).toContain("シンボリックリンク");
      await expect(readFile(victim, "utf-8")).resolves.toBe(
        '{"mcpServers":{"other":{"command":"x"}}}\n'
      );
    } finally {
      await rm(outside, { force: true, recursive: true });
    }
  });

  it("存在しないプロジェクト外を指すダングリングリンクの .mcp.json も拒否し外にファイルを作らない", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "yoyou-init-dangling-"));
    const target = path.join(outside, "created.json");

    try {
      await symlink(target, path.join(root, ".mcp.json"));

      const error = await Effect.runPromise(
        Effect.flip(initProject(root, { force: false }))
      );

      expect(error).toMatchObject({ _tag: "InitError" });
      await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(outside, { force: true, recursive: true });
    }
  });

  it("スキルファイルが外部へのシンボリックリンクなら --force でも拒否し外を書き換えない", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "yoyou-init-skill-"));
    const victim = path.join(outside, "victim.md");

    try {
      await writeFile(victim, "KEEP_OUTSIDE");
      await mkdir(path.join(root, ".claude", "skills", "yoyou"), {
        recursive: true,
      });
      await symlink(victim, path.join(root, SKILL));

      const error = await Effect.runPromise(
        Effect.flip(initProject(root, { force: true }))
      );

      expect(error).toMatchObject({ _tag: "InitError" });
      expect(error.message).toContain("シンボリックリンク");
      await expect(readFile(victim, "utf-8")).resolves.toBe("KEEP_OUTSIDE");
    } finally {
      await rm(outside, { force: true, recursive: true });
    }
  });

  it("親ディレクトリ（.claude など）が外部へのシンボリックリンクなら拒否し外に書かない", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "yoyou-init-parent-"));

    try {
      await symlink(outside, path.join(root, ".claude"));

      const error = await Effect.runPromise(
        Effect.flip(initProject(root, { force: true }))
      );

      expect(error).toMatchObject({ _tag: "InitError" });
      expect(error.message).toContain("シンボリックリンク");
      await expect(readdir(outside)).resolves.toStrictEqual([]);
    } finally {
      await rm(outside, { force: true, recursive: true });
    }
  });
});
