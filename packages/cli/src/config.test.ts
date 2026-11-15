import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  configPath,
  loadConfig,
  normalizeApiUrl,
  saveConfig,
} from "./config.ts";

// 実在しない、テスト専用の値。
const FILE_TOKEN = "yoyou_test-file-token";
const ENV_TOKEN = "yoyou_test-env-token";

const ok = async (raw: string) => await Effect.runPromise(normalizeApiUrl(raw));

const ng = async (raw: string) =>
  await Effect.runPromise(Effect.flip(normalizeApiUrl(raw)));

describe(normalizeApiUrl, () => {
  it("末尾のスラッシュを落とす", async () => {
    await expect(ok("https://api.example.com/")).resolves.toBe(
      "https://api.example.com"
    );
  });

  it("http:// はループバックだけ許す（トークンを平文で送らない）", async () => {
    await expect(ok("http://localhost:8787")).resolves.toBe(
      "http://localhost:8787"
    );
    await expect(ok("http://127.0.0.1:8787/")).resolves.toBe(
      "http://127.0.0.1:8787"
    );
    await expect(ng("http://api.example.com")).resolves.toMatchObject({
      _tag: "ConfigError",
    });
  });

  it("URL でないもの・認証情報入りは断る", async () => {
    await expect(ng("api.example.com")).resolves.toMatchObject({
      _tag: "ConfigError",
    });
    await expect(
      ng("https://user:pass@api.example.com")
    ).resolves.toMatchObject({ _tag: "ConfigError" });
  });
});

describe(loadConfig, () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "yoyou-config-"));
    file = path.join(dir, "config.json");
  });

  afterEach(async () => {
    await rm(dir, { force: true, recursive: true });
  });

  const load = async (env: Record<string, string>, apiUrl?: string) =>
    await Effect.runPromise(
      loadConfig({ apiUrl, env: { YOYOU_CONFIG: file, ...env } })
    );

  const loadError = async (env: Record<string, string>) =>
    await Effect.runPromise(
      Effect.flip(loadConfig({ env: { YOYOU_CONFIG: file, ...env } }))
    );

  it("設定ファイルから読む", async () => {
    await writeFile(
      file,
      JSON.stringify({ apiUrl: "https://file.example.com", token: FILE_TOKEN })
    );

    await expect(load({})).resolves.toStrictEqual({
      apiUrl: "https://file.example.com",
      token: FILE_TOKEN,
    });
  });

  it("環境変数がファイルより、--api が環境変数より優先される", async () => {
    await writeFile(
      file,
      JSON.stringify({ apiUrl: "https://file.example.com", token: FILE_TOKEN })
    );

    await expect(
      load({ YOYOU_API_URL: "https://env.example.com", YOYOU_TOKEN: ENV_TOKEN })
    ).resolves.toStrictEqual({
      apiUrl: "https://env.example.com",
      token: ENV_TOKEN,
    });
    await expect(
      load(
        { YOYOU_API_URL: "https://env.example.com", YOYOU_TOKEN: ENV_TOKEN },
        "https://flag.example.com"
      )
    ).resolves.toMatchObject({ apiUrl: "https://flag.example.com" });
  });

  it("保存したトークンは、保存した URL 以外には送らない", async () => {
    await writeFile(
      file,
      JSON.stringify({ apiUrl: "https://file.example.com", token: FILE_TOKEN })
    );

    const error = await loadError({
      YOYOU_API_URL: "https://other.example.com",
    });

    expect(error.message).toContain("https://file.example.com 用");
    expect(error.message).not.toContain(FILE_TOKEN);
    await expect(
      load({ YOYOU_API_URL: "https://file.example.com/" })
    ).resolves.toMatchObject({ token: FILE_TOKEN });
  });

  it("環境変数だけで足りれば、壊れた設定ファイルがあっても動く", async () => {
    await writeFile(file, "{not json");

    await expect(
      load({ YOYOU_API_URL: "https://env.example.com", YOYOU_TOKEN: ENV_TOKEN })
    ).resolves.toStrictEqual({
      apiUrl: "https://env.example.com",
      token: ENV_TOKEN,
    });
  });

  it("足りなければ設定の仕方を伝える（トークンの値は含めない）", async () => {
    const error = await loadError({ YOYOU_TOKEN: ENV_TOKEN });

    expect(error.message).toContain("YOYOU_API_URL");
    expect(error.message).toContain("yoyou login");
    expect(error.message).not.toContain(ENV_TOKEN);
  });

  it("壊れた設定ファイルはエラーにする", async () => {
    await writeFile(file, "{not json");

    const error = await loadError({});

    expect(error.message).toContain("形式が不正");
  });
});

describe(saveConfig, () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "yoyou-config-"));
  });

  afterEach(async () => {
    await rm(dir, { force: true, recursive: true });
  });

  it("XDG_CONFIG_HOME の下に本人だけが読める権限で書く", async () => {
    const env = { XDG_CONFIG_HOME: dir };
    const config = { apiUrl: "https://api.example.com", token: FILE_TOKEN };

    // 既にある（権限の広い）ファイルも 0600 に直す。
    await mkdir(path.join(dir, "yoyou"));
    await writeFile(path.join(dir, "yoyou", "config.json"), "{}", {
      mode: 0o644,
    });

    const file = await Effect.runPromise(saveConfig(env, config));

    expect(file).toBe(configPath(env));
    expect(file).toBe(path.join(dir, "yoyou", "config.json"));
    const info = await stat(file);

    expect(info.mode.toString(8).slice(-3)).toBe("600");
    await expect(readFile(file, "utf-8")).resolves.toBe(
      `${JSON.stringify(config, null, 2)}\n`
    );
  });
});
