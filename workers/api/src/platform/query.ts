/**
 * Database API の簡易クエリ（where / orderBy / limit / offset）を D1 の SQL に組み立てる。
 *
 * フィールド名と値はすべてバインド変数で渡し、SQL に埋め込むのは検証済みの演算子・並び順の
 * 定数だけにする。比較は型を区別する（"1" と 1 と true は別物）。D1 のバインド変数の上限
 * （100）を超える条件は組み立てずに BadRequest にする。
 */
import { Predicate, Schema } from "effect";

const FIELD_SEGMENT = "[A-Za-z_][A-Za-z0-9_]{0,63}";

/** トップレベルか、ドット区切りで 8 段までの入れ子のフィールド（例: "author.name"）。 */
const FIELD_PATTERN = new RegExp(
  `^${FIELD_SEGMENT}(?:\\.${FIELD_SEGMENT}){0,7}$`,
  "u"
);

export const FieldPath = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(FIELD_PATTERN, {
      message: "フィールドは英数字と _（先頭は数字以外）を . でつないだ名前",
    })
  )
);

export const Scalar = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
]);

type ScalarValue = typeof Scalar.Type;

export const Comparable = Schema.Union([Schema.String, Schema.Finite]);

export const MAX_IN_VALUES = 30;

const Filter = Schema.Union([
  Schema.Struct({
    field: FieldPath,
    op: Schema.Literals(["eq", "ne", "contains"]),
    value: Scalar,
  }),
  Schema.Struct({
    field: FieldPath,
    op: Schema.Literals(["lt", "lte", "gt", "gte"]),
    value: Comparable,
  }),
  Schema.Struct({
    field: FieldPath,
    op: Schema.Literal("in"),
    value: Schema.Array(Comparable).pipe(
      Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_IN_VALUES))
    ),
  }),
]);

type FilterValue = typeof Filter.Type;

/** 1 回で返す件数の上限（文書の上限 64KiB と掛けて 32MB 程度に収める）。 */
const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 100;
export const MAX_FILTERS = 10;

const Direction = Schema.Literals(["asc", "desc"]);

/** 文書のメタデータで並べるときの名前（データのフィールド名と衝突しないよう $ を付ける）。 */
const META_ORDER = {
  $createdAt: "created_at",
  $updatedAt: "updated_at",
} as const;

const OrderField = Schema.Union([
  Schema.Literals(["$createdAt", "$updatedAt"]),
  FieldPath,
]);

/** offset の上限（SQLite の整数に収め、桁外れの値を 500 にしない）。 */
const MAX_OFFSET = 1_000_000;

const OffsetRange = Schema.isBetween({ maximum: MAX_OFFSET, minimum: 0 });

const NonNegativeIntFromString = Schema.NumberFromString.pipe(
  Schema.check(Schema.isInt(), OffsetRange)
);

/** 一覧のクエリ文字列（?limit= / ?offset= / ?order=）。 */
export const ListParams = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.NumberFromString.pipe(
      Schema.check(
        Schema.isInt(),
        Schema.isBetween({ maximum: MAX_LIMIT, minimum: 1 })
      )
    )
  ),
  offset: Schema.optionalKey(NonNegativeIntFromString),
  order: Schema.optionalKey(Direction),
});

/** POST .../query の本文。 */
export const QueryBody = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.Int.pipe(
      Schema.check(Schema.isBetween({ maximum: MAX_LIMIT, minimum: 1 }))
    )
  ),
  offset: Schema.optionalKey(Schema.Int.pipe(Schema.check(OffsetRange))),
  orderBy: Schema.optionalKey(
    Schema.Struct({
      direction: Schema.optionalKey(Direction),
      field: OrderField,
    })
  ),
  where: Schema.optionalKey(
    Schema.Array(Filter).pipe(Schema.check(Schema.isMaxLength(MAX_FILTERS)))
  ),
});

export type Query = typeof QueryBody.Type;

/** D1 にバインドする値（真偽値は SQL の定数で表すのでバインドしない）。 */
type SqlValue = number | string;

