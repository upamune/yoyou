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

import { createApp } from "../app.ts";
import type { Visibility } from "../domain.ts";
import type {
  AiBinding,
  AiImageInputs,
  AiInputs,
  AiOutput,
  AiRunOptions,
  Bindings,
  RateLimiter,
} from "../sites.ts";
import { startTestEnv } from "../testing/env.ts";
import type { TestEnv } from "../testing/env.ts";
import { MAX_CHAT_BYTES, MAX_IMAGE_BODY_BYTES } from "./ai.ts";

const OWNER = "owner@example.test";
const VIEWER = "viewer@example.test";
const STRANGER = "stranger@example.test";
const MODEL = "@cf/test/model";

interface AiCall {
  readonly model: string;
  readonly inputs: AiImageInputs | AiInputs;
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

/** チャット用の入力だけを取り出す（画像生成の入力なら undefined）。 */
const chatInputs = (call: AiCall | undefined) =>
  call !== undefined && "max_tokens" in call.inputs ? call.inputs : undefined;

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG = Uint8Array.from([...PNG_HEAD, 1, 2, 3]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);

const base64Of = (bytes: Uint8Array) => btoa(String.fromCodePoint(...bytes));

const bytesStream = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      // 2 つに割って届ける。
      controller.enqueue(bytes.slice(0, 4));
      controller.enqueue(bytes.slice(4));
      controller.close();
    },
  });

/** delta を 1 つ送ってから失敗する上流。 */
const failingStream = () => {
  let sent = false;

  return new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (sent) {
        controller.error(new Error("secret upstream detail"));

        return;
      }

      sent = true;
      controller.enqueue(
        new TextEncoder().encode('data: {"response":"や"}\n\n')
      );
    },
  });
};

const ERROR_EVENT =
  'event: error\ndata: {"error":"UpstreamError","message":"upstream service failed"}\n\n';

const configured = (ai: AiBinding, extra: Partial<Bindings> = {}) => ({
  AI: ai,
  AI_MODEL: MODEL,
  ...extra,
});

type StreamingRequestInit = RequestInit & { readonly duplex: "half" };

const trackedStream = (chunkBytes: number, totalChunks: number) => {
  let pulls = 0;
  let canceled = false;

  const stream = new ReadableStream<Uint8Array>(
    {
      cancel: () => {
        canceled = true;
      },
      pull: (controller) => {
        if (pulls >= totalChunks) {
          controller.close();

          return;
        }

        pulls += 1;
        controller.enqueue(new Uint8Array(chunkBytes).fill(0x20));
      },
    },
    { highWaterMark: 0 }
  );

  return { state: () => ({ canceled, pulls }), stream };
};

const streamingPost = (
  url: string,
  headers: HeadersInit,
  body: ReadableStream<Uint8Array>
) => {
  const init: StreamingRequestInit = {
    body,
    duplex: "half",
    headers,
    method: "POST",
  };

  return new Request(url, init);
};

const ask = (content: string) => ({ messages: [{ content, role: "user" }] });

interface ChatCall {
  readonly as?: string;
  readonly body?: Schema.Json;
  /** JSON でない本文をそのまま送る。 */
  readonly rawBody?: string;
  readonly env?: Partial<Bindings>;
  readonly origin?: string;
  /** 呼ぶエンドポイント（既定は chat）。 */
  readonly path?: "chat" | "image";
}

