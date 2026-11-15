/** AI（チャット補完・ストリーム・画像生成）。キーと使えるモデル（許可リスト）はプラットフォームが決める。 */
import { badResponse, errorFromBody, YoyouError } from "./errors.ts";
import { isJsonObject, isString, parseJson, trusted } from "./json.ts";
import type { JsonObject } from "./json.ts";
import { readEvents } from "./sse.ts";
import type { SseEvent } from "./sse.ts";
import { jsonRequest } from "./transport.ts";
import type { Transport } from "./transport.ts";

export interface ChatMessage {
  readonly role: "assistant" | "system" | "user";
  readonly content: string;
}

export interface Usage {
  readonly promptTokens: number;
  readonly completionTokens: number;
}

export interface ChatResult {
  readonly message: {
    readonly role: "assistant";
    readonly content: string;
  };
  readonly model: string;
  /** モデルが返さなければ null。 */
  readonly usage: Usage | null;
}

/** チャットの提供元。省略すると Workers AI。 */
export type AiProvider = "ollama" | "workers-ai";

export interface ChatOptions {
  /** 提供元。省略すると Workers AI。ollama はプラットフォームが設定しているときだけ使える（未設定は 503）。 */
  readonly provider?: AiProvider;
  /** モデル名。省略すると提供元の既定。プラットフォームの許可リストにないと 400。 */
  readonly model?: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
}

export interface StreamOptions extends ChatOptions {
  /** トークン数が届いたら呼ぶ（モデルが返すときだけ）。 */
  readonly onUsage?: (usage: Usage) => void;
}

/** 文字列なら user の 1 発言として送る。 */
export type ChatInput = string | readonly ChatMessage[];

export interface Ai {
  readonly chat: (
    input: ChatInput,
    options?: ChatOptions
  ) => Promise<ChatResult>;
  /** 応答の差分の文字列を順に返す。途中で失敗したら YoyouError を投げる。 */
  readonly stream: (
    input: ChatInput,
    options?: StreamOptions
  ) => AsyncIterable<string>;
  /** 画像を生成する。 */
  readonly image: (
    prompt: string,
    options?: { readonly seed?: number; readonly signal?: AbortSignal }
  ) => Promise<Blob>;
}

const isText = (input: ChatInput): input is string => typeof input === "string";

const chatRequest = (
  input: ChatInput,
  options: ChatOptions,
  stream: boolean
): RequestInit => ({
  ...jsonRequest(
    "POST",
    JSON.stringify({
      maxTokens: options.maxTokens,
      messages: isText(input) ? [{ content: input, role: "user" }] : input,
      model: options.model,
      provider: options.provider,
      stream,
      temperature: options.temperature,
    })
  ),
  signal: options.signal ?? null,
});

type StreamItem =
  | { readonly kind: "delta"; readonly text: string }
  | { readonly kind: "done" }
  | { readonly kind: "usage"; readonly usage: Usage }
  | { readonly kind: "skip" };

/** event の data（JSON のオブジェクト）。読めなければ BadResponse。 */
const parseData = (data: string): JsonObject => {
  const value = parseJson(data);

  if (!isJsonObject(value)) {
    throw badResponse(200, "ストリームの event が JSON ではありません");
  }

  return value;
};

/** 1 つの event を解釈する。error の event は YoyouError（502）を投げる。 */
const interpret = (event: SseEvent): StreamItem => {
  if (event.event === "error") {
    throw errorFromBody(
      parseData(event.data),
      { code: "UpstreamError", message: "AI の応答が途中で失敗しました" },
      502
    );
  }

  if (event.data === "[DONE]") {
    return { kind: "done" };
  }

  const body = parseData(event.data);

  if (isString(body.delta)) {
    return { kind: "delta", text: body.delta };
  }

  return isJsonObject(body.usage)
    ? { kind: "usage", usage: trusted<Usage>(body.usage) }
    : { kind: "skip" };
};

const interrupted = (): YoyouError =>
  new YoyouError({
    code: "StreamInterrupted",
    message: "AI の応答が終わる前に接続が切れました",
    status: 0,
  });

const streamChat = async function* streamChat(
  transport: Transport,
  input: ChatInput,
  options: StreamOptions
): AsyncGenerator<string> {
  const response = await transport.send(
    "/ai/chat",
    chatRequest(input, options, true)
  );

  if (response.body === null) {
    throw badResponse(response.status, "ストリームの本文がありません");
  }

  const reader = response.body.getReader();

  try {
    for await (const event of readEvents(reader)) {
      const item = interpret(event);

      if (item.kind === "done") {
        return;
      }

      if (item.kind === "delta") {
        yield item.text;
      } else if (item.kind === "usage") {
        options.onUsage?.(item.usage);
      }
    }

    throw interrupted();
  } finally {
    // 途中で抜けた（break・例外）ときは接続を切る。読み終えていれば何もしない。
    await reader.cancel().catch(() => null);
  }
};

export const createAi = (transport: Transport): Ai => ({
  chat: async (input, options = {}) =>
    await transport.json("/ai/chat", chatRequest(input, options, false)),
  image: async (prompt, options = {}) => {
    const response = await transport.send("/ai/image", {
      ...jsonRequest("POST", JSON.stringify({ prompt, seed: options.seed })),
      signal: options.signal ?? null,
    });

    if (!(response.headers.get("content-type") ?? "").startsWith("image/")) {
      throw badResponse(response.status, "応答が画像ではありません");
    }

    return await response.blob();
  },
  stream: (input, options = {}) => streamChat(transport, input, options),
});