export interface SqlQuery {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

/** D1 の 1 クエリあたりのバインド変数の上限。 */
export const MAX_PARAMS = 100;

/** 番号付きのバインド変数（?1, ?2, ...）。同じ値を複数箇所から参照できる。 */
const makeParams = () => {
  const values: SqlValue[] = [];

  return {
    add: (value: SqlValue): string => {
      values.push(value);

      return `?${values.length}`;
    },
    values,
  };
};

type Params = ReturnType<typeof makeParams>;

/** JSON の型名（json_type の結果）のうち、値の種類に対応するもの。 */
const jsonTypesOf = (value: number | string): string =>
  Predicate.isString(value) ? "('text')" : "('integer', 'real')";

/**
 * type 式（json_type の結果）と value 式（値そのもの）について、
 * スカラー値と型も含めて等しい条件。
 */
const sameScalar = (
  type: string,
  value: string,
  scalar: ScalarValue,
  params: Params
): string => {
  if (scalar === null) {
    return `(${type} IS NULL OR ${type} = 'null')`;
  }

  if (scalar === true || scalar === false) {
    return `${type} = '${String(scalar)}'`;
  }

  return `(${type} IN ${jsonTypesOf(scalar)} AND ${value} = ${params.add(scalar)})`;
};

const RANGE_OPERATORS = { gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;

type RangeFilter = Extract<FilterValue, { op: keyof typeof RANGE_OPERATORS }>;

const isRangeFilter = (filter: FilterValue): filter is RangeFilter =>
  Object.hasOwn(RANGE_OPERATORS, filter.op);

interface FieldRef {
  readonly path: string;
  readonly type: string;
  readonly value: string;
}

const scalarFilterSql = (
  filter: Extract<FilterValue, { op: "contains" | "eq" | "ne" }>,
  field: FieldRef,
  params: Params
): string => {
  if (filter.op === "contains") {
    const element = sameScalar("je.type", "je.value", filter.value, params);

    return `(${field.type} = 'array' AND EXISTS (SELECT 1 FROM json_each(data, ${field.path}) AS je WHERE ${element}))`;
  }

  const same = sameScalar(field.type, field.value, filter.value, params);

  // ne はフィールドが無い文書にも当てる（条件が NULL になって外れないようにする）。
  return filter.op === "eq" ? same : `NOT COALESCE(${same}, 0)`;
};

const filterSql = (filter: FilterValue, params: Params): string => {
  const path = params.add(`$.${filter.field}`);

  const field: FieldRef = {
    path,
    type: `json_type(data, ${path})`,
    value: `json_extract(data, ${path})`,
  };

  if (filter.op === "in") {
    const list = filter.value.map((item) => params.add(item)).join(", ");

    return `(${field.type} IN ('text', 'integer', 'real') AND ${field.value} IN (${list}))`;
  }

  if (isRangeFilter(filter)) {
    return `(${field.type} IN ${jsonTypesOf(filter.value)} AND ${field.value} ${RANGE_OPERATORS[filter.op]} ${params.add(filter.value)})`;
  }

  return scalarFilterSql(filter, field, params);
};

const orderSql = (query: Query, params: Params): string => {
  if (query.orderBy === undefined) {
    return "created_at, rowid";
  }

  const { field } = query.orderBy;
  const direction = query.orderBy.direction === "desc" ? "DESC" : "ASC";

  if (field === "$createdAt" || field === "$updatedAt") {
    return `${META_ORDER[field]} ${direction}, rowid ${direction}`;
  }

  return `json_extract(data, ${params.add(`$.${field}`)}) ${direction}, created_at ${direction}, rowid ${direction}`;
};

const DOCUMENT_COLUMNS =
  "id, data, created_at AS createdAt, updated_at AS updatedAt";

/**
 * コレクションの文書を探す SQL。hasMore を判定するため limit + 1 件取る。
 * 同じ文の中でサイトの代（sites.created_at と deleting_at IS NULL）を原子的に確かめ、
 * サイトが生きていれば live = 0 の番兵行を先頭に返す。バインド変数が上限を超えるなら null。
 */
export const buildQuery = (
  site: string,
  incarnation: string,
  collection: string,
  query: Query
): SqlQuery | null => {
  const params = makeParams();
  const siteParam = params.add(site);
  const incarnationParam = params.add(incarnation);
  const collectionParam = params.add(collection);

  const conditions = [
    `site = ${siteParam}`,
    `collection = ${collectionParam}`,
    "EXISTS (SELECT 1 FROM live)",
    ...(query.where ?? []).map((filter) => filterSql(filter, params)),
  ];

  const order = orderSql(query, params);
  const limit = params.add((query.limit ?? DEFAULT_LIMIT) + 1);
  const offset = params.add(query.offset ?? 0);

  if (params.values.length > MAX_PARAMS) {
    return null;
  }

  return {
    params: params.values,
    sql: `WITH live AS (SELECT 1 FROM sites WHERE name = ${siteParam} AND created_at = ${incarnationParam} AND deleting_at IS NULL)
      SELECT 0 AS live, NULL AS id, NULL AS data, NULL AS createdAt, NULL AS updatedAt FROM live
      UNION ALL
      SELECT * FROM (
        SELECT 1 AS live, ${DOCUMENT_COLUMNS}
          FROM db_documents
         WHERE ${conditions.join(" AND ")}
         ORDER BY ${order}
         LIMIT ${limit} OFFSET ${offset}
      )`,
  };
};

export const limitOf = (query: Query): number => query.limit ?? DEFAULT_LIMIT;
