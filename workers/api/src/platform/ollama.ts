/**
 * AI の中継先のひとつ、Ollama Cloud（ollama.com のホスト型 API）。
 *
 * - 呼ぶのは POST https://ollama.com/api/chat。キー（OLLAMA_API_KEY）は API Worker の Secret に置き、
 *   Authorization: Bearer で付ける。ページやブラウザには渡さない
 * - stream の既定が true なので、毎回明示する。応答の長さは options.num_predict で頭打ちにする
 * - ストリームは NDJSON（1 行 1 つの JSON。最後の行が done: true でトークン数を持つ）。
 *   途中の失敗は {"error": "..."} の行で届く（ステータスは 200 のまま）
 * - thinking（考えている途中の文）は返さない。message.content だけを本文として扱う
 *
 * 公式の仕様: https://docs.ollama.com/api/chat ・ https://docs.ollama.com/api/authentication ・
 * https://docs.ollama.com/api/streaming ・ https://docs.ollama.com/api/errors
 */
import { Effect, Option, Schema } from "effect";

import { TooManyRequests, UpstreamError } from "../errors.ts";
import { deltaAndUsage, isErrorJson, SKIP } from "./ai-stream.ts";
import type { LineResult, StreamFormat, UsageView } from "./ai-stream.ts";

export const OLLAMA_CHAT_URL = "https://ollama.com/api/chat";

/** fetch の応答のうち使う部分（本文はバイト列のストリーム）。 */
export interface UpstreamResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly text: () => Promise<string>;
}

/** 外向きの fetch（テストでは差し替える）。 */
export type Fetcher = (
  url: string,
  init: RequestInit
) => Promise<UpstreamResponse>;

/** Ollama Cloud が 429 で Retry-After を返さなかったときに待たせる秒数。 */
const DEFAULT_RETRY_SECONDS = 60;

/** ログに残す上流のエラー本文の長さ。 */
const MAX_LOGGED_ERROR = 500;

interface OllamaMessage {
  readonly role: "assistant" | "system" | "user";
  readonly content: string;
}

/** /api/chat に送る本文（キー名は Ollama の API のまま）。 */
export interface OllamaChatRequest {
  readonly model: string;
  readonly messages: readonly OllamaMessage[];
  readonly stream: boolean;
  readonly options: {
    readonly num_predict: number;
    readonly temperature?: number;
  };
}

interface OllamaChatInput {
  readonly model: string;
  readonly messages: readonly OllamaMessage[];
  readonly maxTokens: number;
  readonly temperature: number | undefined;
  readonly stream: boolean;
}

export const ollamaRequest = (input: OllamaChatInput): OllamaChatRequest => ({
  messages: input.messages,
  model: input.model,
  options:
    input.temperature === undefined
      ? { num_predict: input.maxTokens }
      : { num_predict: input.maxTokens, temperature: input.temperature },
  stream: input.stream,
});

// --- 応答の形 ---------------------------------------------------------------

const Counts = {
  eval_count: Schema.optionalKey(Schema.Finite),
  prompt_eval_count: Schema.optionalKey(Schema.Finite),
};

const ChatResponse = Schema.Struct({
  ...Counts,
  message: Schema.Struct({ content: Schema.String }),
});

const StreamChunk = Schema.Struct({
  ...Counts,
  done: Schema.optionalKey(Schema.Boolean),
  message: Schema.optionalKey(
    Schema.Struct({ content: Schema.optionalKey(Schema.String) })
  ),
});

const decodeChatResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(ChatResponse)
);

const decodeChunk = Schema.decodeUnknownOption(
  Schema.fromJsonString(StreamChunk)
);

interface CountsValue {
  readonly eval_count?: number;
  readonly prompt_eval_count?: number;
}

/** トークン数（両方そろっているときだけ）。 */
const usageOf = (value: CountsValue): UsageView | null =>
  value.eval_count === undefined || value.prompt_eval_count === undefined
    ? null
    : {
        completionTokens: value.eval_count,
        promptTokens: value.prompt_eval_count,
      };

