/**
 * AI プロキシの結合テスト。ローカルの D1（getPlatformProxy）の上で API Worker のアプリを動かし、
 * Workers AI と Rate Limiting のバインディングだけを記録する偽物に差し替える
 * （本物の Workers AI はリモートでしか動かず、費用もかかるため）。
 */
import { SESSION_COOKIE } from "@yoyou/access";
import { accessClaims, createSigner, fakeJwks } from "@yoyou/access/testing";
import type { TestSigner } from "@yoyou/access/testing";
import { Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../app";
import type { Visibility } from "../domain";
import type {
  AiBinding,
  AiInputs,
  AiOutput,
  AiRunOptions,
  Bindings,
  RateLimiter,
} from "../sites";
import { startTestEnv } from "../testing/env";
import type { TestEnv } from "../testing/env";

const OWNER = "owner@example.test";
const VIEWER = "viewer@example.test";
const STRANGER = "stranger@example.test";
const MODEL = "@cf/test/model";

interface AiCall {
  readonly model: string;
  readonly inputs: AiInputs;
  readonly options: AiRunOptions;
}

/** 呼ばれた内容を記録し、決めた応答を返す Workers AI。 */
const fakeAi = (respond: () => AiOutput) => {
  const calls: AiCall[] = [];

  const ai: AiBinding = {
    run: async (model, inputs, options) => {
      calls.push({ inputs, model, options });

      return await Promise.resolve(respond());
    },
  };

  return { ai, calls };
};

/** キーごとに limit 回まで通す Rate Limiting。 */
const fakeLimiter = (limit: number) => {
  const counts = new Map<string, number>();

  const limiter: RateLimiter = {
    limit: async ({ key }) => {
      const count = (counts.get(key) ?? 0) + 1;

      counts.set(key, count);

      return await Promise.resolve({ success: count <= limit });
    },
  };

  return { counts, limiter };
};

const sseStream = (events: readonly string[]) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const event of events) {
        controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`));
      }

      controller.close();
    },
  });

const configured = (ai: AiBinding, extra: Partial<Bindings> = {}) => ({
  AI: ai,
  AI_MODEL: MODEL,
  ...extra,
});

const ask = (content: string) => ({ messages: [{ content, role: "user" }] });

interface ChatCall {
  readonly as?: string;
  readonly body?: Schema.Json;
  /** JSON でない本文をそのまま送る。 */
  readonly rawBody?: string;
  readonly env?: Partial<Bindings>;
  readonly origin?: string;
}

interface ChatResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

describe("AI プロキシ", () => {
  let t: TestEnv;
  let signer: TestSigner;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    t = await startTestEnv();
    signer = await createSigner("ai-test-key");
    app = createApp({ keyStore: fakeJwks([signer.jwk]).keyStore });
  });

  beforeEach(async () => {
    await t.reset();
  });

  afterAll(async () => {
    await t.dispose();
  });

  const seedSite = async (
    name: string,
    visibility: Visibility,
    invitations: Readonly<Record<string, "editor" | "viewer">> = {}
  ) => {
    const now = new Date().toISOString();

    await t.env.DB.batch([
      t.env.DB.prepare(
        `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(name, visibility, OWNER, now, now),
      ...Object.entries(invitations).map(([email, role]) =>
        t.env.DB.prepare(
          `INSERT INTO site_invitations (site, email, role, created_at)
           VALUES (?, ?, ?, ?)`
        ).bind(name, email, role, now)
      ),
    ]);
  };

  const chat = async (
    site: string,
    options: ChatCall = {}
  ): Promise<ChatResult> => {
    const headers = new Headers({
      "Content-Type": "application/json",
      Origin: options.origin ?? `https://${site}.example.test`,
    });

    if (options.as !== undefined) {
      const jwt = await signer.sign(
        accessClaims(options.as, Math.floor(Date.now() / 1000))
      );

      headers.set("Cookie", `${SESSION_COOKIE}=${jwt}`);
    }

    const res = await app.request(
      `https://${site}.example.test/_yoyou/api/ai/chat`,
      {
        body:
          options.rawBody ?? JSON.stringify(options.body ?? ask("こんにちは")),
        headers,
        method: "POST",
      },
      { ...t.env, ...options.env }
    );

    return { headers: res.headers, status: res.status, text: await res.text() };
  };

  const statusOf = async (site: string, options: ChatCall = {}) => {
    const result = await chat(site, options);

    return result.status;
  };

  it("会話を設定のモデルに渡し、本文を揃えて返す", async () => {
    await seedSite("lunch", "invited", { [VIEWER]: "viewer" });

    const { ai, calls } = fakeAi(() => ({
      response: "やあ",
      usage: { completion_tokens: 2, prompt_tokens: 5, total_tokens: 7 },
    }));

    const res = await chat("lunch", {
      as: VIEWER,
      body: {
        maxTokens: 100,
        messages: [
          { content: "短く答えて", role: "system" },
          { content: "こんにちは", role: "user" },
        ],
        temperature: 0.2,
      },
      env: configured(ai),
    });

    expect({
      cache: res.headers.get("cache-control"),
      corp: res.headers.get("cross-origin-resource-policy"),
      status: res.status,
    }).toStrictEqual({
      cache: "private, no-store",
      corp: "same-origin",
      status: 200,
    });
    expect(decodeJson(res.text)).toStrictEqual({
      message: { content: "やあ", role: "assistant" },
      model: MODEL,
      usage: { completionTokens: 2, promptTokens: 5 },
    });
    expect(calls).toStrictEqual([
      {
        inputs: {
          max_tokens: 100,
          messages: [
            { content: "短く答えて", role: "system" },
            { content: "こんにちは", role: "user" },
          ],
          stream: false,
          temperature: 0.2,
        },
        model: MODEL,
        options: {},
      },
    ]);
  });

  it("maxTokens は AI_MAX_TOKENS で頭打ちにし、AI_GATEWAY_ID があれば Gateway を通す", async () => {
    await seedSite("lunch", "public");

    const { ai, calls } = fakeAi(() => ({
      choices: [{ message: { content: "ok", role: "assistant" } }],
    }));

    const status = await statusOf("lunch", {
      as: STRANGER,
      body: { ...ask("長く書いて"), maxTokens: 100_000 },
      env: configured(ai, {
        AI_GATEWAY_ID: "my-gateway",
        AI_MAX_TOKENS: "256",
      }),
    });

    expect(status).toBe(200);
    expect({
      maxTokens: calls[0]?.inputs.max_tokens,
      options: calls[0]?.options,
    }).toStrictEqual({
      maxTokens: 256,
      options: { gateway: { id: "my-gateway" } },
    });
  });

  it("stream: true なら SSE で差分を返す", async () => {
    await seedSite("lunch", "private");

    const { ai } = fakeAi(() =>
      sseStream(['{"response":"や"}', '{"response":"あ"}', "[DONE]"])
    );

    const res = await chat("lunch", {
      as: OWNER,
      body: { ...ask("hi"), stream: true },
      env: configured(ai),
    });

    expect({
      status: res.status,
      type: res.headers.get("content-type"),
    }).toStrictEqual({
      status: 200,
      type: "text/event-stream; charset=utf-8",
    });
    expect(res.text).toBe(
      'data: {"delta":"や"}\n\ndata: {"delta":"あ"}\n\ndata: [DONE]\n\n'
    );
  });

  it("匿名は 401、読めない人は 404、別オリジンは 403（AI は呼ばない）", async () => {
    await seedSite("lunch", "public");
    await seedSite("secret", "invited", { [VIEWER]: "viewer" });

    const { ai, calls } = fakeAi(() => ({ response: "x" }));
    const env = configured(ai);

    const statuses = await Promise.all([
      statusOf("lunch", { env }),
      statusOf("secret", { as: STRANGER, env }),
      statusOf("secret", {
        as: VIEWER,
        env,
        origin: "https://lunch.example.test",
      }),
    ]);

    expect(statuses).toStrictEqual([401, 404, 403]);
    expect(calls).toHaveLength(0);
  });

  it("閲覧者ごと（サイトをまたいで）の回数の上限を超えると 429 と Retry-After", async () => {
    await seedSite("lunch", "public");
    await seedSite("dinner", "public");

    const { ai } = fakeAi(() => ({ response: "x" }));
    const { counts, limiter } = fakeLimiter(2);
    const env = configured(ai, { AI_RATE_LIMIT: limiter });

    const allowed = [
      await statusOf("lunch", { as: VIEWER, env }),
      await statusOf("dinner", { as: VIEWER, env }),
    ];

    const limited = await chat("lunch", { as: VIEWER, env });
    // 別の閲覧者は数が別。
    const other = await statusOf("lunch", { as: OWNER, env });

    expect([...allowed, limited.status, other]).toStrictEqual([
      200, 200, 429, 200,
    ]);
    expect({
      body: decodeJson(limited.text),
      retryAfter: limited.headers.get("retry-after"),
    }).toMatchObject({
      body: { error: "TooManyRequests" },
      retryAfter: "60",
    });
    expect([...counts.keys()].toSorted()).toStrictEqual([
      `ai:${OWNER}`,
      `ai:${VIEWER}`,
    ]);
  });

  it("本文の大きさと形を確かめる（AI は呼ばない）", async () => {
    await seedSite("lunch", "public");

    const { ai, calls } = fakeAi(() => ({ response: "x" }));
    const env = configured(ai);

    const bad: readonly ChatCall[] = [
      { body: ask("x".repeat(70 * 1024)) },
      { rawBody: "not json" },
      { body: { messages: [] } },
      { body: { messages: [{ content: "x", role: "tool" }] } },
      { body: ask("") },
      { body: { ...ask("x"), temperature: 5 } },
      {
        body: {
          messages: Array.from({ length: 51 }, () => ({
            content: "x",
            role: "user",
          })),
        },
      },
    ];

    const statuses = await Promise.all(
      bad.map(
        async (options) =>
          await statusOf("lunch", { ...options, as: VIEWER, env })
      )
    );

    expect(statuses).toStrictEqual([413, 400, 400, 400, 400, 400, 400]);
    expect(calls).toHaveLength(0);
  });

  it("AI が設定されていなければ 503", async () => {
    await seedSite("lunch", "public");

    const { ai } = fakeAi(() => ({ response: "x" }));

    const statuses = await Promise.all([
      statusOf("lunch", { as: VIEWER }),
      statusOf("lunch", { as: VIEWER, env: { AI: ai, AI_MODEL: " " } }),
    ]);

    expect(statuses).toStrictEqual([503, 503]);
  });

  it("AI の失敗・想定外の応答は 502（詳細は返さない）", async () => {
    await seedSite("lunch", "public");

    const { ai: failing } = fakeAi(() => {
      throw new Error("secret upstream detail");
    });

    const { ai: odd } = fakeAi(() => ({ unexpected: true }));

    const failed = await chat("lunch", {
      as: VIEWER,
      env: configured(failing),
    });

    const oddStatus = await statusOf("lunch", {
      as: VIEWER,
      env: configured(odd),
    });

    expect({
      body: decodeJson(failed.text),
      status: failed.status,
    }).toStrictEqual({
      body: { error: "UpstreamError", message: "upstream service failed" },
      status: 502,
    });
    expect(oddStatus).toBe(502);
  });
});

