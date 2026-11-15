/**
 * AI: ブラウザから LLM を呼ぶためのプロキシ（Workers AI。SPEC 1.3 / 2）。
 *
 * モデル・キー・上限はすべてプラットフォーム側の設定（AI バインディングと環境変数）で決まり、
 * サイトのページは会話（messages）を渡すだけ。費用がかかるので、使えるのはサイトを読めて
 * ログインしている閲覧者（書き込みと同じ線引き）だけにし、次の上限を置く。
 *
 * - 本文の大きさ（MAX_CHAT_BYTES）とメッセージ数（MAX_MESSAGES）
 * - 応答の長さ（AI_MAX_TOKENS。ページが maxTokens で求めても、これより長くはしない）
 * - 回数（AI_RATE_LIMIT。閲覧者ごと、全サイト合わせて。wrangler.jsonc の ratelimits で決める）
 *
 * 応答はモデルによって形が違うので、本文の文字列（とトークン数）だけを取り出して揃える。
 * stream: true なら Server-Sent Events で、差分を data: {"delta": "..."} で送り、
 * 最後に data: [DONE] を送る。
 */
import { Effect, Option, Schema } from "effect";

import {
  NotConfigured,
  PayloadTooLarge,
  TooManyRequests,
  UpstreamError,
} from "../errors";
import { decode } from "../http";
import type { AiBinding, AiInputs, AiOutput, Bindings } from "../sites";
import { requireWrite } from "./viewer";
import type { PlatformContext } from "./viewer";

/** 本文の上限（UTF-8 のバイト数）。会話の履歴を送り続けても足りる程度で、巨大な入力は断る。 */
const MAX_CHAT_BYTES = 64 * 1024;

const MAX_MESSAGES = 50;

/** AI_MAX_TOKENS が無い・不正なときの、応答の長さの上限。 */
const DEFAULT_MAX_TOKENS = 1024;

/** レート制限を超えたときに待たせる秒数（Rate Limiting の期間は 60 秒）。 */
const RATE_LIMIT_RETRY_SECONDS = 60;

const Message = Schema.Struct({
  content: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  role: Schema.Literals(["system", "user", "assistant"]),
});

const ChatBody = Schema.Struct({
  maxTokens: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)))
  ),
  messages: Schema.Array(Message).pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MESSAGES))
  ),
  stream: Schema.optionalKey(Schema.Boolean),
  temperature: Schema.optionalKey(
    Schema.Finite.pipe(
      Schema.check(Schema.isBetween({ maximum: 2, minimum: 0 }))
    )
  ),
});

type Chat = typeof ChatBody.Type;

const tooLarge = () =>
  new PayloadTooLarge({ message: `本文は ${MAX_CHAT_BYTES} バイトまで` });

/** Content-Length が上限を超えていれば本文を読む前に断る。 */
export const checkChatLength = (header: string | undefined) =>
  Number(header ?? 0) > MAX_CHAT_BYTES ? Effect.fail(tooLarge()) : Effect.void;

/** 読んだ本文を大きさと形で確かめる（Content-Length が無い送り方もあるので読んだあとにも見る）。 */
export const parseChat = (text: string) =>
  Effect.gen(function* parse() {
    if (new TextEncoder().encode(text).byteLength > MAX_CHAT_BYTES) {
      return yield* tooLarge();
    }

    return yield* decode(Schema.fromJsonString(ChatBody))(text);
  });

interface AiConfig {
  readonly ai: AiBinding;
  readonly model: string;
  readonly maxTokens: number;
  readonly gateway: string | null;
}

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const parsed = Number(raw);

  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
};

