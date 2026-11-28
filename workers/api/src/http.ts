import { Effect, Schema } from "effect";
import { flow } from "effect/Function";
import type { Context, Env } from "hono";

import { BadRequest, PayloadTooLarge, toErrorResponse } from "./errors.ts";
import type { AppError, ErrorResponse } from "./errors.ts";

/** Schema の検証エラーを 400 に寄せる。 */
export const decode = <S extends Schema.Decoder<unknown>>(schema: S) =>
  flow(
    Schema.decodeUnknownEffect(schema),
    Effect.mapError((issue) => new BadRequest({ message: issue.message }))
  );

const parseContentLength = (header: string | null): number | null => {
  if (header === null) {
    return null;
  }

  const trimmed = header.trim();

  if (!/^\d+$/u.test(trimmed)) {
    return null;
  }

  const value = Number(trimmed);

  return Number.isSafeInteger(value) ? value : Number.POSITIVE_INFINITY;
};

const concatChunks = (
  chunks: readonly Uint8Array[],
  total: number
): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return bytes;
};

/**
 * ストリームを上限バイト数まで逐次読み込む。上限を超えた瞬間にストリームを cancel して null を返す
 * （Content-Length 無しのチャンク転送でも巨大本文をメモリに蓄えない）。
 */
const streamBoundedBytes = async (
  stream: NonNullable<Request["body"]>,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer> | null> => {
  const chunks: Uint8Array[] = [];
  let total = 0;

  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) {
      throw new TypeError("unexpected stream chunk");
    }

    total += chunk.byteLength;

    if (total > maxBytes) {
      return null;
    }

    chunks.push(chunk);
  }

  return concatChunks(chunks, total);
};

/** Content-Length の事前拒否とストリーム逐次監視の両方で本文を上限バイト以内に収めて読む。 */
const readBoundedBytes = (
  request: Request,
  maxBytes: number,
  tooLargeMessage: string
): Effect.Effect<Uint8Array<ArrayBuffer>, BadRequest | PayloadTooLarge> => {
  const declared = parseContentLength(request.headers.get("Content-Length"));

  if (declared !== null && declared > maxBytes) {
    return Effect.fail(new PayloadTooLarge({ message: tooLargeMessage }));
  }

  const { body } = request;

  if (body === null) {
    return Effect.succeed(new Uint8Array(0));
  }

  return Effect.tryPromise({
    catch: () => new BadRequest({ message: "本文を読めません" }),
    try: async () => await streamBoundedBytes(body, maxBytes),
  }).pipe(
    Effect.filterOrFail(
      (bytes): bytes is Uint8Array<ArrayBuffer> => bytes !== null,
      () => new PayloadTooLarge({ message: tooLargeMessage })
    )
  );
};

const readBoundedText = <E extends Env>(
  c: Context<E>,
  maxBytes: number,
  tooLargeMessage: string
) =>
  readBoundedBytes(c.req.raw, maxBytes, tooLargeMessage).pipe(
    Effect.map((bytes) => new TextDecoder().decode(bytes))
  );

const readJson = <E extends Env>(c: Context<E>) =>
  Effect.tryPromise({
    catch: () => new BadRequest({ message: "JSON の本文が必要です" }),
    try: async () => await c.req.json<unknown>(),
  });

export const readBody = <E extends Env, S extends Schema.Decoder<unknown>>(
  c: Context<E>,
  schema: S
) => readJson(c).pipe(Effect.flatMap(decode(schema)));

/** 生の本文バイト数をストリームで上限監視してから JSON を解析・検証する。 */
export const readBoundedBody = <
  E extends Env,
  S extends Schema.Decoder<unknown>,
>(
  c: Context<E>,
  schema: S,
  maxBytes: number,
  tooLargeMessage = `本文は ${maxBytes} バイトまで`
) =>
  readBoundedText(c, maxBytes, tooLargeMessage).pipe(
    Effect.flatMap(decode(Schema.fromJsonString(schema)))
  );

