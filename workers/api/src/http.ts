import { Effect, Schema } from "effect";
import { flow } from "effect/Function";
import type { Context, Env } from "hono";

import { BadRequest, toErrorResponse } from "./errors";
import type { AppError } from "./errors";

/** Schema の検証エラーを 400 に寄せる。 */
export const decode = <S extends Schema.Decoder<unknown>>(schema: S) =>
  flow(
    Schema.decodeUnknownEffect(schema),
    Effect.mapError((issue) => new BadRequest({ message: issue.message }))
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

export const readForm = <E extends Env>(c: Context<E>) =>
  Effect.tryPromise({
    catch: () =>
      new BadRequest({ message: "multipart/form-data の本文が必要です" }),
    try: async () => await c.req.formData(),
  });

/** AppError を応答の形にする。StorageError の詳細はログにだけ出す。 */
export const errorResponse = (error: AppError) => {
  if (error._tag === "StorageError") {
    console.error("storage error", error.operation, error.cause);
  }

  return toErrorResponse(error);
};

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
        onSuccess: (body) => ({
          body: body ?? { ok: true },
          status: successStatus,
        }),
      })
    )
  );

  return c.json(result.body, result.status);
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
          const { body, status } = errorResponse(error);

          return c.json(body, status);
        })
      )
    )
  );
