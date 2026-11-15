/**
 * AI の中継先の選び方（provider / model と許可リスト）と、Ollama Cloud への中継の結合テスト。
 * ローカルの D1（getPlatformProxy）の上で API Worker のアプリを動かし、Ollama Cloud への fetch・
 * Workers AI・Rate Limiting は記録する偽物に差し替える（実キーでの疎通はテストでは確かめない）。
 */
import { SESSION_COOKIE } from "@yoyou/access";
import { accessClaims, createSigner, fakeJwks } from "@yoyou/access/testing";
import type { TestSigner } from "@yoyou/access/testing";
import { Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../app.ts";
import type { AiBinding, Bindings, RateLimiter } from "../sites.ts";
import { startTestEnv } from "../testing/env.ts";
import type { TestEnv } from "../testing/env.ts";
import { normalizeLines } from "./ai-stream.ts";
import { OLLAMA_CHAT_URL, OLLAMA_STREAM } from "./ollama.ts";
import type { Fetcher } from "./ollama.ts";

const OWNER = "owner@example.test";
const VIEWER = "viewer@example.test";
const API_KEY = "test-ollama-key-do-not-leak";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

interface FetchCall {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Schema.Json;
}

/** 呼ばれた内容を記録し、決めた応答を返す fetch。 */
const fakeFetch = (respond: () => Response) => {
  const calls: FetchCall[] = [];

  const fetcher: Fetcher = async (url, init) => {
    calls.push({
      body: decodeJson(init.body),
      headers: new Headers(init.headers),
      url,
    });

    return await Promise.resolve(respond());
  };

  return { calls, fetcher };
};

const ndjson = (lines: readonly string[], status = 200) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const line of lines) {
          controller.enqueue(new TextEncoder().encode(line));
        }

        controller.close();
      },
    }),
    { headers: { "content-type": "application/x-ndjson" }, status }
  );

const OLLAMA_REPLY = {
  created_at: "2026-11-15T00:00:00Z",
  done: true,
  done_reason: "stop",
  eval_count: 7,
  message: { content: "やあ", role: "assistant", thinking: "考え中" },
  model: "gpt-oss:120b",
  prompt_eval_count: 12,
};

/** Workers AI の偽物（呼ばれた入力を記録する）。 */
const fakeAi = () => {
  const calls: { model: string; inputs: unknown }[] = [];

  const ai: AiBinding = {
    run: async (model, inputs) => {
      calls.push({ inputs, model });

      return await Promise.resolve({ response: "workers" });
    },
  };

  return { ai, calls };
};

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

const ollamaEnv = (extra: Partial<Bindings> = {}): Partial<Bindings> => ({
  OLLAMA_API_KEY: API_KEY,
  OLLAMA_MODEL: "gpt-oss:120b",
  OLLAMA_MODELS: "qwen3-coder:480b, gpt-oss:20b",
  ...extra,
});

const workersEnv = (ai: AiBinding, extra: Partial<Bindings> = {}) => ({
  AI: ai,
  AI_MODEL: "@cf/test/default",
  ...extra,
});

const ask = (extra: Readonly<Record<string, Schema.Json>> = {}) => ({
  messages: [{ content: "こんにちは", role: "user" }],
  ...extra,
});

interface Call {
  readonly as?: string;
  readonly body: Schema.Json;
  readonly env: Partial<Bindings>;
  readonly fetcher?: Fetcher;
}

interface Result {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

const readAll = async (stream: ReadableStream<Uint8Array>) =>
  await new Response(stream).text();

const streamOf = (chunks: readonly string[]) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }

      controller.close();
    },
  });

const ERROR_EVENT =
  'event: error\ndata: {"error":"UpstreamError","message":"upstream service failed"}\n\n';

