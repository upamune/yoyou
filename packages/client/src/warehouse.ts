/** Data warehouse（サイトごとのキー・バリュー）。 */
import type { JsonValue } from "./json.ts";
import { jsonRequest, withQuery } from "./transport.ts";
import type { Transport } from "./transport.ts";
import { badRequest, orNull, segment } from "./util.ts";

export interface Entry<V = JsonValue> {
  readonly key: string;
  readonly value: V;
  readonly updatedAt: string;
}

export interface EntryList<V = JsonValue> {
  readonly entries: readonly Entry<V>[];
  /** null でなければ、list({ cursor }) で続きを取る。 */
  readonly cursor: string | null;
}

export interface Warehouse {
  /** 無ければ null。 */
  readonly get: <V = JsonValue>(key: string) => Promise<Entry<V> | null>;
  /** 値を置く（JSON で表せる値なら何でも）。 */
  readonly set: <V extends JsonValue>(
    key: string,
    value: V
  ) => Promise<Entry<V>>;
  /** 数値に by（既定 1、負も可）を足す。無ければ 0 から。同時に呼ばれても取りこぼさない。 */
  readonly increment: (key: string, by?: number) => Promise<Entry<number>>;
  /** 無ければ YoyouError（404）。 */
  readonly delete: (
    key: string
  ) => Promise<{ readonly deleted: true; readonly key: string }>;
  /** キーの順。 */
  readonly list: <V = JsonValue>(options?: {
    readonly prefix?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }) => Promise<EntryList<V>>;
}

/**
 * キーのパス。`.` と `..` は URL のドットの区間として解釈され（`%2e` にしても同じ）、
 * 別の経路に届いてしまうので送る前に断る。
 */
const keyPath = (key: string) => {
  if (key === "." || key === "..") {
    throw badRequest("Warehouse のキーに . と .. は使えません");
  }

  return `/warehouse/${segment(key)}`;
};

export const createWarehouse = (transport: Transport): Warehouse => ({
  delete: async (key) =>
    await transport.json(keyPath(key), { method: "DELETE" }),
  get: async (key) => await orNull(transport.json(keyPath(key))),
  increment: async (key, by) =>
    await transport.json(
      `${keyPath(key)}/increment`,
      jsonRequest("POST", JSON.stringify(by === undefined ? {} : { by }))
    ),
  list: async (options = {}) =>
    await transport.json(withQuery("/warehouse", { ...options })),
  set: async (key, value) =>
    await transport.json(
      keyPath(key),
      jsonRequest("PUT", JSON.stringify(value))
    ),
});