describe("Durable Object が無い環境", () => {
  let t: TestEnv;
  let signer: TestSigner;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    t = await startTestEnv();
    signer = await createSigner("no-do-key");
    app = createApp({ keyStore: fakeJwks([signer.jwk]).keyStore });

    const now = new Date().toISOString();

    await t.env.DB.prepare(
      `INSERT INTO sites (name, visibility, owner_email, created_at, updated_at)
       VALUES ('lunch', 'public', ?, ?, ?)`
    )
      .bind(OWNER, now, now)
      .run();
  });

  afterAll(async () => {
    await t.dispose();
  });

  const statusOf = async (path: string, init: RequestInit = {}) => {
    const jwt = await signer.sign(
      accessClaims(VIEWER, Math.floor(Date.now() / 1000))
    );

    const headers = new Headers(init.headers);

    headers.set("Cookie", `${SESSION_COOKIE}=${jwt}`);
    headers.set("Origin", "https://lunch.example.test");

    const res = await app.request(
      `https://lunch.example.test/_yoyou/api${path}`,
      { ...init, headers },
      t.env
    );

    return res.status;
  };

  it("Warehouse と WebSocket は 503、ルーム名の検証と WebSocket でない GET は 400", async () => {
    const statuses = await Promise.all([
      statusOf("/warehouse/x"),
      statusOf("/rooms/lobby", { headers: { Upgrade: "websocket" } }),
      statusOf("/db/posts", { headers: { Upgrade: "websocket" } }),
      statusOf("/rooms/lobby"),
      statusOf("/rooms/bad%20name", { headers: { Upgrade: "websocket" } }),
    ]);

    expect(statuses).toStrictEqual([503, 503, 503, 400, 400]);
  });

  it("DB の書き込みは変更通知なしで成功する", async () => {
    const status = await statusOf("/db/posts", {
      body: JSON.stringify({ title: "x" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });

    expect(status).toBe(201);
  });
});