describe("Ollama Cloud のストリーム（NDJSON → SSE）", () => {
  it("差分・最後の行のトークン数・[DONE] に揃える（行がチャンクの途中で切れてもよい）", async () => {
    const source = streamOf([
      '{"message":{"role":"assistant","content":"こん"},"done":false}\n{"message":{"role":"assi',
      'stant","content":"にちは"},"done":false}\n',
      '{"message":{"role":"assistant","content":"","thinking":"…"},"done":false}\n',
      "not json\n",
      '{"message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":3,"eval_count":2}\n',
    ]);

    await expect(readAll(normalizeLines(source, OLLAMA_STREAM))).resolves.toBe(
      [
        'data: {"delta":"こん"}',
        'data: {"delta":"にちは"}',
        'data: {"usage":{"completionTokens":2,"promptTokens":3}}',
        "data: [DONE]",
        "",
      ].join("\n\n")
    );
  });

  it("error の行が来たら event: error を送って止める", async () => {
    const source = streamOf([
      '{"message":{"content":"や"},"done":false}\n',
      '{"error":"an error was encountered while running the model"}\n',
      '{"message":{"content":"あ"},"done":true}\n',
    ]);

    await expect(readAll(normalizeLines(source, OLLAMA_STREAM))).resolves.toBe(
      `data: {"delta":"や"}\n\n${ERROR_EVENT}`
    );
  });

  it("done: true の行が来ないまま閉じたら途中で切れたとして event: error", async () => {
    const source = streamOf(['{"message":{"content":"や"},"done":false}']);

    await expect(readAll(normalizeLines(source, OLLAMA_STREAM))).resolves.toBe(
      `data: {"delta":"や"}\n\n${ERROR_EVENT}`
    );
  });

  it("ページが読むのをやめたら（切断）上流も止める", async () => {
    let cancelled = false;

    const source = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled = true;
      },
      pull: (controller) => {
        controller.enqueue(
          new TextEncoder().encode(
            '{"message":{"content":"や"},"done":false}\n'
          )
        );
      },
    });

    const reader = normalizeLines(source, OLLAMA_STREAM).getReader();

    await reader.read();
    await reader.cancel();

    expect(cancelled).toBeTruthy();
  });

  it("done の行にトークン数が無ければ usage は送らない", async () => {
    const source = streamOf(['{"message":{"content":"x"},"done":true}\n']);

    await expect(readAll(normalizeLines(source, OLLAMA_STREAM))).resolves.toBe(
      'data: {"delta":"x"}\n\ndata: [DONE]\n\n'
    );
  });
});

