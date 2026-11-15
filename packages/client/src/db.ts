/** Database（スキーマレスの文書とコレクション）と、その変更の購読。 */
import type { YoyouError } from "./errors.ts";
import { trusted } from "./json.ts";
import type { JsonObject } from "./json.ts";
import { LiveSocket, socketError } from "./live.ts";
import { jsonRequest, withQuery } from "./transport.ts";
import type { Transport } from "./transport.ts";
import { assertName, badRequest, orNull, segment } from "./util.ts";

export interface Document<T extends object = JsonObject> {
  readonly id: string;
  readonly data: T;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DocumentList<T extends object = JsonObject> {
  readonly documents: readonly Document<T>[];
  readonly hasMore: boolean;
}

type Scalar = boolean | number | string | null;

type Comparable = number | string;

/** 検索の条件。`field` は `author.name` のような入れ子も書ける。 */
export type Condition =
  | {
      readonly field: string;
      readonly op: "contains" | "eq" | "ne";
      readonly value: Scalar;
    }
  | {
      readonly field: string;
      readonly op: "gt" | "gte" | "lt" | "lte";
      readonly value: Comparable;
    }
  | {
      readonly field: string;
      readonly op: "in";
      readonly value: readonly Comparable[];
    };

/** 購読の絞り込みに使える条件（`eq` と `in` だけ）。 */
export type SubscriptionCondition =
  | { readonly field: string; readonly op: "eq"; readonly value: Scalar }
  | {
      readonly field: string;
      readonly op: "in";
      readonly value: readonly Comparable[];
    };

export interface ListOptions {
  /** 作成順の向き。既定は `asc`（古い順）。 */
  readonly order?: "asc" | "desc";
  readonly limit?: number;
  readonly offset?: number;
}

export interface QueryOptions {
  readonly where?: readonly Condition[];
  readonly orderBy?: {
    readonly field: string;
    readonly direction?: "asc" | "desc";
  };
  readonly limit?: number;
  readonly offset?: number;
}

export interface DocumentDeleted {
  readonly id: string;
  readonly deletedAt: string;
}

export interface SubscribeHandlers<T extends object = JsonObject> {
  /** 繋がった（繋ぎ直した）合図。ここで一覧を取り直すと取りこぼさない。 */
  readonly onReady?: () => void;
  readonly onCreate?: (document: Document<T>) => void;
  readonly onUpdate?: (document: Document<T>) => void;
  readonly onDelete?: (deleted: DocumentDeleted) => void;
  /** 接続が切れた（自動で繋ぎ直す。繋ぎ直したら onReady が来る）。 */
  readonly onDisconnect?: () => void;
  /** 続けられない失敗（サイトが読めない・満員など。もう繋ぎ直さない）や、サーバーからのエラー。 */
  readonly onError?: (error: YoyouError) => void;
}

export interface SubscribeOptions {
  /** 条件に当たる文書の変更だけを受け取る（すべて AND）。 */
  readonly where?: readonly SubscriptionCondition[];
}

export interface Collection<T extends object = JsonObject> {
  readonly name: string;
  readonly list: (options?: ListOptions) => Promise<DocumentList<T>>;
  readonly create: (data: T) => Promise<Document<T>>;
  /** 無ければ null。 */
  readonly get: (id: string) => Promise<Document<T> | null>;
  /** 丸ごと置き換える（無ければその ID で作る）。 */
  readonly set: (id: string, data: T) => Promise<Document<T>>;
  /** 部分更新（JSON Merge Patch。null を入れたキーは消える）。 */
  readonly update: (
    id: string,
    patch: { readonly [K in keyof T]?: T[K] | null }
  ) => Promise<Document<T>>;
  /** 無ければ YoyouError（404）。 */
  readonly delete: (
    id: string
  ) => Promise<{ readonly deleted: true; readonly id: string }>;
  readonly query: (options?: QueryOptions) => Promise<DocumentList<T>>;
  /** 変更を購読する。戻り値の関数を呼ぶと購読をやめる（もう繋ぎ直さない）。 */
  readonly subscribe: (
    handlers: SubscribeHandlers<T>,
    options?: SubscribeOptions
  ) => () => void;
}

export interface Database {
  readonly collections: () => Promise<{
    readonly collections: readonly {
      readonly name: string;
      readonly count: number;
    }[];
  }>;
  readonly collection: <T extends object = JsonObject>(
    name: string
  ) => Collection<T>;
}

const notifyWritten = <T extends object>(
  handler: ((document: Document<T>) => void) | undefined,
  message: JsonObject
): void => {
  handler?.(trusted<Document<T>>(message.document));
};

/** 変更通知を handler に振り分ける。 */
const dispatch = <T extends object>(
  type: string,
  message: JsonObject,
  handlers: SubscribeHandlers<T>
): void => {
  switch (type) {
    case "ready": {
      handlers.onReady?.();
      break;
    }

    case "create": {
      notifyWritten(handlers.onCreate, message);
      break;
    }

    case "update": {
      notifyWritten(handlers.onUpdate, message);
      break;
    }

    case "delete": {
      handlers.onDelete?.(trusted<DocumentDeleted>(message));
      break;
    }

    case "error": {
      handlers.onError?.(socketError(message));
      break;
    }

    default: {
      break;
    }
  }
};

/** 購読の条件の上限（API の `?where=` と同じ）。 */
const MAX_SUBSCRIPTION_CONDITIONS = 10;
const MAX_SUBSCRIPTION_WHERE_LENGTH = 4096;

/**
 * 購読の `?where=` にする。空なら絞り込まない。API が受けない形（`eq` / `in` 以外・多すぎる・長すぎる）は
 * 送る前に断る。繋がらない原因を確かめる検索は購読より緩く通ってしまい、繋ぎ直しが止まらなくなるため。
 */
const subscriptionWhere = (
  where: readonly SubscriptionCondition[] | undefined
): string | undefined => {
  if (where === undefined || where.length === 0) {
    return undefined;
  }

  if (where.length > MAX_SUBSCRIPTION_CONDITIONS) {
    throw badRequest(`購読の条件は ${MAX_SUBSCRIPTION_CONDITIONS} 個までです`);
  }

  if (!where.every((condition) => ["eq", "in"].includes(condition.op))) {
    throw badRequest("購読の条件に使える op は eq と in だけです");
  }

  const json = JSON.stringify(where);

  if (json.length > MAX_SUBSCRIPTION_WHERE_LENGTH) {
    throw badRequest(
      `購読の条件は JSON にして ${MAX_SUBSCRIPTION_WHERE_LENGTH} 文字までです`
    );
  }

  return json;
};

const subscribe = <T extends object>(
  transport: Transport,
  path: string,
  handlers: SubscribeHandlers<T>,
  options: SubscribeOptions
): (() => void) => {
  const where = subscriptionWhere(options.where);

  const live = new LiveSocket({
    onDisconnect: handlers.onDisconnect,
    onError: handlers.onError,
    onMessage: (type, message) => {
      dispatch(type, message, handlers);
    },
    open: () => transport.openSocket(withQuery(path, { where })),
    // 購読と同じ条件で 1 件だけ検索して、サイトを読めるか・条件の形が正しいかを確かめる。
    probe: async () => {
      await transport.send(
        `${path}/query`,
        jsonRequest(
          "POST",
          JSON.stringify({
            limit: 1,
            where: where === undefined ? undefined : options.where,
          })
        )
      );
    },
  });

  return () => {
    live.close();
  };
};

const collection = <T extends object>(
  transport: Transport,
  name: string
): Collection<T> => {
  assertName(name, "コレクション名");

  const base = `/db/${segment(name)}`;
  const doc = (id: string) => `${base}/${segment(id)}`;

  return {
    create: async (data) =>
      await transport.json(base, jsonRequest("POST", JSON.stringify(data))),
    delete: async (id) => await transport.json(doc(id), { method: "DELETE" }),
    get: async (id) => await orNull(transport.json(doc(id))),
    list: async (options = {}) =>
      await transport.json(withQuery(base, { ...options })),
    name,
    query: async (options = {}) =>
      await transport.json(
        `${base}/query`,
        jsonRequest("POST", JSON.stringify(options))
      ),
    set: async (id, data) =>
      await transport.json(doc(id), jsonRequest("PUT", JSON.stringify(data))),
    subscribe: (handlers, options = {}) =>
      subscribe(transport, base, handlers, options),
    update: async (id, patch) =>
      await transport.json(
        doc(id),
        jsonRequest("PATCH", JSON.stringify(patch))
      ),
  };
};

export const createDatabase = (transport: Transport): Database => ({
  collection: <T extends object = JsonObject>(name: string) =>
    collection<T>(transport, name),
  collections: async () => await transport.json("/db"),
});