interface OllamaResult {
  readonly content: string;
  readonly usage: UsageView | null;
}

const unexpected = () =>
  new UpstreamError({ cause: "応答の形が想定外", operation: "ollama.parse" });

/** stream でない応答（JSON）を読み、本文とトークン数を取り出す。読めない・形が違えば 502。 */
export const readOllamaResult = (response: UpstreamResponse) =>
  Effect.tryPromise({
    catch: (cause) => new UpstreamError({ cause, operation: "ollama.read" }),
    try: async () => await response.text(),
  }).pipe(
    Effect.flatMap((text) =>
      Option.match(decodeChatResponse(text), {
        onNone: () => Effect.fail(unexpected()),
        onSome: (value): Effect.Effect<OllamaResult> =>
          Effect.succeed({
            content: value.message.content,
            usage: usageOf(value),
          }),
      })
    )
  );

/** NDJSON の 1 行（JSON）を送り直す event の列にする。読めない行は捨てる。 */
const translateChunk = (line: string): LineResult =>
  Option.match(decodeChunk(line), {
    onNone: () => SKIP,
    onSome: (chunk): LineResult => {
      const delta = chunk.message?.content ?? null;

      // トークン数は最後の行（done: true）にだけ載る。
      return chunk.done === true
        ? { end: "done", out: deltaAndUsage(delta, usageOf(chunk)) }
        : { out: deltaAndUsage(delta, null) };
    },
  });

/** NDJSON の 1 行。{"error": ...} は上流の失敗（詳細はログにだけ出す）。 */
const translateLine = (line: string): LineResult => {
  const text = line.trim();

  if (text === "") {
    return SKIP;
  }

  if (isErrorJson(text)) {
    console.error("ollama.stream: upstream returned an error line", text);

    return { end: "failed", out: "" };
  }

  return translateChunk(text);
};

/** Ollama のストリーム（NDJSON）。done: true の行が来ないまま閉じたら途中で切れたとみなす。 */
export const OLLAMA_STREAM: StreamFormat = {
  endOfInput: "failed",
  translateLine,
};

// --- 呼び出し ---------------------------------------------------------------

const retryAfterOf = (header: string | null): number => {
  const parsed = Number(header);

  return Number.isInteger(parsed) && parsed >= 1
    ? parsed
    : DEFAULT_RETRY_SECONDS;
};

/** 失敗の応答の本文を読む（ログ用。読めなければ空）。 */
const errorText = async (response: UpstreamResponse): Promise<string> => {
  try {
    const text = await response.text();

    return text.slice(0, MAX_LOGGED_ERROR);
  } catch {
    return "";
  }
};

/**
 * 2xx でない応答を失敗にする。429 は Ollama Cloud 側の利用上限なので 429 のまま返し、
 * それ以外（キーの誤り・モデルが無い・上流の障害）は 502（詳細はログにだけ出す）。
 */
const failureOf = (response: UpstreamResponse) =>
  Effect.promise(async () => await errorText(response)).pipe(
    Effect.flatMap(
      (text): Effect.Effect<never, TooManyRequests | UpstreamError> =>
        response.status === 429
          ? Effect.fail(
              new TooManyRequests({
                message:
                  "Ollama Cloud の利用上限に達しました。少し待ってから試してください",
                retryAfter: retryAfterOf(response.headers.get("retry-after")),
              })
            )
          : Effect.fail(
              new UpstreamError({
                cause: `status ${response.status}: ${text}`,
                operation: "ollama.chat",
              })
            )
    )
  );

/** /api/chat を呼ぶ。2xx の応答だけを返す。 */
export const callOllama = (
  fetcher: Fetcher,
  apiKey: string,
  body: OllamaChatRequest
) =>
  Effect.tryPromise({
    catch: (cause) => new UpstreamError({ cause, operation: "ollama.fetch" }),
    try: async () =>
      await fetcher(OLLAMA_CHAT_URL, {
        body: JSON.stringify(body),
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        method: "POST",
      }),
  }).pipe(
    Effect.flatMap((response) =>
      response.ok ? Effect.succeed(response) : failureOf(response)
    )
  );
