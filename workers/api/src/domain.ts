import { Schema } from "effect";

/** サブドメインとして使えない名前（管理 API・慣用ホスト）。配信 Worker と揃える。 */
const RESERVED_SITE_NAMES: ReadonlySet<string> = new Set(["api", "www"]);

const SITE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const NAMESPACE_PATTERN = /^(?:\*|@invited|[a-z0-9-]{1,63}\*?)$/u;
const TOKEN_ID_PATTERN = /^tok_[0-9a-f]{16}$/u;
const PATH_PREFIX_PATTERN = /^\/[^\s\\]{0,511}$/u;

/** 配信 Worker で当たらなくなる形（途中の空セグメント・"."・".."・制御文字）。 */
const AMBIGUOUS_PATH_PATTERN = /\/\/|\/\.{1,2}(?:\/|$)|\p{Cc}/u;

/** サイト名 = DNS ラベル 1 個（小文字英数とハイフン、63 文字まで）。 */
export const SiteName = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(SITE_NAME_PATTERN, {
      message: "サイト名は小文字英数とハイフン（先頭末尾は英数）で 63 文字まで",
    }),
    Schema.makeFilter((name: string) =>
      RESERVED_SITE_NAMES.has(name) ? `${name} は予約済みのサイト名です` : true
    )
  )
);

export const VisibilitySchema = Schema.Literals([
  "public",
  "invited",
  "private",
]);

export type Visibility = typeof VisibilitySchema.Type;

const RoleSchema = Schema.Literals(["viewer", "editor"]);

export type Role = typeof RoleSchema.Type;

const ScopeSchema = Schema.Literals(["deploy", "share", "admin"]);

export type Scope = typeof ScopeSchema.Type;

const Email = Schema.String.pipe(
  Schema.check(
    Schema.isMaxLength(254),
    Schema.isPattern(EMAIL_PATTERN, { message: "メールアドレスの形式が不正" })
  )
);

/** トークンが書けるサイト名のパターン。"*"、完全一致、末尾 "*" の前方一致。 */
const NamespacePattern = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(NAMESPACE_PATTERN, {
      message: '名前空間は "*"、サイト名、"prefix-*"、または "@invited" の形式',
    })
  )
);

const PathPrefix = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(PATH_PREFIX_PATTERN, {
      message: "パスは / で始まる 512 文字以内",
    }),
    Schema.makeFilter((path: string) =>
      AMBIGUOUS_PATH_PATTERN.test(path)
        ? "パスに空のセグメント・.・..・制御文字は使えない"
        : true
    )
  )
);

const RevisionNumber = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

export const CreateSiteBody = Schema.Struct({
  name: SiteName,
  visibility: Schema.optionalKey(VisibilitySchema),
});

export const VisibilityBody = Schema.Struct({ visibility: VisibilitySchema });

export const PathRuleBody = Schema.Struct({
  path: PathPrefix,
  visibility: VisibilitySchema,
});

export const PathQuery = Schema.Struct({ path: PathPrefix });

export const InvitationBody = Schema.Struct({ email: Email, role: RoleSchema });

export const EmailParam = Email;

export const TokenIdParam = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(TOKEN_ID_PATTERN, { message: "トークン ID の形式が不正" })
  )
);

export const AuditQuery = Schema.Struct({ site: Schema.optionalKey(SiteName) });

export const RollbackBody = Schema.Struct({
  revision: Schema.optionalKey(RevisionNumber),
});

export const CreateTokenBody = Schema.Struct({
  expiresAt: Schema.optionalKey(Schema.String),
  name: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(100))
  ),
  namespaces: Schema.Array(NamespacePattern).pipe(
    Schema.check(Schema.isMinLength(1), Schema.isMaxLength(50))
  ),
  ownerEmail: Schema.optionalKey(Email),
  scopes: Schema.optionalKey(
    Schema.Array(ScopeSchema).pipe(Schema.check(Schema.isMinLength(1)))
  ),
});

/** D1 に JSON 文字列で入っている配列列の検証用。 */
export const NamespaceList = Schema.fromJsonString(
  Schema.Array(NamespacePattern)
);

export const ScopeList = Schema.fromJsonString(Schema.Array(ScopeSchema));