/** バインディングとモデルが揃っていなければ 503（運用者が AI を切っている）。 */
const readAiConfig = (env: Bindings) => {
  const model = (env.AI_MODEL ?? "").trim();
  const gateway = (env.AI_GATEWAY_ID ?? "").trim();

  return env.AI === undefined || model === ""
    ? Effect.fail(new NotConfigured({ message: "AI は設定されていません" }))
    : Effect.succeed<AiConfig>({
        ai: env.AI,
        gateway: gateway === "" ? null : gateway,
        maxTokens: positiveInt(env.AI_MAX_TOKENS, DEFAULT_MAX_TOKENS),
        model,
      });
};

/** 閲覧者ごと（全サイト合わせて）の回数を数える。バインディングが無ければ数えない。 */
const checkRate = (env: Bindings, email: string) => {
  const limiter = env.AI_RATE_LIMIT;

  if (limiter === undefined) {
    return Effect.void;
  }

  return Effect.tryPromise({
    catch: (cause) => new UpstreamError({ cause, operation: "ai.ratelimit" }),
    try: async () => await limiter.limit({ key: `ai:${email}` }),
  }).pipe(
    Effect.flatMap(({ success }) =>
      success
        ? Effect.void
        : Effect.fail(
            new TooManyRequests({
              message:
                "AI の呼び出し回数の上限に達しました。少し待ってから試してください",
              retryAfter: RATE_LIMIT_RETRY_SECONDS,
            })
          )
    )
  );
};

// --- Workers AI の応答の形（モデルによって違う） ----------------------------

/** stream でないときの応答（JSON）。 */
type AiJson = Exclude<AiOutput, ReadableStream<Uint8Array>>;

const Usage = Schema.Struct({
  completion_tokens: Schema.Finite,
  prompt_tokens: Schema.Finite,
});

const TextResult = Schema.Union([
  // Llama などの従来の形
  Schema.Struct({ response: Schema.String }),
  // OpenAI 互換の形
  Schema.Struct({
    choices: Schema.NonEmptyArray(
      Schema.Struct({ message: Schema.Struct({ content: Schema.String }) })
    ),
  }),
]);

const decodeText = Schema.decodeUnknownOption(TextResult);
const WithUsage = Schema.Struct({ usage: Usage });
const decodeUsage = Schema.decodeUnknownOption(WithUsage);

const DeltaChunk = Schema.Union([
  Schema.Struct({ response: Schema.String }),
  Schema.Struct({
    choices: Schema.NonEmptyArray(
      Schema.Struct({
        delta: Schema.Struct({
          content: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      })
    ),
  }),
]);

/** ストリームの data は JSON の文字列なので、文字列から直接読む。 */
const decodeDeltaLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(DeltaChunk)
);

const decodeUsageLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(WithUsage)
);

interface UsageView {
  readonly completionTokens: number;
  readonly promptTokens: number;
}

/** トークン数を応答の形（camelCase）にする。モデルが返さなければ null。 */
const usageFrom = (
  decoded: Option.Option<typeof WithUsage.Type>
): UsageView | null =>
  Option.match(decoded, {
    onNone: () => null,
    onSome: ({ usage }) => ({
      completionTokens: usage.completion_tokens,
      promptTokens: usage.prompt_tokens,
    }),
  });

/** 応答から本文を取り出す。どの形にも当てはまらなければ null。 */
export const extractText = (result: AiJson): string | null =>
  Option.match(decodeText(result), {
    onNone: () => null,
    onSome: (value) =>
      "response" in value ? value.response : value.choices[0].message.content,
  });

/** ストリームの 1 つの data（JSON の文字列）から差分を取り出す。 */
export const extractDelta = (payload: string): string | null =>
  Option.match(decodeDeltaLine(payload), {
    onNone: () => null,
    onSome: (value) =>
      "response" in value
        ? value.response
        : (value.choices[0].delta.content ?? null),
  });

type StreamEvent = { readonly delta: string } | { readonly usage: UsageView };

const sse = (event: StreamEvent): string =>
  `data: ${JSON.stringify(event)}\n\n`;

