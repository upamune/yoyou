/**
 * Data warehouse（Durable Object。1 サイト = 1 インスタンス）。
 *
 * サイトごとのキー・バリューの置き場。Durable Object の SQLite に置き、1 インスタンスの中で
 * 処理が直列になるので、読み・書き・加算が強い整合性で効く（投票の集計などを取りこぼさない）。
 * 値は JSON の文字列のまま持ち、検証（キー・大きさ）は API Worker が先に済ませる。
 *
 * サイトの名前空間は API Worker がインスタンスを選ぶ（idFromName(<site>)）ことで分ける。
 * ここに届くのは API Worker のバインディングからだけ。
 */
import { DurableObject } from "cloudflare:workers";
import { Option, Schema } from "effect";

import { MAX_WAREHOUSE_BYTES } from "./shared";

export interface WarehouseEntry {
  readonly key: string;
  /** 値の JSON 文字列。 */
  readonly value: string;
  readonly updatedAt: string;
}

export interface WarehouseList {
  readonly entries: readonly WarehouseEntry[];
  readonly hasMore: boolean;
}

export type WarehouseWrite =
  | { readonly ok: true; readonly entry: WarehouseEntry }
  | { readonly ok: false; readonly reason: "NotNumber" | "QuotaExceeded" };

interface EntryRow extends Record<string, SqlStorageValue> {
  key: string;
  value: string;
  updated_at: string;
}

interface SizeRow extends Record<string, SqlStorageValue> {
  size: number;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS entries (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     size INTEGER NOT NULL,
     updated_at TEXT NOT NULL
   ) WITHOUT ROWID`,
  // 合計のバイト数（毎回 SUM しないで済むように 1 行で持つ）。
  `CREATE TABLE IF NOT EXISTS usage (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     bytes INTEGER NOT NULL
   )`,
  "INSERT OR IGNORE INTO usage (id, bytes) VALUES (1, 0)",
];

/** 値が数値の JSON か（加算できるか）。 */
const decodeNumber = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Finite)
);

const byteLength = (text: string): number =>
  new TextEncoder().encode(text).byteLength;

const toEntry = (row: EntryRow): WarehouseEntry => ({
  key: row.key,
  updatedAt: row.updated_at,
  value: row.value,
});

/** SQLite の上での操作。どれも同期で、1 インスタンスの中では直列に走る。 */
const store = (sql: SqlStorage) => {
  const find = (key: string): EntryRow | null =>
    sql
      .exec<EntryRow>(
        "SELECT key, value, updated_at FROM entries WHERE key = ?",
        key
      )
      .toArray()[0] ?? null;

  const sizeOf = (key: string): number =>
    sql
      .exec<SizeRow>("SELECT size FROM entries WHERE key = ?", key)
      .toArray()[0]?.size ?? 0;

  const used = (): number =>
    sql.exec<{ bytes: number }>("SELECT bytes FROM usage WHERE id = 1").one()
      .bytes;

  /** 書く。置き換えで増える分が上限を超えるなら書かない。 */
  const write = (key: string, value: string, now: string): WarehouseWrite => {
    const size = byteLength(key) + byteLength(value);
    const delta = size - sizeOf(key);

    if (delta > 0 && used() + delta > MAX_WAREHOUSE_BYTES) {
      return { ok: false, reason: "QuotaExceeded" };
    }

    sql.exec(
      `INSERT INTO entries (key, value, size, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         value = excluded.value, size = excluded.size, updated_at = excluded.updated_at`,
      key,
      value,
      size,
      now
    );
    sql.exec("UPDATE usage SET bytes = bytes + ? WHERE id = 1", delta);

    return { entry: { key, updatedAt: now, value }, ok: true };
  };

  return {
    get: (key: string): WarehouseEntry | null => {
      const row = find(key);

      return row === null ? null : toEntry(row);
    },

    increment: (key: string, by: number, now: string): WarehouseWrite => {
      const row = find(key);
      const current = row === null ? Option.some(0) : decodeNumber(row.value);

      const next = Option.match(current, {
        onNone: () => Number.NaN,
        onSome: (value) => value + by,
      });

      // 数値でない値と、足すと有限でなくなる値（JSON にすると null になる）は加算しない。
      return Number.isFinite(next)
        ? write(key, JSON.stringify(next), now)
        : { ok: false, reason: "NotNumber" };
    },

    list: (prefix: string, after: string, limit: number): WarehouseList => {
      const rows = sql
        .exec<EntryRow>(
          `SELECT key, value, updated_at FROM entries
           WHERE key > ? AND substr(key, 1, length(?2)) = ?2
           ORDER BY key LIMIT ?`,
          after,
          prefix,
          limit + 1
        )
        .toArray();

      return {
        entries: rows.slice(0, limit).map(toEntry),
        hasMore: rows.length > limit,
      };
    },

    put: write,

    remove: (key: string): boolean => {
      const size = sizeOf(key);

      const removed =
        sql.exec("DELETE FROM entries WHERE key = ?", key).rowsWritten > 0;

      if (removed) {
        sql.exec("UPDATE usage SET bytes = bytes - ? WHERE id = 1", size);
      }

      return removed;
    },
  };
};

/**
 * RPC のメソッドが境界。SQLite の呼び出しは同期で、失敗（容量切れなど）は例外のまま
 * RPC の呼び出し元（API Worker）に返り、そこで Effect の StorageError（500）になる。
 */
export class Warehouse extends DurableObject {
  private readonly store: ReturnType<typeof store>;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    const { sql } = ctx.storage;

    for (const statement of SCHEMA) {
      sql.exec(statement);
    }

    this.store = store(sql);
  }

  get(key: string): WarehouseEntry | null {
    return this.store.get(key);
  }

  list(prefix: string, after: string, limit: number): WarehouseList {
    return this.store.list(prefix, after, limit);
  }

  put(key: string, value: string, now: string): WarehouseWrite {
    return this.ctx.storage.transactionSync(() =>
      this.store.put(key, value, now)
    );
  }

  increment(key: string, by: number, now: string): WarehouseWrite {
    return this.ctx.storage.transactionSync(() =>
      this.store.increment(key, by, now)
    );
  }

  delete(key: string): boolean {
    return this.ctx.storage.transactionSync(() => this.store.remove(key));
  }
}