describe("AI の中継先とモデルの選び方", () => {
  let t: TestEnv;
  let signer: TestSigner;

  beforeAll(async () => {
    t = await startTestEnv();
    signer = await createSigner("ollama-test-key");
  });

  beforeEach(async () => {
    await t.reset();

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

  const chat = async (call: Call): Promise<Result> => {
    const headers = new Headers({
      "Content-Type": "application/json",
      Origin: "https://lunch.example.test",
    });

    if (call.as !== undefined) {
      const jwt = await signer.sign(
        accessClaims(call.as, Math.floor(Date.now() / 1000))
      );

      headers.set("Cookie", `${SESSION_COOKIE}=${jwt}`);
    }

    const app = createApp({
      keyStore: fakeJwks([signer.jwk]).keyStore,
      upstreamFetch:
        call.fetcher ??
        (async () => await Promise.reject(new Error("fetch は呼ばれないはず"))),
    });

    const res = await app.request(
      "https://lunch.example.test/_yoyou/api/ai/chat",
      { body: JSON.stringify(call.body), headers, method: "POST" },
      { ...t.env, ...call.env }
    );

    return { headers: res.headers, status: res.status, text: await res.text() };
  };

  describe("Workers AI", () => {
    it("model が無ければ AI_MODEL、AI_MODELS にあるモデルは選べる", async () => {
      const { ai, calls } = fakeAi();
      const env = workersEnv(ai, { AI_MODELS: "@cf/test/a, @cf/test/b" });

      const results = await Promise.all([
        chat({ as: VIEWER, body: ask(), env }),
        chat({ as: VIEWER, body: ask({ provider: "workers-ai" }), env }),
        chat({ as: VIEWER, body: ask({ model: "@cf/test/b" }), env }),
        chat({
          as: VIEWER,
          body: ask({ model: "@cf/test/default", provider: "workers-ai" }),
          env,
        }),
      ]);

      expect(results.map(({ status }) => status)).toStrictEqual([
        200, 200, 200, 200,
      ]);
      expect(calls.map(({ model }) => model).toSorted()).toStrictEqual([
        "@cf/test/b",
        "@cf/test/default",
        "@cf/test/default",
        "@cf/test/default",
      ]);
      expect(decodeJson(results[2]?.text ?? "")).toMatchObject({
        model: "@cf/test/b",
      });
    });

    it("許可リストに無いモデル・知らない provider は 400（AI は呼ばない）", async () => {
      const { ai, calls } = fakeAi();

      const results = await Promise.all([
        chat({
          as: VIEWER,
          body: ask({ model: "@cf/other/model" }),
          env: workersEnv(ai),
        }),
        chat({
          as: VIEWER,
          body: ask({ model: "@cf/other/model" }),
          env: workersEnv(ai, { AI_MODELS: "@cf/test/a" }),
        }),
        chat({
          as: VIEWER,
          body: ask({ provider: "openai" }),
          env: workersEnv(ai),
        }),
        chat({ as: VIEWER, body: ask({ model: "" }), env: workersEnv(ai) }),
        chat({
          as: VIEWER,
          body: ask({ model: "x".repeat(201) }),
          env: workersEnv(ai),
        }),
      ]);

      expect(results.map(({ status }) => status)).toStrictEqual([
        400, 400, 400, 400, 400,
      ]);
      expect(decodeJson(results[1]?.text ?? "")).toStrictEqual({
        error: "BadRequest",
        message:
          "Workers AI ではモデル @cf/other/model を使えません（使えるのは @cf/test/default, @cf/test/a）",
      });
      expect(calls).toHaveLength(0);
    });
  });

  describe("Ollama Cloud", () => {
    it("キーを Bearer で付けて /api/chat を呼び、応答を揃えて返す（キーは応答に出さない）", async () => {
      const { calls, fetcher } = fakeFetch(() => Response.json(OLLAMA_REPLY));

      const res = await chat({
        as: VIEWER,
        body: {
          maxTokens: 100_000,
          messages: [
            { content: "短く答えて", role: "system" },
            { content: "こんにちは", role: "user" },
          ],
          provider: "ollama",
          temperature: 0.3,
        },
        env: ollamaEnv({ AI_MAX_TOKENS: "256" }),
        fetcher,
      });

      expect({
        body: decodeJson(res.text),
        cache: res.headers.get("cache-control"),
        status: res.status,
      }).toStrictEqual({
        body: {
          message: { content: "やあ", role: "assistant" },
          model: "gpt-oss:120b",
          usage: { completionTokens: 7, promptTokens: 12 },
        },
        cache: "private, no-store",
        status: 200,
      });
      expect(
        calls.map(({ body, headers, url }) => ({
          authorization: headers.get("authorization"),
          body,
          contentType: headers.get("content-type"),
          url,
        }))
      ).toStrictEqual([
        {
          authorization: `Bearer ${API_KEY}`,
          body: {
            messages: [
              { content: "短く答えて", role: "system" },
              { content: "こんにちは", role: "user" },
            ],
            model: "gpt-oss:120b",
            options: { num_predict: 256, temperature: 0.3 },
            stream: false,
          },
          contentType: "application/json",
          url: OLLAMA_CHAT_URL,
        },
      ]);
      expect(res.text).not.toContain(API_KEY);
    });

    it("OLLAMA_MODELS のモデルは選べ、許可リストに無いモデルは 400（Ollama は呼ばない）", async () => {
      const { calls, fetcher } = fakeFetch(() =>
        Response.json({ ...OLLAMA_REPLY, prompt_eval_count: undefined })
      );

      const chosen = await chat({
        as: VIEWER,
        body: ask({ model: "gpt-oss:20b", provider: "ollama" }),
        env: ollamaEnv(),
        fetcher,
      });

      const rejected = await chat({
        as: VIEWER,
        body: ask({ model: "llama3:latest", provider: "ollama" }),
        env: ollamaEnv(),
        fetcher,
      });

      expect({
        chosen: decodeJson(chosen.text),
        rejected: rejected.status,
      }).toStrictEqual({
        chosen: {
          message: { content: "やあ", role: "assistant" },
          model: "gpt-oss:20b",
          usage: null,
        },
        rejected: 400,
      });
      expect(calls.map(({ body }) => body)).toMatchObject([
        { model: "gpt-oss:20b", options: { num_predict: 1024 } },
      ]);
    });

    it("OLLAMA_MODEL が空なら OLLAMA_MODELS の先頭が既定", async () => {
      const { calls, fetcher } = fakeFetch(() => Response.json(OLLAMA_REPLY));

      await chat({
        as: VIEWER,
        body: ask({ provider: "ollama" }),
        env: ollamaEnv({ OLLAMA_MODEL: "" }),
        fetcher,
      });

      expect(calls[0]?.body).toMatchObject({ model: "qwen3-coder:480b" });
    });

    it("キーかモデルが無ければ 503 と理由（Ollama は呼ばない）", async () => {
      const { calls, fetcher } = fakeFetch(() => Response.json(OLLAMA_REPLY));

      const results = await Promise.all(
        [
          ollamaEnv({ OLLAMA_API_KEY: undefined }),
          ollamaEnv({ OLLAMA_API_KEY: " " }),
          ollamaEnv({ OLLAMA_MODEL: "", OLLAMA_MODELS: " , " }),
        ].map(
          async (env) =>
            await chat({
              as: VIEWER,
              body: ask({ provider: "ollama" }),
              env,
              fetcher,
            })
        )
      );

      expect(
        results.map(({ status, text }) => ({ body: decodeJson(text), status }))
      ).toStrictEqual([
        {
          body: {
            error: "NotConfigured",
            message:
              "Ollama Cloud は設定されていません（API Worker に OLLAMA_API_KEY がありません）",
          },
          status: 503,
        },
        {
          body: {
            error: "NotConfigured",
            message:
              "Ollama Cloud は設定されていません（API Worker に OLLAMA_API_KEY がありません）",
          },
          status: 503,
        },
        {
          body: {
            error: "NotConfigured",
            message:
              "Ollama Cloud のモデルが設定されていません（OLLAMA_MODEL / OLLAMA_MODELS）",
          },
          status: 503,
        },
      ]);
      expect(calls).toHaveLength(0);
    });

    it("Workers AI が無い環境でも Ollama は使える", async () => {
      const { fetcher } = fakeFetch(() => Response.json(OLLAMA_REPLY));

      const res = await chat({
        as: VIEWER,
        body: ask({ provider: "ollama" }),
        env: ollamaEnv({ AI: undefined, AI_MODEL: "" }),
        fetcher,
      });

      expect(res.status).toBe(200);
    });

    it("stream: true なら NDJSON を SSE に揃えて返す", async () => {
      const { calls, fetcher } = fakeFetch(() =>
        ndjson([
          '{"message":{"role":"assistant","content":"や"},"done":false}\n',
          '{"message":{"role":"assistant","content":"あ"},"done":false}\n{"message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":4,"eval_count":2}\n',
        ])
      );

      const res = await chat({
        as: VIEWER,
        body: ask({ provider: "ollama", stream: true }),
        env: ollamaEnv(),
        fetcher,
      });

      expect({
        status: res.status,
        stream: calls[0]?.body,
        text: res.text,
        type: res.headers.get("content-type"),
      }).toMatchObject({
        status: 200,
        stream: { stream: true },
        text: 'data: {"delta":"や"}\n\ndata: {"delta":"あ"}\n\ndata: {"usage":{"completionTokens":2,"promptTokens":4}}\n\ndata: [DONE]\n\n',
        type: "text/event-stream; charset=utf-8",
      });
    });

    it("ストリームの途中のエラーの行は event: error（詳細は返さない）", async () => {
      const { fetcher } = fakeFetch(() =>
        ndjson([
          '{"message":{"content":"や"},"done":false}\n',
          '{"error":"secret upstream detail"}\n',
        ])
      );

      const res = await chat({
        as: VIEWER,
        body: ask({ provider: "ollama", stream: true }),
        env: ollamaEnv(),
        fetcher,
      });

      expect(res.text).toBe(`data: {"delta":"や"}\n\n${ERROR_EVENT}`);
    });

    it("上流の失敗は 502（詳細は返さない）、上流の 429 は 429 と Retry-After", async () => {
      const responses: readonly (() => Response)[] = [
        () => Response.json({ error: "unauthorized secret" }, { status: 401 }),
        () => Response.json({ error: "model not found" }, { status: 404 }),
        () => Response.json({ error: "boom" }, { status: 500 }),
        () => Response.json({ unexpected: true }),
        () => new Response("not json"),
        () => {
          throw new Error("secret network detail");
        },
      ];

      const failed = await Promise.all(
        responses.map(async (respond) => {
          const { fetcher } = fakeFetch(respond);

          return await chat({
            as: VIEWER,
            body: ask({ provider: "ollama" }),
            env: ollamaEnv(),
            fetcher,
          });
        })
      );

      const limited = await Promise.all(
        (
          [{ "retry-after": "17" }, {}] as const satisfies readonly Record<
            string,
            string
          >[]
        ).map(async (headers) => {
          const { fetcher } = fakeFetch(() =>
            Response.json({ error: "rate limited" }, { headers, status: 429 })
          );

          return await chat({
            as: VIEWER,
            body: ask({ provider: "ollama" }),
            env: ollamaEnv(),
            fetcher,
          });
        })
      );

      expect(failed.map(({ status }) => status)).toStrictEqual([
        502, 502, 502, 502, 502, 502,
      ]);
      expect(failed.map(({ text }) => decodeJson(text))).toStrictEqual(
        failed.map(() => ({
          error: "UpstreamError",
          message: "upstream service failed",
        }))
      );
      expect(
        limited.map(({ headers, status, text }) => ({
          error: decodeJson(text),
          retryAfter: headers.get("retry-after"),
          status,
        }))
      ).toMatchObject([
        { error: { error: "TooManyRequests" }, retryAfter: "17", status: 429 },
        { error: { error: "TooManyRequests" }, retryAfter: "60", status: 429 },
      ]);
    });

    it("400・503 は回数を数えず、ストリームでも上流が始まる前の失敗は JSON の 502", async () => {
      const { counts, limiter } = fakeLimiter(100);

      const { fetcher } = fakeFetch(() =>
        Response.json({ error: "boom" }, { status: 500 })
      );

      const rejected = await Promise.all(
        [
          ollamaEnv({ OLLAMA_RATE_LIMIT: limiter }),
          ollamaEnv({ OLLAMA_API_KEY: "", OLLAMA_RATE_LIMIT: limiter }),
        ].map(
          async (env, index) =>
            await chat({
              as: VIEWER,
              body: ask({
                model: index === 0 ? "not-allowed" : "gpt-oss:120b",
                provider: "ollama",
              }),
              env,
              fetcher,
            })
        )
      );

      const failed = await chat({
        as: VIEWER,
        body: ask({ provider: "ollama", stream: true }),
        env: ollamaEnv(),
        fetcher,
      });

      expect({
        counted: counts.size,
        failed: {
          body: decodeJson(failed.text),
          status: failed.status,
          type: failed.headers.get("content-type"),
        },
        rejected: rejected.map(({ status }) => status),
      }).toStrictEqual({
        counted: 0,
        failed: {
          body: { error: "UpstreamError", message: "upstream service failed" },
          status: 502,
          type: "application/json",
        },
        rejected: [400, 503],
      });
    });

    it("匿名は 401（Ollama は呼ばない）", async () => {
      const { calls, fetcher } = fakeFetch(() => Response.json(OLLAMA_REPLY));

      const res = await chat({
        body: ask({ provider: "ollama" }),
        env: ollamaEnv(),
        fetcher,
      });

      expect(res.status).toBe(401);
      expect(calls).toHaveLength(0);
    });

    it("回数は OLLAMA_RATE_LIMIT があればその枠、無ければ AI_RATE_LIMIT の枠で数える", async () => {
      const { fetcher } = fakeFetch(() => Response.json(OLLAMA_REPLY));
      const own = fakeLimiter(1);
      const shared = fakeLimiter(1);

      const separate = ollamaEnv({
        AI_RATE_LIMIT: shared.limiter,
        OLLAMA_RATE_LIMIT: own.limiter,
      });

      const statuses = [
        await chat({
          as: VIEWER,
          body: ask({ provider: "ollama" }),
          env: separate,
          fetcher,
        }),
        await chat({
          as: VIEWER,
          body: ask({ provider: "ollama" }),
          env: separate,
          fetcher,
        }),
      ].map(({ status }) => status);

      const fallback = fakeLimiter(1);
      const sharedEnv = ollamaEnv({ AI_RATE_LIMIT: fallback.limiter });

      const fallbackStatuses = [
        await chat({
          as: VIEWER,
          body: ask({ provider: "ollama" }),
          env: sharedEnv,
          fetcher,
        }),
        await chat({
          as: VIEWER,
          body: ask({ provider: "ollama" }),
          env: sharedEnv,
          fetcher,
        }),
      ].map(({ status }) => status);

      expect({
        fallback: [...fallback.counts.keys()],
        fallbackStatuses,
        own: [...own.counts.keys()],
        shared: [...shared.counts.keys()],
        statuses,
      }).toStrictEqual({
        fallback: [`ai:${VIEWER}`],
        fallbackStatuses: [200, 429],
        own: [`ollama:${VIEWER}`],
        shared: [],
        statuses: [200, 429],
      });
    });
  });
});
