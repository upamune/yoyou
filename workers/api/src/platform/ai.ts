/**
 * AI: ブラウザから LLM を呼ぶためのプロキシ（Workers AI と Ollama Cloud。SPEC 1.3 / 2）。
 *
 * キー・使えるモデル・上限はすべてプラットフォーム側の設定（AI バインディング・環境変数・Secret）で決まり、
 * サイトのページは会話（messages）と、任意で中継先（provider）とモデル（model）を渡すだけ。
 * モデルは中継先ごとの許可リスト（Workers AI は AI_MODEL と AI_MODELS、Ollama Cloud は OLLAMA_MODEL と
 * OLLAMA_MODELS）にあるものだけを通し、任意のモデル名は素通ししない。Ollama Cloud のキー（OLLAMA_API_KEY）は
 * API Worker の Secret に置き、ページには渡さない（ollama.ts）。費用がかかるので、使えるのはサイトを読めて
 * ログインしている閲覧者（書き込みと同じ線引き）だけにし、次の上限を置く。
 *
 * - 本文の大きさ（MAX_CHAT_BYTES）とメッセージ数（MAX_MESSAGES）
 * - 応答の長さ（AI_MAX_TOKENS。ページが maxTokens で求めても、これより長くはしない）
 * - 回数（AI_RATE_LIMIT。閲覧者ごと、全サイト合わせて。wrangler.jsonc の ratelimits で決める。
 *   Ollama Cloud は OLLAMA_RATE_LIMIT があればその枠で数える）
 *
 * 応答は中継先とモデルによって形が違うので、本文の文字列（とトークン数）だけを取り出して揃える。
 * stream: true なら Server-Sent Events で、差分を data: {"delta": "..."} で送り、
 * 最後に data: [DONE] を送る。上流が途中で失敗したら、[DONE] の代わりに
 * event: error（data は {"error":"UpstreamError","message":"upstream service failed"}）を送って閉じる。
 *
 * 画像生成（POST /_yoyou/api/ai/image）も同じ線引きで中継する。モデルは AI_IMAGE_MODEL、
 * 回数は AI_IMAGE_RATE_LIMIT（チャットとは別の枠）で決め、生成した画像をそのままバイナリで返す。
 */
import { Effect, Option, Schema } from "effect";

import {
  BadRequest,
  NotConfigured,
  PayloadTooLarge,
  TooManyRequests,
  UpstreamError,
} from "../errors.ts";
import { decode } from "../http.ts";
import type {
  AiBinding,
  AiImageInputs,
  AiInputs,
  AiOutput,
  AiRunOptions,
  Bindings,
  RateLimiter,
} from "../sites.ts";
import {
  deltaAndUsage,
  isErrorJson,
  normalizeLines,
  SKIP,
} from "./ai-stream.ts";
import type { LineResult, UsageView } from "./ai-stream.ts";
import {
  callOllama,
  OLLAMA_STREAM,
  ollamaRequest,
  readOllamaResult,
} from "./ollama.ts";
import type { Fetcher } from "./ollama.ts";
import { requireWrite } from "./viewer.ts";
import type { PlatformContext } from "./viewer.ts";

/** 本文の上限（UTF-8 のバイト数）。会話の履歴を送り続けても足りる程度で、巨大な入力は断る。 */
const MAX_CHAT_BYTES = 64 * 1024;

/** 画像生成の本文の上限（プロンプトと seed だけなので小さい）。 */
const MAX_IMAGE_BODY_BYTES = 8 * 1024;

/** 画像のプロンプトの最大文字数。 */
const MAX_PROMPT_LENGTH = 2048;

/** モデルが返した画像として受け取る大きさの上限。 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const MAX_MESSAGES = 50;

/** AI_MAX_TOKENS が無い・不正なときの、応答の長さの上限。 */
const DEFAULT_MAX_TOKENS = 1024;

/** レート制限を超えたときに待たせる秒数（Rate Limiting の期間は 60 秒）。 */
const RATE_LIMIT_RETRY_SECONDS = 60;

const Message = Schema.Struct({
  content: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  role: Schema.Literals(["system", "user", "assistant"]),
});

/** モデル名の最大文字数（許可リストと突き合わせるだけなので、長い名前は断る）。 */
const MAX_MODEL_LENGTH = 200;

