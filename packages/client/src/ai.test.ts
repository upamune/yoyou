/** AI: チャット・ストリーム（SSE の解析）・画像生成。 */
import { describe, expect, it } from "vitest";

import type { Usage } from "./ai.ts";
import { YoyouError } from "./errors.ts";
import { parseEventBlock } from "./sse.ts";
import {
  bodyJson,
  createTestClient,
  errorResponse,
  jsonResponse,
  sseResponse,
} from "./testing/fakes.ts";

/** ストリームを最後まで読み、差分と、投げられたエラー（あれば）を返す。 */
const drain = async (
  stream: AsyncIterable<string>
): Promise<{ deltas: string[]; error: unknown }> => {
  const deltas: string[] = [];

  try {
    for await (const delta of stream) {
      deltas.push(delta);
    }
  } catch (error) {
    return { deltas, error };
  }

  return { deltas, error: null };
};

describe("chat", () => {
  it("文字列は user の 1 発言にして、stream: false で送る", async () => {
    const { client, fetch } = createTestClient();

    const result = {
      message: { content: "カレー", role: "assistant" },
      model: "m",
      usage: null,
    };

    fetch.respond(jsonResponse(result));

    await expect(
      client.ai.chat("お昼は？", { maxTokens: 50, temperature: 0.2 })
    ).resolves.toStrictEqual(result);
    expect(fetch.last()).toMatchObject({
      method: "POST",
      url: "/_yoyou/api/ai/chat",
    });
    expect(bodyJson(fetch.last())).toStrictEqual({
      maxTokens: 50,
      messages: [{ content: "お昼は？", role: "user" }],
      stream: false,
      temperature: 0.2,
    });
  });

  it("発言の配列はそのまま送り、signal を fetch に渡す", async () => {
    const { client, fetch } = createTestClient();
    const controller = new AbortController();

    const messages = [
      { content: "短く", role: "system" },
      { content: "候補を 3 つ", role: "user" },
    ] as const;

    await client.ai.chat(messages, { signal: controller.signal });

    expect(bodyJson(fetch.last())).toStrictEqual({ messages, stream: false });
    expect(fetch.last().signal).toBe(controller.signal);
  });
});

describe("provider と model", () => {
  const result = {
    message: { content: "ok", role: "assistant" },
    model: "gpt-oss:120b",
    usage: null,
  };

  it("chat は provider と model を送る", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(jsonResponse(result));
    await client.ai.chat("やあ", { model: "gpt-oss:120b", provider: "ollama" });

    expect(bodyJson(fetch.last())).toStrictEqual({
      messages: [{ content: "やあ", role: "user" }],
      model: "gpt-oss:120b",
      provider: "ollama",
      stream: false,
    });
  });

  it("stream は provider と model を送る", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(sseResponse(['data: {"delta":"a"}\n\n', "data: [DONE]\n\n"]));

    const drained = await drain(
      client.ai.stream("やあ", { model: "m", provider: "workers-ai" })
    );

    expect(drained.deltas).toStrictEqual(["a"]);
    expect(bodyJson(fetch.last())).toMatchObject({
      model: "m",
      provider: "workers-ai",
      stream: true,
    });
  });

  it("省略したらどちらのキーも送らない", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(jsonResponse(result));
    await client.ai.chat("やあ");

    const body = bodyJson(fetch.last());

    expect(body).not.toHaveProperty("provider");
    expect(body).not.toHaveProperty("model");
  });
});

