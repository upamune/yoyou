/**
 * 外部呼び出しの回数を数えるテスト用の包み（docs/COST.md の回数をテストで固定する）。
 * 本物のローカル D1 をそのまま使い、呼び出しだけを数える。管理 API のテストからも使う。
 */

interface D1Counts {
  /** D1 への往復（batch の外で実行した文の数 ＋ batch の呼び出し数）。 */
  roundTrips: number;
  /** 流した文の数（prepare した数。どの文も 1 回だけ実行する前提）。 */
  statements: number;
  /** batch の中で流した文の数。 */
  batched: number;
  /** batch を呼んだ回数。 */
  batches: number;
  /** prepare した SQL（空白を詰めたもの）。 */
  readonly sql: string[];
}

export interface CountingD1 {
  readonly db: D1Database;
  readonly counts: D1Counts;
  readonly reset: () => void;
}

const squash = (sql: string): string => sql.replaceAll(/\s+/gu, " ").trim();

/**
 * prepare と batch を数える。往復の数は「batch の外で実行した文 ＋ batch の呼び出し」で、
 * このリポジトリのコードは prepare した文を必ず 1 回だけ実行する（使い回さない）ことを前提にする。
 */
export const countingD1 = (db: D1Database): CountingD1 => {
  const counts: D1Counts = {
    batched: 0,
    batches: 0,
    roundTrips: 0,
    sql: [],
    statements: 0,
  };

  const refresh = () => {
    counts.roundTrips = counts.batches + counts.statements - counts.batched;
  };

  const counted: D1Database = {
    batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
      counts.batches += 1;
      counts.batched += statements.length;
      refresh();

      return await db.batch<T>(statements);
    },
    // oxlint-disable-next-line typescript/no-deprecated -- D1Database の型が求めるので委ねるだけ（使わない）
    dump: async () => await db.dump(),
    exec: async (query) => await db.exec(query),
    prepare: (query) => {
      counts.statements += 1;
      counts.sql.push(squash(query));
      refresh();

      return db.prepare(query);
    },
    withSession: (constraintOrBookmark) => db.withSession(constraintOrBookmark),
  };

  return {
    counts,
    db: counted,
    reset: () => {
      counts.batched = 0;
      counts.batches = 0;
      counts.roundTrips = 0;
      counts.statements = 0;
      counts.sql.length = 0;
    },
  };
};

interface StoredEntry {
  readonly status: number;
  readonly headers: [string, string][];
  readonly body: ArrayBuffer;
}

export interface FakeCache {
  readonly cache: Cache;
  readonly entries: Map<string, StoredEntry>;
  readonly counts: { match: number; hits: number; put: number };
}

const urlOf = (key: RequestInfo | URL): string =>
  key instanceof Request ? key.url : String(key);

/** Cache API の偽物（キーは URL。match / put / delete だけ）。 */
export const fakeCache = (): FakeCache => {
  const entries = new Map<string, StoredEntry>();
  const counts = { hits: 0, match: 0, put: 0 };

  const cache: Cache = {
    delete: async (key) => await Promise.resolve(entries.delete(urlOf(key))),
    match: async (key) => {
      counts.match += 1;

      const entry = entries.get(urlOf(key));

      if (entry !== undefined) {
        counts.hits += 1;
      }

      return await Promise.resolve(
        entry === undefined
          ? entry
          : new Response(new Uint8Array(entry.body), {
              headers: entry.headers,
              status: entry.status,
            })
      );
    },
    put: async (key, response) => {
      counts.put += 1;
      entries.set(urlOf(key), {
        body: await response.arrayBuffer(),
        headers: [...response.headers],
        status: response.status,
      });
    },
  };

  return { cache, counts, entries };
};

/** waitUntil に渡された処理を集めて、あとで待てるようにする。 */
export const collectingExecutionContext = () => {
  const tasks: Promise<unknown>[] = [];

  return {
    executionCtx: {
      waitUntil: (task: Promise<unknown>) => {
        tasks.push(task);
      },
    },
    settle: async () => {
      await Promise.all(tasks.splice(0));
    },
  };
};