const ChatBody = Schema.Struct({
  maxTokens: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)))
  ),
  messages: Schema.Array(Message).pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MESSAGES))
  ),
  model: Schema.optionalKey(
    Schema.String.pipe(
      Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MODEL_LENGTH))
    )
  ),
  provider: Schema.optionalKey(Schema.Literals(["workers-ai", "ollama"])),
  stream: Schema.optionalKey(Schema.Boolean),
  temperature: Schema.optionalKey(
    Schema.Finite.pipe(
      Schema.check(Schema.isBetween({ maximum: 2, minimum: 0 }))
    )
  ),
});

type Chat = typeof ChatBody.Type;

const ImageBody = Schema.Struct({
  prompt: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PROMPT_LENGTH))
  ),
  seed: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))
  ),
});

type ImageRequest = typeof ImageBody.Type;

const tooLarge = (max: number) =>
  new PayloadTooLarge({ message: `本文は ${max} バイトまで` });

/** Content-Length が上限を超えていれば本文を読む前に断る。 */
const checkLength = (header: string | undefined, max: number) =>
  Number(header ?? 0) > max ? Effect.fail(tooLarge(max)) : Effect.void;

/** 読んだ本文を大きさと形で確かめる（Content-Length が無い送り方もあるので読んだあとにも見る）。 */
const parseBody = <S extends Schema.Decoder<unknown>>(
  schema: S,
  max: number,
  text: string
) =>
  Effect.gen(function* parse() {
    if (new TextEncoder().encode(text).byteLength > max) {
      return yield* tooLarge(max);
    }

    return yield* decode(Schema.fromJsonString(schema))(text);
  });

export const checkChatLength = (header: string | undefined) =>
  checkLength(header, MAX_CHAT_BYTES);

export const parseChat = (text: string) =>
  parseBody(ChatBody, MAX_CHAT_BYTES, text);

export const checkImageLength = (header: string | undefined) =>
  checkLength(header, MAX_IMAGE_BODY_BYTES);

export const parseImage = (text: string) =>
  parseBody(ImageBody, MAX_IMAGE_BODY_BYTES, text);

interface AiConfig {
  readonly ai: AiBinding;
  readonly model: string;
  readonly maxTokens: number;
  readonly gateway: string | null;
  /** AI Gateway のキャッシュ TTL（秒）。null なら Gateway のキャッシュを使わない。 */
  readonly cacheTtl: number | null;
}

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const parsed = Number(raw);

  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
};

/** バインディングとモデルが揃っていなければ 503（運用者が AI を切っている）。 */
const readAiConfig = (env: Bindings, rawModel: string | undefined) => {
  const model = (rawModel ?? "").trim();
  const gateway = (env.AI_GATEWAY_ID ?? "").trim();
  const cacheTtl = positiveInt(env.AI_GATEWAY_CACHE_TTL?.trim(), 0);

  return env.AI === undefined || model === ""
    ? Effect.fail(new NotConfigured({ message: "AI は設定されていません" }))
    : Effect.succeed<AiConfig>({
        ai: env.AI,
        cacheTtl: cacheTtl === 0 ? null : cacheTtl,
        gateway: gateway === "" ? null : gateway,
        maxTokens: positiveInt(env.AI_MAX_TOKENS, DEFAULT_MAX_TOKENS),
        model,
      });
};

