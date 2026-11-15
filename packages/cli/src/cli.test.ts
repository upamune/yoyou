import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { parseCommand } from "./cli";

const parse = async (argv: readonly string[]) =>
  await Effect.runPromise(parseCommand(argv));

const parseError = async (argv: readonly string[]) =>
  await Effect.runPromise(Effect.flip(parseCommand(argv)));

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
