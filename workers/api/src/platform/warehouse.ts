/**
 * Data warehouse API: サイトごとのキー・バリューの置き場（Durable Object の SQLite）。
 *
 * Database（D1 の文書と検索）との使い分け:
 * - Database: 文書を条件で探す・並べる。複数人が別々の文書を書く
 * - Warehouse: キーで引く設定・集計・状態。加算（increment）が取りこぼさず効くので、
 *   投票数やカウンタのように同じ値を大勢が同時に更新するものに向く
 *
 * 読みはサイトを読める人なら誰でも、書きは同定できた閲覧者だけ（viewer.ts、Database と同じ）。
 */
import { Effect, Schema } from "effect";

import {
  Conflict,
  NotConfigured,
  NotFound,
  PayloadTooLarge,
  StorageError,
} from "../errors.ts";
import { MAX_WAREHOUSE_BYTES } from "../objects/shared.ts";
import type {
  Warehouse,
  WarehouseEntry,
  WarehouseWrite,
} from "../objects/warehouse.ts";
import { requireWrite } from "./viewer.ts";
import type { PlatformContext } from "./viewer.ts";

const KEY_PATTERN = /^[A-Za-z0-9_.:@-]{1,256}$/u;
const PREFIX_PATTERN = /^[A-Za-z0-9_.:@-]{0,256}$/u;

export const WarehouseKey = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(KEY_PATTERN, {
      message: "キーは英数字と _ . : @ - で 256 文字まで",
    })
  )
);

/** 1 つの値の上限（JSON にしたときの UTF-8 のバイト数）。 */
export const MAX_VALUE_BYTES = 128 * 1024;

/** increment リクエスト本文の上限。 */
export const MAX_INCREMENT_BODY_BYTES = 4 * 1024;

const MAX_LIST_LIMIT = 100;

const LimitParam = Schema.NumberFromString.pipe(
  Schema.check(
    Schema.isInt(),
    Schema.isBetween({ maximum: MAX_LIST_LIMIT, minimum: 1 })
  )
);

export const WarehouseListParams = Schema.Struct({
  /** 前のページの最後のキー。これより後ろから返す。 */
  cursor: Schema.optionalKey(WarehouseKey),
  limit: Schema.optionalKey(LimitParam),
  prefix: Schema.optionalKey(
    Schema.String.pipe(
      Schema.check(
        Schema.isPattern(PREFIX_PATTERN, {
          message: "prefix はキーと同じ文字で 256 文字まで",
        })
      )
    )
  ),
});

export const IncrementBody = Schema.Struct({
  by: Schema.optionalKey(Schema.Finite),
});

const warehouseOf = (
  ctx: PlatformContext
): Effect.Effect<DurableObjectStub<Warehouse>, NotConfigured> => {
  const namespace = ctx.env.WAREHOUSE;

  return namespace === undefined
    ? Effect.fail(
        new NotConfigured({ message: "Data warehouse は設定されていません" })
      )
    : Effect.succeed(namespace.get(namespace.idFromName(ctx.access.site)));
};

const call = <A>(
  ctx: PlatformContext,
  operation: string,
  run: (stub: DurableObjectStub<Warehouse>) => Promise<A>
) =>
  warehouseOf(ctx).pipe(
    Effect.flatMap((stub) =>
      Effect.tryPromise({
        catch: (cause) => new StorageError({ cause, operation }),
        try: async () => await run(stub),
      })
    )
  );

const decodeValue = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Json)
);

const toView = (entry: WarehouseEntry) =>
  decodeValue(entry.value).pipe(
    Effect.mapError(
      (cause) => new StorageError({ cause, operation: "warehouse.parse" })
    ),
    Effect.map((value) => ({
      key: entry.key,
      updatedAt: entry.updatedAt,
      value,
    }))
  );

const notFound = (key: string) =>
  new NotFound({ message: `key ${key} not found` });

const written = (key: string, result: WarehouseWrite) => {
  if (result.ok) {
    return toView(result.entry);
  }

  return result.reason === "NotNumber"
    ? Effect.fail(
        new Conflict({
          message: `${key} の値は数値でない（または加算すると有限の数でなくなる）ので加算できません`,
        })
      )
    : Effect.fail(
        new PayloadTooLarge({
          message: `サイトの Data warehouse の上限（${MAX_WAREHOUSE_BYTES} バイト）を超えます`,
        })
      );
};

const serialize = (value: Schema.Json) => {
  const json = JSON.stringify(value);

  return new TextEncoder().encode(json).byteLength > MAX_VALUE_BYTES
    ? Effect.fail(
        new PayloadTooLarge({ message: `値は ${MAX_VALUE_BYTES} バイトまで` })
      )
    : Effect.succeed(json);
};

export const getEntry = (ctx: PlatformContext, key: string) =>
  Effect.gen(function* get() {
    const entry = yield* call(
      ctx,
      "warehouse.get",
      async (stub) => await stub.get(ctx.access.incarnation, key)
    );

    return entry === null ? yield* notFound(key) : yield* toView(entry);
  });

/** キーの順に返す。値も一緒に返すので、1 回に 100 件まで。 */
export const listEntries = (
  ctx: PlatformContext,
  params: typeof WarehouseListParams.Type
) =>
  Effect.gen(function* list() {
    const limit = params.limit ?? MAX_LIST_LIMIT;

    const result = yield* call(
      ctx,
      "warehouse.list",
      async (stub) =>
        await stub.list(
          ctx.access.incarnation,
          params.prefix ?? "",
          params.cursor ?? "",
          limit
        )
    );

    const entries = yield* Effect.forEach(result.entries, toView);

    return {
      cursor: result.hasMore ? (entries.at(-1)?.key ?? null) : null,
      entries,
    };
  });

/** 値を置く（任意の JSON）。無ければ作り、あれば置き換える。 */
export const putEntry = (
  ctx: PlatformContext,
  key: string,
  value: Schema.Json
) =>
  Effect.gen(function* put() {
    yield* requireWrite(ctx.access);

    const json = yield* serialize(value);

    const result = yield* call(
      ctx,
      "warehouse.put",
      async (stub) => await stub.put(ctx.access.incarnation, key, json, ctx.now)
    );

    return yield* written(key, result);
  });

/** 数値の値に by（既定 1、負も可）を足す。無ければ 0 から。数値でなければ 409。 */
export const incrementEntry = (ctx: PlatformContext, key: string, by: number) =>
  Effect.gen(function* increment() {
    yield* requireWrite(ctx.access);

    const result = yield* call(
      ctx,
      "warehouse.increment",
      async (stub) =>
        await stub.increment(ctx.access.incarnation, key, by, ctx.now)
    );

    return yield* written(key, result);
  });

export const deleteEntry = (ctx: PlatformContext, key: string) =>
  Effect.gen(function* remove() {
    yield* requireWrite(ctx.access);

    const removed = yield* call(
      ctx,
      "warehouse.delete",
      async (stub) => await stub.delete(ctx.access.incarnation, key)
    );

    return removed ? { deleted: true, key } : yield* notFound(key);
  });