/** 閲覧者ごと（全サイト合わせて）の回数を数える。バインディングが無ければ数えない。 */
const checkRate = (
  limiter: RateLimiter | undefined,
  prefix: string,
  email: string
) => {
  if (limiter === undefined) {
    return Effect.void;
  }

  return Effect.tryPromise({
    catch: (cause) => new UpstreamError({ cause, operation: "ai.ratelimit" }),
    try: async () => await limiter.limit({ key: `${prefix}:${email}` }),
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

/** SSE の 1 行から data の中身を取り出す。data でない行・空・[DONE] は null。 */
const payloadOf = (line: string): string | null => {
  const payload = line.startsWith("data:")
    ? line.slice("data:".length).trim()
    : "";

  return payload === "" || payload === "[DONE]" ? null : payload;
};

/** 差分もトークン数も無く、{ "error": ... } だけの data は上流のエラー。 */
const isErrorPayload = (
  payload: string,
  delta: string | null,
  usage: UsageView | null
) => delta === null && usage === null && isErrorJson(payload);

/** data（JSON の文字列）を、送り直す event の列にする。 */
const translatePayload = (payload: string): LineResult => {
  const delta = extractDelta(payload);
  const usage = usageFrom(decodeUsageLine(payload));

  if (isErrorPayload(payload, delta, usage)) {
    console.error("ai.stream: upstream returned an error payload", payload);

    return { end: "failed", out: "" };
  }

  return { out: deltaAndUsage(delta, usage) };
};

/** Server-Sent Events の 1 行（data: ...）を、送り直す event の列にする。 */
const translateLine = (line: string): LineResult => {
  const payload = payloadOf(line);

  return payload === null ? SKIP : translatePayload(payload);
};

/**
 * Workers AI のストリーム（モデルごとの形の SSE）を、{ delta } / { usage } と
 * 最後の [DONE] だけの SSE に揃える。上流が途中で失敗したら event: error を送って閉じる（[DONE] は送らない）。
 * Workers AI は [DONE] を送らずに閉じることもあるので、閉じたら [DONE] を送る。
 */
export const normalizeStream = (
  source: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> =>
  normalizeLines(source, { endOfInput: "done", translateLine });

/** 応答の長さ。ページの maxTokens は AI_MAX_TOKENS で頭打ちにする。 */
const maxTokensFor = (config: { readonly maxTokens: number }, body: Chat) =>
  Math.min(body.maxTokens ?? config.maxTokens, config.maxTokens);

/** Workers AI に渡す入力。maxTokens は AI_MAX_TOKENS で頭打ちにする。 */
const inputsFor = (config: AiConfig, chat: Chat, stream: boolean): AiInputs => {
  const inputs: AiInputs = {
    max_tokens: maxTokensFor(config, chat),
    messages: chat.messages,
    stream,
  };

  return chat.temperature === undefined
    ? inputs
    : { ...inputs, temperature: chat.temperature };
};

/** AI Gateway を通すときの options。TTL があれば同一リクエストを Gateway 側でキャッシュさせる。 */
const runOptions = (config: AiConfig): AiRunOptions =>
  config.gateway === null
    ? {}
    : {
        gateway:
          config.cacheTtl === null
            ? { id: config.gateway }
            : { cacheTtl: config.cacheTtl, id: config.gateway },
      };

const runModel = (config: AiConfig, inputs: AiImageInputs | AiInputs) =>
  Effect.tryPromise({
    catch: (cause) => new UpstreamError({ cause, operation: "ai.run" }),
    try: async () =>
      await config.ai.run(config.model, inputs, runOptions(config)),
  });

/** 呼んでよいかを確かめる（ログイン・設定・回数）。 */
const prepare = (
  ctx: PlatformContext,
  model: string | undefined,
  limiter: RateLimiter | undefined,
  prefix: string
) =>
  Effect.gen(function* check() {
    yield* requireWrite(ctx.access);

    const config = yield* readAiConfig(ctx.env, model);

    // requireWrite を通ったので email はある。
    yield* checkRate(limiter, prefix, ctx.access.email ?? "");

    return config;
  });

const STREAM_HEADERS = {
  "cache-control": "private, no-store",
  "content-type": "text/event-stream; charset=utf-8",
};

const JSON_HEADERS = { "cache-control": "private, no-store" };

const chatJson = (model: string, content: string, usage: UsageView | null) =>
  Response.json(
    { message: { content, role: "assistant" }, model, usage },
    { headers: JSON_HEADERS }
  );

// --- 中継先とモデルの選び方 -------------------------------------------------

/** カンマ区切りのモデル名の並び（空・重複は除く）。 */
const modelList = (...raws: readonly (string | undefined)[]) => [
  ...new Set(
    raws.flatMap((raw) =>
      (raw ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== "")
    )
  ),
];

/** 求められたモデルが許可リストにあるか。無指定なら既定（allowed の先頭）。 */
const pickModel = (
  label: string,
  requested: string | undefined,
  allowed: readonly string[]
): Effect.Effect<string, BadRequest> => {
  const model = requested ?? allowed[0] ?? "";

  return allowed.includes(model)
    ? Effect.succeed(model)
    : Effect.fail(
        new BadRequest({
          message: `${label} ではモデル ${model} を使えません（使えるのは ${allowed.join(", ")}）`,
        })
      );
};

interface WorkersAiTarget {
  readonly provider: "workers-ai";
  readonly config: AiConfig;
}

interface OllamaTarget {
  readonly provider: "ollama";
  readonly apiKey: string;
  readonly model: string;
  readonly maxTokens: number;
}

type ChatTarget = OllamaTarget | WorkersAiTarget;

/** Workers AI。使えるモデルは AI_MODEL（既定）と AI_MODELS。 */
const workersAiTarget = (env: Bindings, requested: string | undefined) =>
  Effect.gen(function* target() {
    const config = yield* readAiConfig(env, env.AI_MODEL);

    const model = yield* pickModel(
      "Workers AI",
      requested,
      modelList(config.model, env.AI_MODELS)
    );

    return { config: { ...config, model }, provider: "workers-ai" } as const;
  });

const ollamaOff = (message: string) =>
  Effect.fail(new NotConfigured({ message }));

/**
 * Ollama Cloud。キー（OLLAMA_API_KEY）が無ければ 503。使えるモデルは OLLAMA_MODEL（既定）と OLLAMA_MODELS で、
 * どちらも空なら 503。
 */
const ollamaTarget = (
  env: Bindings,
  requested: string | undefined
): Effect.Effect<OllamaTarget, BadRequest | NotConfigured> => {
  const apiKey = (env.OLLAMA_API_KEY ?? "").trim();
  const allowed = modelList(env.OLLAMA_MODEL, env.OLLAMA_MODELS);

  if (apiKey === "") {
    return ollamaOff(
      "Ollama Cloud は設定されていません（API Worker に OLLAMA_API_KEY がありません）"
    );
  }

  if (allowed.length === 0) {
    return ollamaOff(
      "Ollama Cloud のモデルが設定されていません（OLLAMA_MODEL / OLLAMA_MODELS）"
    );
  }

  return pickModel("Ollama Cloud", requested, allowed).pipe(
    Effect.map((model): OllamaTarget => ({
      apiKey,
      maxTokens: positiveInt(env.AI_MAX_TOKENS, DEFAULT_MAX_TOKENS),
      model,
      provider: "ollama",
    }))
  );
};

const chatTarget = (
  env: Bindings,
  body: Chat
): Effect.Effect<ChatTarget, BadRequest | NotConfigured> =>
  body.provider === "ollama"
    ? ollamaTarget(env, body.model)
    : workersAiTarget(env, body.model);

/**
 * 回数を数える枠。Ollama は OLLAMA_RATE_LIMIT があればその枠、無ければ Workers AI と同じ AI_RATE_LIMIT の枠で数える。
 */
const chatRate = (env: Bindings, target: ChatTarget) =>
  target.provider === "ollama" && env.OLLAMA_RATE_LIMIT !== undefined
    ? { limiter: env.OLLAMA_RATE_LIMIT, prefix: "ollama" }
    : { limiter: env.AI_RATE_LIMIT, prefix: "ai" };

// --- 中継 -------------------------------------------------------------------

const chatWorkersAi = (config: AiConfig, body: Chat) =>
  Effect.gen(function* complete() {
    const stream = body.stream === true;
    const result = yield* runModel(config, inputsFor(config, body, stream));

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

    return chatJson(config.model, content, usageFrom(decodeUsage(result)));
  });

const chatOllama = (target: OllamaTarget, body: Chat, fetcher: Fetcher) =>
  Effect.gen(function* complete() {
    const stream = body.stream === true;

    const response = yield* callOllama(
      fetcher,
      target.apiKey,
      ollamaRequest({
        maxTokens: maxTokensFor(target, body),
        messages: body.messages,
        model: target.model,
        stream,
        temperature: body.temperature,
      })
    );

    if (stream) {
      return response.body === null
        ? yield* new UpstreamError({
            cause: "ストリームの本文が無い",
            operation: "ollama.stream",
          })
        : new Response(normalizeLines(response.body, OLLAMA_STREAM), {
            headers: STREAM_HEADERS,
          });
    }

    const result = yield* readOllamaResult(response);

    return chatJson(target.model, result.content, result.usage);
  });

/**
 * チャット補完。本文の provider / model で中継先とモデルを選ぶ（無指定なら Workers AI の AI_MODEL）。
 * stream なら SSE の Response、そうでなければ { message: { role, content }, model, usage } を JSON で返す。
 */
export const chat = (ctx: PlatformContext, body: Chat, fetcher: Fetcher) =>
  Effect.gen(function* complete() {
    yield* requireWrite(ctx.access);

    const target = yield* chatTarget(ctx.env, body);
    const { limiter, prefix } = chatRate(ctx.env, target);

    // requireWrite を通ったので email はある。
    yield* checkRate(limiter, prefix, ctx.access.email ?? "");

    return target.provider === "ollama"
      ? yield* chatOllama(target, body, fetcher)
      : yield* chatWorkersAi(target.config, body);
  });

// --- 画像生成 ---------------------------------------------------------------

interface ImageSignature {
  readonly type: string;
  /** [先頭からの位置, その位置に並ぶバイト列] の並び。 */
  readonly parts: readonly (readonly [number, readonly number[]])[];
}

const ascii = (text: string) => [...new TextEncoder().encode(text)];

/** 画像として返してよい形式を、先頭のバイト列（マジックナンバー）で見分ける。 */
const IMAGE_SIGNATURES: readonly ImageSignature[] = [
  {
    parts: [[0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]]],
    type: "image/png",
  },
  { parts: [[0, [0xff, 0xd8, 0xff]]], type: "image/jpeg" },
  {
    parts: [
      [0, ascii("RIFF")],
      [8, ascii("WEBP")],
    ],
    type: "image/webp",
  },
];

const hasBytes = (
  bytes: Uint8Array,
  offset: number,
  expected: readonly number[]
) => expected.every((value, index) => bytes[offset + index] === value);

const detectImageType = (bytes: Uint8Array): string | null =>
  IMAGE_SIGNATURES.find(({ parts }) =>
    parts.every(([offset, expected]) => hasBytes(bytes, offset, expected))
  )?.type ?? null;

/** チャンクを 1 つのバイト列にまとめる。 */
const concatBytes = (chunks: readonly Uint8Array[], total: number) => {
  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return bytes;
};

/** ストリームを上限まで集める。上限を超えたら読むのをやめて（上流も止めて）null。 */
const collectBytes = async (
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array | null> => {
  const chunks: Uint8Array[] = [];
  let total = 0;

  for await (const chunk of stream) {
    total += chunk.byteLength;

    if (total > MAX_IMAGE_BYTES) {
      return null;
    }

    chunks.push(chunk);
  }

  return concatBytes(chunks, total);
};

const decodeImageJson = Schema.decodeUnknownOption(
  Schema.Struct({ image: Schema.String })
);

/** base64 の文字列をバイト列にする。上限を超えるか不正なら null。 */
const decodeBase64 = (text: string): Uint8Array | null => {
  if (text.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) {
    return null;
  }

  try {
    return Uint8Array.from(atob(text), (ch) => ch.codePointAt(0) ?? 0);
  } catch {
    return null;
  }
};

const bytesFromJson = (output: Exclude<AiOutput, ReadableStream<Uint8Array>>) =>
  Option.match(decodeImageJson(output), {
    onNone: () => null,
    onSome: ({ image }) => decodeBase64(image),
  });

const badImage = (cause: string) =>
  new UpstreamError({ cause, operation: "ai.image" });

/** モデルの出力（PNG のストリーム、または { image: base64 }）から画像のバイト列を取り出す。 */
const imageBytes = (output: AiOutput) =>
  Effect.tryPromise({
    catch: (cause) => new UpstreamError({ cause, operation: "ai.image" }),
    try: async () =>
      output instanceof ReadableStream
        ? await collectBytes(output)
        : bytesFromJson(output),
  }).pipe(
    Effect.flatMap((bytes) =>
      bytes === null
        ? Effect.fail(badImage("画像として読めない、または大きすぎる"))
        : Effect.succeed(bytes)
    )
  );

/**
 * 画像生成。{ prompt, seed? } だけをモデルに渡し、生成された画像を
 * バイナリ（形式は先頭のバイト列で判定）で返す。
 */
export const generateImage = (ctx: PlatformContext, body: ImageRequest) =>
  Effect.gen(function* generate() {
    const config = yield* prepare(
      ctx,
      ctx.env.AI_IMAGE_MODEL,
      ctx.env.AI_IMAGE_RATE_LIMIT,
      "ai-image"
    );

    const inputs: AiImageInputs =
      body.seed === undefined
        ? { prompt: body.prompt }
        : { prompt: body.prompt, seed: body.seed };

    const bytes = yield* imageBytes(yield* runModel(config, inputs));
    const type = detectImageType(bytes);

    if (type === null) {
      return yield* badImage("画像の形式が想定外");
    }

    return new Response(bytes, {
      headers: {
        "cache-control": "private, no-store",
        "content-length": String(bytes.byteLength),
        "content-type": type,
      },
    });
  });
