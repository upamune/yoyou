import { Schema } from "effect";

/** サブドメインとして使えない名前（管理 API・管理 Web UI・慣用ホスト）。配信 Worker と揃える。 */
const RESERVED_SITE_NAMES: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "www",
]);

const SITE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const NAMESPACE_PATTERN = /^(?:\*|@invited|[a-z0-9-]{1,63}\*?)$/u;

/** API トークン（tok_）と管理セッション（ses_）の ID。 */
const TOKEN_ID_PATTERN = /^(?:tok|ses)_[0-9a-f]{16}$/u;

const INVITE_LINK_ID_PATTERN = /^lnk_[0-9a-f]{16}$/u;
const PATH_PREFIX_PATTERN = /^\/[^\s\\]{0,511}$/u;

/** 配信 Worker で当たらなくなる形（途中の空セグメント・"."・".."・制御文字）。 */
const AMBIGUOUS_PATH_PATTERN = /\/\/|\/\.{1,2}(?:\/|$)|\p{Cc}/u;

/** 予約名か（新しく作る・デプロイするときだけ拒む）。 */
export const isReservedSiteName = (name: string): boolean =>
  RESERVED_SITE_NAMES.has(name);

export const reservedSiteNameMessage = (name: string): string =>
  `${name} は予約済みのサイト名です`;

/**
 * サイト名 = DNS ラベル 1 個（小文字英数とハイフン、63 文字まで）。既存のサイトを指すときに使う。
 * 予約名はここでは拒まない（予約名を足す前に作られたサイトも、閲覧・削除はできるようにする）。
 */
export const SiteName = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(SITE_NAME_PATTERN, {
      message: "サイト名は小文字英数とハイフン（先頭末尾は英数）で 63 文字まで",
    })
  )
);

/** 新しく作るサイトの名前（予約名を除く）。 */
const NewSiteName = SiteName.pipe(
  Schema.check(
    Schema.makeFilter((name: string) =>
      isReservedSiteName(name) ? reservedSiteNameMessage(name) : true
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
  name: NewSiteName,
  visibility: Schema.optionalKey(VisibilitySchema),
});

// UTC の秒単位に統一し、存在しない日付の自動繰り上がりも拒否する。
const PublicationTime = Schema.NullOr(
  Schema.String.check(
    Schema.makeFilter((value) => {
      const time = Date.parse(value);

      return (
        (Number.isFinite(time) &&
          new Date(time).toISOString().replace(".000Z", "Z") === value &&
          value.length === 20) ||
        "UTC の日時を YYYY-MM-DDTHH:mm:ssZ で指定してください"
      );
    })
  )
);

export const PublicationBody = Schema.Struct({
  publishFrom: PublicationTime,
  publishUntil: PublicationTime,
});

export const VisibilityBody = Schema.Struct({ visibility: VisibilitySchema });

export const PathRuleBody = Schema.Struct({
  path: PathPrefix,
  visibility: VisibilitySchema,
});

export const PathQuery = Schema.Struct({ path: PathPrefix });

/** 招待。path を付けると、そのパス規則（完全一致）の配下だけの招待になる。 */
export const InvitationBody = Schema.Struct({
  email: Email,
  path: Schema.optionalKey(PathPrefix),
  role: RoleSchema,
});

/** 招待を外すときのクエリ（path が無ければサイト単位の招待）。 */
export const InvitationQuery = Schema.Struct({
  path: Schema.optionalKey(PathPrefix),
});

/** 招待リンクの使用回数の上限の最大値。 */
const INVITE_LINK_MAX_USES = 1000;

export const CreateInviteLinkBody = Schema.Struct({
  expiresAt: Schema.optionalKey(Schema.String),
  maxUses: Schema.optionalKey(
    Schema.Int.pipe(
      Schema.check(
        Schema.isBetween({ maximum: INVITE_LINK_MAX_USES, minimum: 1 })
      )
    )
  ),
  path: Schema.optionalKey(PathPrefix),
  role: RoleSchema,
});

export const InviteLinkIdParam = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(INVITE_LINK_ID_PATTERN, {
      message: "招待リンクの ID の形式が不正",
    })
  )
);

const TokenKindSchema = Schema.Literals(["api", "session"]);

export type TokenKind = typeof TokenKindSchema.Type;

export const TokensQuery = Schema.Struct({
  kind: Schema.optionalKey(TokenKindSchema),
});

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