/** Server-Sent Events の 1 行（data: ...）を、送り直す event の列にする。 */
const translateLine = (line: string): string => {
  if (!line.startsWith("data:")) {
    return "";
  }

  const payload = line.slice("data:".length).trim();

  if (payload === "" || payload === "[DONE]") {
    return "";
  }

  const delta = extractDelta(payload);

  const usage = usageFrom(decodeUsageLine(payload));

  return (
    (delta === null || delta === "" ? "" : sse({ delta })) +
    (usage === null ? "" : sse({ usage }))
  );
};

/**
 * Workers AI のストリーム（モデルごとの形の SSE）を、{ delta } / { usage } と
 * 最後の [DONE] だけの SSE に揃える。
 */
export const normalizeStream = (
  source: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> => {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  const drain = (
    controller: TransformStreamDefaultController<Uint8Array>,
    final: boolean
  ) => {
    const lines = buffer.split(/\r?\n/u);
    buffer = final ? "" : (lines.pop() ?? "");
    const out = lines.map(translateLine).join("");

    if (out !== "") {
      controller.enqueue(encoder.encode(out));
    }
  };

  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush: (controller) => {
        buffer += decoder.decode();
        drain(controller, true);
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      },
      transform: (chunk, controller) => {
        buffer += decoder.decode(chunk, { stream: true });
        drain(controller, false);
      },
    })
  );
};

/** Workers AI に渡す入力。maxTokens は AI_MAX_TOKENS で頭打ちにする。 */
const inputsFor = (config: AiConfig, chat: Chat, stream: boolean): AiInputs => {
  const inputs: AiInputs = {
    max_tokens: Math.min(chat.maxTokens ?? config.maxTokens, config.maxTokens),
    messages: chat.messages,
    stream,
  };

  return chat.temperature === undefined
    ? inputs
    : { ...inputs, temperature: chat.temperature };
};

const runModel = (config: AiConfig, chat: Chat, stream: boolean) =>
  Effect.tryPromise({
    catch: (cause) => new UpstreamError({ cause, operation: "ai.run" }),
    try: async () =>
      await config.ai.run(
        config.model,
        inputsFor(config, chat, stream),
        config.gateway === null ? {} : { gateway: { id: config.gateway } }
      ),
  });

/** 呼んでよいかを確かめる（ログイン・設定・回数）。 */
const prepare = (ctx: PlatformContext) =>
  Effect.gen(function* check() {
    yield* requireWrite(ctx.access);

    const config = yield* readAiConfig(ctx.env);

    // requireWrite を通ったので email はある。
    yield* checkRate(ctx.env, ctx.access.email ?? "");

    return config;
  });

const STREAM_HEADERS = {
  "cache-control": "private, no-store",
  "content-type": "text/event-stream; charset=utf-8",
};

/**
 * チャット補完。stream なら SSE の Response、そうでなければ
 * { message: { role, content }, model, usage } を JSON で返す。
 */
export const chat = (ctx: PlatformContext, body: Chat) =>
  Effect.gen(function* complete() {
    const config = yield* prepare(ctx);
    const stream = body.stream === true;
    const result = yield* runModel(config, body, stream);

    // stream を頼んだら SSE、頼まなければ JSON が返るはず。食い違えば上流の不具合として扱う。
    if (result instanceof ReadableStream || stream) {
      return result instanceof ReadableStream && stream
        ? new Response(normalizeStream(result), { headers: STREAM_HEADERS })
        : yield* new UpstreamError({
            cause: "stream の指定と応答の形が食い違う",
            operation: "ai.stream",
          });
    }

    const content = extractText(result);

    if (content === null) {
      return yield* new UpstreamError({
        cause: "応答の形が想定外",
        operation: "ai.parse",
      });
    }

    return Response.json(
      {
        message: { content, role: "assistant" },
        model: config.model,
        usage: usageFrom(decodeUsage(result)),
      },
      { headers: { "cache-control": "private, no-store" } }
    );
  });