/** 本文が空なら {} として、空でなければ JSON として schema で検証する（壊れていれば 400）。 */
export const readOptionalBody = <
  E extends Env,
  S extends Schema.Decoder<unknown>,
>(
  c: Context<E>,
  schema: S
) =>
  Effect.gen(function* read() {
    const text = yield* Effect.tryPromise({
      catch: () => new BadRequest({ message: "本文を読めません" }),
      try: async () => await c.req.text(),
    });

    return text.trim() === ""
      ? yield* decode(schema)({})
      : yield* decode(Schema.fromJsonString(schema))(text);
  });

/** 生の本文バイト数を上限監視しながら、空なら {}・空でなければ JSON として検証する。 */
export const readBoundedOptionalBody = <
  E extends Env,
  S extends Schema.Decoder<unknown>,
>(
  c: Context<E>,
  schema: S,
  maxBytes: number,
  tooLargeMessage = `本文は ${maxBytes} バイトまで`
) =>
  readBoundedText(c, maxBytes, tooLargeMessage).pipe(
    Effect.flatMap((text) =>
      text.trim() === ""
        ? decode(schema)({})
        : decode(Schema.fromJsonString(schema))(text)
    )
  );

export const readForm = <E extends Env>(c: Context<E>) =>
  Effect.tryPromise({
    catch: () =>
      new BadRequest({ message: "multipart/form-data の本文が必要です" }),
    try: async () => await c.req.formData(),
  });

const isMultipartContentType = (contentType: string | null): boolean =>
  contentType !== null &&
  contentType.trim().toLowerCase().startsWith("multipart/form-data");

/**
 * multipart/form-data の総バイト数（ファイル以外のフィールドも含む）をストリームで上限監視してから
 * FormData として解釈する。上限を超えたら途中で打ち切り 413。
 */
export const readBoundedForm = <E extends Env>(
  c: Context<E>,
  maxBytes: number,
  tooLargeMessage: string
) => {
  const contentType = c.req.raw.headers.get("Content-Type");

  if (!isMultipartContentType(contentType)) {
    return Effect.fail(
      new BadRequest({ message: "multipart/form-data の本文が必要です" })
    );
  }

  return readBoundedBytes(c.req.raw, maxBytes, tooLargeMessage).pipe(
    Effect.flatMap((bytes) =>
      Effect.tryPromise({
        catch: () =>
          new BadRequest({ message: "multipart/form-data の本文が必要です" }),
        try: async () =>
          await new Response(bytes, {
            headers: { "content-type": contentType ?? "" },
          }).formData(),
      })
    )
  );
};

/** AppError を応答の形にする。StorageError の詳細はログにだけ出す。 */
export const errorResponse = (error: AppError) => {
  if (error._tag === "StorageError") {
    console.error("storage error", error.operation, error.cause);
  }

  if (error._tag === "UpstreamError") {
    console.error("upstream error", error.operation, error.cause);
  }

  return toErrorResponse(error);
};

interface ErrorResponseLike {
  readonly body: unknown;
  readonly status: ErrorResponse["status"] | 200 | 201;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Effect の境界。成功は JSON、AppError は対応するステータスで返す。
 * handler 以外で Effect.runPromise を呼ばない。
 */
export const respond = async <E extends Env>(
  c: Context<E>,
  effect: Effect.Effect<unknown, AppError>,
  successStatus: 200 | 201 = 200
): Promise<Response> => {
  const result = await Effect.runPromise(
    effect.pipe(
      Effect.match({
        onFailure: errorResponse,
        onSuccess: (body): ErrorResponseLike => ({
          body: body ?? { ok: true },
          status: successStatus,
        }),
      })
    )
  );

  return c.json(result.body, result.status, result.headers);
};

/** JSON 以外（ファイル本体など）を返す handler の境界。 */
export const respondRaw = async <E extends Env>(
  c: Context<E>,
  effect: Effect.Effect<Response, AppError>
): Promise<Response> =>
  await Effect.runPromise(
    effect.pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          const { body, headers, status } = errorResponse(error);

          return c.json(body, status, headers);
        })
      )
    )
  );