interface ChatResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly bytes: Uint8Array;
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
      `https://${site}.example.test/_yoyou/api/ai/${options.path ?? "chat"}`,
      {
        body:
          options.rawBody ?? JSON.stringify(options.body ?? ask("こんにちは")),
        headers,
        method: "POST",
      },
      { ...t.env, ...options.env }
    );

    const bytes = new Uint8Array(await res.arrayBuffer());

    return {
      bytes,
      headers: res.headers,
      status: res.status,
      text: new TextDecoder().decode(bytes),
    };
  };

  const statusOf = async (site: string, options: ChatCall = {}) => {
    const result = await chat(site, options);

    return result.status;
  };

  const draw = async (site: string, options: ChatCall = {}) =>
    await chat(site, {
      body: { prompt: "海辺の猫" },
      ...options,
      path: "image",
    });

  /** AI_GATEWAY_ID などを差し替えてチャットを 1 回呼び、AI バインディングに渡った options を返す。 */
  const optionsFor = async (extra: Partial<Bindings>) => {
    const { ai, calls } = fakeAi(() => ({
      choices: [{ message: { content: "ok", role: "assistant" } }],
    }));

    await statusOf("lunch", {
      as: STRANGER,
      body: ask("こんにちは"),
      env: configured(ai, extra),
    });

    return calls[0]?.options;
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
      maxTokens: chatInputs(calls[0])?.max_tokens,
      options: calls[0]?.options,
    }).toStrictEqual({
      maxTokens: 256,
      options: { gateway: { id: "my-gateway" } },
    });
  });

  it("AI_GATEWAY_CACHE_TTL は Gateway があるときだけ cacheTtl として渡す", async () => {
    await seedSite("lunch", "public");

    // 未設定・空・不正・0 は Gateway のキャッシュを使わない。
    const ttls = [undefined, "", "abc", "0", "-5", "1.5"];

    const withGateway = await Promise.all([
      optionsFor({ AI_GATEWAY_CACHE_TTL: "300", AI_GATEWAY_ID: "my-gateway" }),
      ...ttls.map(
        async (ttl) =>
          await optionsFor({
            AI_GATEWAY_CACHE_TTL: ttl,
            AI_GATEWAY_ID: "my-gateway",
          })
      ),
    ]);

    const withoutGateway = await optionsFor({ AI_GATEWAY_CACHE_TTL: "300" });

    expect(withGateway).toStrictEqual([
      { gateway: { cacheTtl: 300, id: "my-gateway" } },
      ...ttls.map(() => ({ gateway: { id: "my-gateway" } })),
    ]);
    // Gateway が無ければ TTL だけでは何も渡さない。
    expect(withoutGateway).toStrictEqual({});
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

  it("上流が途中で失敗したら event: error を送って閉じる（[DONE] は送らない）", async () => {
    await seedSite("lunch", "private");

    const { ai } = fakeAi(failingStream);

    const res = await chat("lunch", {
      as: OWNER,
      body: { ...ask("hi"), stream: true },
      env: configured(ai),
    });

    expect(res.status).toBe(200);
    expect(res.text).toBe(`data: {"delta":"や"}\n\n${ERROR_EVENT}`);
    expect(res.text).not.toContain("secret");
  });

  it("上流の data にエラーがあれば event: error を送って止める（[DONE] は送らない）", async () => {
    await seedSite("lunch", "private");

    const { ai } = fakeAi(() =>
      sseStream([
        '{"response":"や"}',
        '{"error":"model overloaded"}',
        '{"response":"あ"}',
        "[DONE]",
      ])
    );

    const res = await chat("lunch", {
      as: OWNER,
      body: { ...ask("hi"), stream: true },
      env: configured(ai),
    });

    expect(res.text).toBe(`data: {"delta":"や"}\n\n${ERROR_EVENT}`);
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

  describe("画像生成", () => {
    const IMAGE_MODEL = "@cf/test/image-model";

    const imageEnv = (ai: AiBinding, extra: Partial<Bindings> = {}) => ({
      AI: ai,
      AI_IMAGE_MODEL: IMAGE_MODEL,
      ...extra,
    });

    it("JSON（base64）の応答を画像として返し、prompt と seed だけをモデルへ渡す", async () => {
      await seedSite("lunch", "public");

      const { ai, calls } = fakeAi(() => ({ image: base64Of(PNG) }));

      const res = await draw("lunch", {
        as: VIEWER,
        body: { prompt: "海辺の猫", seed: 7 },
        env: imageEnv(ai, { AI_GATEWAY_ID: "my-gateway" }),
      });

      expect({
        cache: res.headers.get("cache-control"),
        length: res.headers.get("content-length"),
        status: res.status,
        type: res.headers.get("content-type"),
      }).toStrictEqual({
        cache: "private, no-store",
        length: String(PNG.byteLength),
        status: 200,
        type: "image/png",
      });
      expect([...res.bytes]).toStrictEqual([...PNG]);
      expect(calls).toStrictEqual([
        {
          inputs: { prompt: "海辺の猫", seed: 7 },
          model: IMAGE_MODEL,
          options: { gateway: { id: "my-gateway" } },
        },
      ]);
    });

    it("ストリーム（PNG のバイト列）の応答も返し、seed が無ければ渡さない", async () => {
      await seedSite("lunch", "public");

      const { ai, calls } = fakeAi(() => bytesStream(PNG));

      const res = await draw("lunch", { as: VIEWER, env: imageEnv(ai) });

      expect({
        status: res.status,
        type: res.headers.get("content-type"),
      }).toStrictEqual({ status: 200, type: "image/png" });
      expect([...res.bytes]).toStrictEqual([...PNG]);
      expect(calls[0]?.inputs).toStrictEqual({ prompt: "海辺の猫" });
    });

    it("形式は先頭のバイト列で判定する（JPEG・WebP）", async () => {
      await seedSite("lunch", "public");

      const webp = Uint8Array.from([
        0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 5,
      ]);

      const types = await Promise.all(
        [JPEG, webp].map(async (bytes) => {
          const { ai } = fakeAi(() => ({ image: base64Of(bytes) }));
          const res = await draw("lunch", { as: VIEWER, env: imageEnv(ai) });

          return res.headers.get("content-type");
        })
      );

      expect(types).toStrictEqual(["image/jpeg", "image/webp"]);
    });

    it("匿名は 401、読めない人は 404、別オリジンは 403（AI は呼ばない）", async () => {
      await seedSite("lunch", "public");
      await seedSite("secret", "invited", { [VIEWER]: "viewer" });

      const { ai, calls } = fakeAi(() => ({ image: base64Of(PNG) }));
      const env = imageEnv(ai);

      const statuses = await Promise.all([
        draw("lunch", { env }).then(({ status }) => status),
        draw("secret", { as: STRANGER, env }).then(({ status }) => status),
        draw("secret", {
          as: VIEWER,
          env,
          origin: "https://lunch.example.test",
        }).then(({ status }) => status),
      ]);

      expect(statuses).toStrictEqual([401, 404, 403]);
      expect(calls).toHaveLength(0);
    });

    it("本文の大きさと形を確かめる（AI は呼ばない）", async () => {
      await seedSite("lunch", "public");

      const { ai, calls } = fakeAi(() => ({ image: base64Of(PNG) }));
      const env = imageEnv(ai);

      const bad: readonly ChatCall[] = [
        { body: { prompt: "x".repeat(9 * 1024) } },
        { rawBody: "not json" },
        { body: { prompt: "" } },
        { body: { prompt: "x".repeat(2049) } },
        { body: { prompt: "x", seed: -1 } },
        { body: { prompt: "x", seed: 1.5 } },
        { body: { seed: 1 } },
      ];

      const statuses = await Promise.all(
        bad.map(async (options) => {
          const res = await draw("lunch", { ...options, as: VIEWER, env });

          return res.status;
        })
      );

      expect(statuses).toStrictEqual([413, 400, 400, 400, 400, 400, 400]);
      expect(calls).toHaveLength(0);
    });

    it("AI_IMAGE_MODEL が空・AI が無ければ 503", async () => {
      await seedSite("lunch", "public");

      const { ai } = fakeAi(() => ({ image: base64Of(PNG) }));

      const statuses = await Promise.all([
        draw("lunch", { as: VIEWER, env: { AI: ai } }).then((r) => r.status),
        draw("lunch", {
          as: VIEWER,
          env: { AI: ai, AI_IMAGE_MODEL: " " },
        }).then((r) => r.status),
        draw("lunch", {
          as: VIEWER,
          env: { AI_IMAGE_MODEL: IMAGE_MODEL },
        }).then((r) => r.status),
      ]);

      expect(statuses).toStrictEqual([503, 503, 503]);
    });

    it("回数の上限を超えると 429 と Retry-After（チャットの枠とは別）", async () => {
      await seedSite("lunch", "public");
      await seedSite("dinner", "public");

      // 画像にもチャットにも使える応答にする。
      const { ai } = fakeAi(() => ({ image: base64Of(PNG), response: "x" }));
      const image = fakeLimiter(1);
      const text = fakeLimiter(100);

      const env = imageEnv(ai, {
        AI_IMAGE_RATE_LIMIT: image.limiter,
        AI_MODEL: MODEL,
        AI_RATE_LIMIT: text.limiter,
      });

      const first = await draw("lunch", { as: VIEWER, env });
      const second = await draw("dinner", { as: VIEWER, env });
      // 画像の枠が尽きても、チャットは別の枠なので通る。
      const chatStatus = await statusOf("lunch", { as: VIEWER, env });

      expect([first.status, second.status, chatStatus]).toStrictEqual([
        200, 429, 200,
      ]);
      expect({
        body: decodeJson(second.text),
        retryAfter: second.headers.get("retry-after"),
      }).toMatchObject({
        body: { error: "TooManyRequests" },
        retryAfter: "60",
      });
      expect([...image.counts.keys()]).toStrictEqual([`ai-image:${VIEWER}`]);
      expect([...text.counts.keys()]).toStrictEqual([`ai:${VIEWER}`]);
    });

    it("想定外の出力は 502（詳細は返さない）", async () => {
      await seedSite("lunch", "public");

      const outputs: readonly (() => AiOutput)[] = [
        () => ({ image: base64Of(Uint8Array.from([1, 2, 3, 4])) }),
        () => ({ image: "!!!not base64!!!" }),
        () => ({ unexpected: true }),
        () => bytesStream(Uint8Array.from([1, 2, 3, 4, 5])),
        () => {
          throw new Error("secret upstream detail");
        },
      ];

      const results = await Promise.all(
        outputs.map(async (output) => {
          const { ai } = fakeAi(output);

          return await draw("lunch", { as: VIEWER, env: imageEnv(ai) });
        })
      );

      expect(results.map(({ status }) => status)).toStrictEqual([
        502, 502, 502, 502, 502,
      ]);
      expect(decodeJson(results[0]?.text ?? "")).toStrictEqual({
        error: "UpstreamError",
        message: "upstream service failed",
      });
    });
  });

  describe("ストリーム本文上限と読み込み前レート制限", () => {
    it("Content-Length の無い巨大なチャット・画像生成リクエストはストリーム途中で打ち切って 413 を返す", async () => {
      await seedSite("lunch", "public");

      const { ai, calls } = fakeAi(() => ({
        image: base64Of(PNG),
        response: "ok",
      }));

      const token = await signer.sign(
        accessClaims(VIEWER, Math.floor(Date.now() / 1000))
      );

      const chatChunk = 8 * 1024;
      const chatStream = trackedStream(chatChunk, 64);

      const chatRes = await app.request(
        streamingPost(
          "https://lunch.example.test/_yoyou/api/ai/chat",
          {
            "Content-Type": "application/json",
            Cookie: `${SESSION_COOKIE}=${token}`,
            Origin: "https://lunch.example.test",
          },
          chatStream.stream
        ),
        undefined,
        { ...t.env, ...configured(ai) }
      );

      const imageChunk = 1024;
      const imageStream = trackedStream(imageChunk, 64);

      const imageRes = await app.request(
        streamingPost(
          "https://lunch.example.test/_yoyou/api/ai/image",
          {
            "Content-Length": "invalid-length",
            "Content-Type": "application/json",
            Cookie: `${SESSION_COOKIE}=${token}`,
            Origin: "https://lunch.example.test",
          },
          imageStream.stream
        ),
        undefined,
        { ...t.env, AI: ai, AI_IMAGE_MODEL: "@cf/test/image-model" }
      );

      expect({
        aiCalls: calls.length,
        chatCanceled: chatStream.state().canceled,
        chatEarlyStop:
          chatStream.state().pulls <= MAX_CHAT_BYTES / chatChunk + 1,
        chatStatus: chatRes.status,
        imageCanceled: imageStream.state().canceled,
        imageEarlyStop:
          imageStream.state().pulls <= MAX_IMAGE_BODY_BYTES / imageChunk + 1,
        imageStatus: imageRes.status,
      }).toStrictEqual({
        aiCalls: 0,
        chatCanceled: true,
        chatEarlyStop: true,
        chatStatus: 413,
        imageCanceled: true,
        imageEarlyStop: true,
        imageStatus: 413,
      });
    });

    it("本文読み込み前のレート制限に達するとストリームを読まずに 429 を返す", async () => {
      await seedSite("lunch", "public");

      const { ai, calls } = fakeAi(() => ({ response: "ok" }));

      const token = await signer.sign(
        accessClaims(VIEWER, Math.floor(Date.now() / 1000))
      );

      const fakeDoLimiter = {
        get: () => ({
          hit: async () =>
            await Promise.resolve({
              ok: false as const,
              resetAt: Date.now() + 45_000,
              retryAfter: 45,
            }),
        }),
        idFromName: (name: string) => name,
      };

      const chatStream = trackedStream(1024, 20);

      const res = await app.request(
        streamingPost(
          "https://lunch.example.test/_yoyou/api/ai/chat",
          {
            "Content-Type": "application/json",
            Cookie: `${SESSION_COOKIE}=${token}`,
            Origin: "https://lunch.example.test",
          },
          chatStream.stream
        ),
        undefined,
        {
          ...t.env,
          ...configured(ai),
          // SAFETY: checkRouteRate は idFromName と get(...).hit のみ呼ぶ。
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- 使うメソッドだけを持つ偽物
          RATE_LIMITER: fakeDoLimiter as unknown as Bindings["RATE_LIMITER"],
        }
      );

      expect({
        aiCalls: calls.length,
        pulls: chatStream.state().pulls,
        retryAfter: res.headers.get("retry-after"),
        status: res.status,
      }).toStrictEqual({
        aiCalls: 0,
        pulls: 0,
        retryAfter: "45",
        status: 429,
      });
    });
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