describe("stream", () => {
  it("チャンクの境目が event や文字の途中でも、差分を順に返し usage を知らせる", async () => {
    const { client, fetch } = createTestClient();
    const usages: Usage[] = [];

    const body = [
      'data: {"delta":"こん"}\n\n',
      'data: {"delta":"にちは"}\n\ndata: {"usage":{"promptTokens":3,"completionTokens":2}}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    // バイト列で切って、event・行・マルチバイト文字（「こ」は 3 バイト）の途中にも境目を作る。
    const bytes = new TextEncoder().encode(body);
    const cuts = [0, 9, 17, 25, 26, 44, 70, bytes.length];

    const chunks = cuts
      .slice(1)
      .map((end, index) => bytes.slice(cuts[index], end));

    fetch.respond(sseResponse(chunks));

    const result = await drain(
      client.ai.stream("挨拶して", {
        onUsage: (usage) => {
          usages.push(usage);
        },
      })
    );

    expect(result).toStrictEqual({ deltas: ["こん", "にちは"], error: null });
    expect(usages).toStrictEqual([{ completionTokens: 2, promptTokens: 3 }]);
    expect(bodyJson(fetch.last())).toMatchObject({ stream: true });
  });

  it("読んでいる途中の中断は、YoyouError で包まずに AbortError のまま投げる", async () => {
    const { client, fetch } = createTestClient();
    const abort = new DOMException("中断", "AbortError");

    fetch.respond(sseResponse(['data: {"delta":"a"}\n\n'], { error: abort }));

    const result = await drain(client.ai.stream("x"));

    expect(result.deltas).toStrictEqual(["a"]);
    expect(result.error).toBe(abort);
  });

  it("CRLF の改行と、行の途中で切れたチャンクも読める", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(
      sseResponse([
        'data: {"del',
        'ta":"a"}\r',
        '\n\r\ndata: {"delta":"b"}\r\n\r\n',
        "data: [DONE]\r\n\r\n",
      ])
    );

    await expect(drain(client.ai.stream("x"))).resolves.toStrictEqual({
      deltas: ["a", "b"],
      error: null,
    });
  });

  it("event: error が来たら、それまでの差分のあとに YoyouError（502）を投げる", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(
      sseResponse([
        'data: {"delta":"途中"}\n\n',
        'event: error\ndata: {"error":"UpstreamError","message":"upstream service failed"}\n\n',
      ])
    );

    const { deltas, error } = await drain(client.ai.stream("x"));

    expect(deltas).toStrictEqual(["途中"]);
    expect(error).toBeInstanceOf(YoyouError);
    expect(error).toMatchObject({
      code: "UpstreamError",
      message: "upstream service failed",
      status: 502,
    });
  });

  it("[DONE] の前に閉じたら StreamInterrupted", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(sseResponse(['data: {"delta":"a"}\n\n', 'data: {"delta"']));

    await expect(drain(client.ai.stream("x"))).resolves.toMatchObject({
      deltas: ["a"],
      error: { code: "StreamInterrupted", status: 0 },
    });
  });

  it("読み出しが失敗したら NetworkError", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(
      sseResponse(['data: {"delta":"a"}\n\n'], { error: new Error("reset") })
    );

    await expect(drain(client.ai.stream("x"))).resolves.toMatchObject({
      deltas: ["a"],
      error: { code: "NetworkError", status: 0 },
    });
  });

  it("壊れた data は BadResponse", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(sseResponse(["data: {oops\n\n"]));

    await expect(drain(client.ai.stream("x"))).resolves.toMatchObject({
      error: { code: "BadResponse" },
    });
  });

  it("失敗の応答（429 など）は最初の読み出しで投げる", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(
      errorResponse(429, "TooManyRequests", "多すぎます", {
        "retry-after": "60",
      })
    );

    await expect(drain(client.ai.stream("x"))).resolves.toMatchObject({
      deltas: [],
      error: { code: "TooManyRequests", retryAfter: 60, status: 429 },
    });
  });

  it("途中で抜けたら本文の読み出しをやめる", async () => {
    const { client, fetch } = createTestClient();
    let cancelled = false;
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled = true;
      },
      start: (controller) => {
        controller.enqueue(encoder.encode('data: {"delta":"a"}\n\n'));
      },
    });

    fetch.respond(
      new Response(stream, { headers: { "content-type": "text/event-stream" } })
    );

    const iterator = client.ai.stream("x")[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toStrictEqual({
      done: false,
      value: "a",
    });
    await iterator.return?.();

    expect(cancelled).toBeTruthy();
  });
});

describe(parseEventBlock, () => {
  it("コメント行を無視し、複数の data 行を改行でつなぐ（コロンの後の空白は 1 つだけ落とす）", () => {
    expect(
      parseEventBlock(": keep-alive\nevent:custom\ndata:a\ndata:  b")
    ).toStrictEqual({ data: "a\n b", event: "custom" });
  });

  it("data の無いブロックは null", () => {
    expect(parseEventBlock(": comment only")).toBeNull();
  });
});

describe("image", () => {
  it("prompt と seed を送り、画像を Blob で返す", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(
      new Response(new Uint8Array([0x89, 0x50]), {
        headers: { "content-type": "image/png" },
      })
    );

    const blob = await client.ai.image("お弁当", { seed: 42 });

    expect(blob.size).toBe(2);
    expect(fetch.last().url).toBe("/_yoyou/api/ai/image");
    expect(bodyJson(fetch.last())).toStrictEqual({
      prompt: "お弁当",
      seed: 42,
    });
  });

  it("画像でない応答は BadResponse", async () => {
    const { client, fetch } = createTestClient();

    fetch.respond(jsonResponse({ ok: true }));

    await expect(client.ai.image("x")).rejects.toMatchObject({
      code: "BadResponse",
    });
  });
});
