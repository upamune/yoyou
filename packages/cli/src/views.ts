/**
 * 管理コマンドの表示用。API の応答（外部入力）を Effect Schema で検証する型と、
 * 人が読む形への整形（純粋関数）。`--json` のときは応答をそのまま出すので、ここは通らない。
 */
import { Schema } from "effect";

import { Role, Visibility } from "./api.ts";
import { renderTable } from "./table.ts";

const NullableString = Schema.NullOr(Schema.String);

export const SiteViewSchema = Schema.Struct({
  createdAt: Schema.String,
  currentRevision: Schema.NullOr(Schema.Int),
  deletingAt: Schema.optionalKey(NullableString),
  name: Schema.String,
  ownerEmail: NullableString,
  publishFrom: Schema.optionalKey(NullableString),
  publishUntil: Schema.optionalKey(NullableString),
  updatedAt: Schema.String,
  url: Schema.String,
  visibility: Visibility,
});

export const SiteDetailSchema = Schema.Struct({
  ...SiteViewSchema.fields,
  invitations: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        createdAt: Schema.String,
        email: Schema.String,
        // 古い API は返さない（サイト単位だけ）。
        path: Schema.optionalKey(NullableString),
        role: Role,
      })
    )
  ),
  pathRules: Schema.Array(
    Schema.Struct({
      createdAt: Schema.String,
      pathPrefix: Schema.String,
      visibility: Visibility,
    })
  ),
  revisions: Schema.Array(
    Schema.Struct({
      createdAt: Schema.String,
      fileCount: Schema.Int,
      number: Schema.Int,
      status: Schema.String,
      totalBytes: Schema.Int,
    })
  ),
});

export const SiteListSchema = Schema.Array(SiteViewSchema);

export const RollbackSchema = Schema.Struct({
  previous: Schema.NullOr(Schema.Int),
  revision: Schema.Int,
  site: Schema.String,
  // 古い API Worker は返さない（そのときはサイトの詳細から引く）。
  url: Schema.optionalKey(Schema.String),
});

export const SiteDeletionSchema = Schema.Struct({
  deleted: Schema.Boolean,
  removedObjects: Schema.Int,
  site: Schema.String,
});

export const TokenListSchema = Schema.Array(
  Schema.Struct({
    createdAt: Schema.String,
    expiresAt: NullableString,
    id: Schema.String,
    lastUsedAt: NullableString,
    name: Schema.String,
    namespaces: Schema.Array(Schema.String),
    ownerEmail: NullableString,
    revokedAt: NullableString,
    scopes: Schema.Array(Schema.String),
  })
);

export const IssuedTokenSchema = Schema.Struct({
  expiresAt: NullableString,
  id: Schema.String,
  name: Schema.String,
  namespaces: Schema.Array(Schema.String),
  ownerEmail: NullableString,
  scopes: Schema.Array(Schema.String),
  token: Schema.String,
});

export const AuditListSchema = Schema.Array(
  Schema.Struct({
    action: Schema.String,
    actorEmail: NullableString,
    at: Schema.String,
    detail: Schema.String,
    id: Schema.Int,
    site: NullableString,
    tokenId: NullableString,
  })
);

export type SiteDetail = typeof SiteDetailSchema.Type;

type SiteList = typeof SiteListSchema.Type;

type TokenList = typeof TokenListSchema.Type;

type AuditList = typeof AuditListSchema.Type;

const dash = (value: string | null | undefined): string => value ?? "-";

const listOrDash = (values: readonly string[]): string =>
  values.length === 0 ? "-" : values.join(",");

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB"] as const;

export const formatBytes = (bytes: number): string => {
  let value = bytes;
  let unit = 0;

  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }

  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
};

export const sitesTable = (sites: SiteList): string =>
  renderTable(
    ["サイト", "公開範囲", "現行", "URL"],
    sites.map((site) => [
      site.name,
      site.visibility,
      site.currentRevision === null ? "-" : String(site.currentRevision),
      site.deletingAt === undefined || site.deletingAt === null
        ? site.url
        : `${site.url}（削除中）`,
    ])
  );

const section = (title: string, body: string): string => `\n${title}\n${body}`;

const revisionsTable = (detail: SiteDetail): string =>
  detail.revisions.length === 0
    ? "  なし\n"
    : renderTable(
        ["リビジョン", "状態", "ファイル", "サイズ", "作成"],
        detail.revisions.map((revision) => [
          `${revision.number}${revision.number === detail.currentRevision ? " *" : ""}`,
          revision.status,
          String(revision.fileCount),
          formatBytes(revision.totalBytes),
          revision.createdAt,
        ])
      );

const pathRulesTable = (detail: SiteDetail): string =>
  detail.pathRules.length === 0
    ? "  なし\n"
    : renderTable(
        ["パス", "公開範囲"],
        detail.pathRules.map((rule) => [rule.pathPrefix, rule.visibility])
      );

export const InvitationListSchema = Schema.Array(
  Schema.Struct({
    createdAt: Schema.String,
    email: Schema.String,
    path: Schema.optionalKey(NullableString),
    role: Role,
  })
);

const InviteLinkStatus = Schema.String;

export const InviteLinkListSchema = Schema.Array(
  Schema.Struct({
    createdAt: Schema.String,
    expiresAt: Schema.String,
    id: Schema.String,
    maxUses: Schema.Int,
    path: NullableString,
    role: Role,
    status: InviteLinkStatus,
    useCount: Schema.Int,
  })
);

export const CreatedInviteLinkSchema = Schema.Struct({
  expiresAt: Schema.String,
  id: Schema.String,
  maxUses: Schema.Int,
  path: NullableString,
  role: Role,
  site: Schema.String,
  url: Schema.String,
});

type InviteLinkList = typeof InviteLinkListSchema.Type;

/** 招待・リンクの対象パス。無ければサイト全体。 */
export const pathScope = (path: string | null | undefined): string =>
  path ?? "（サイト全体）";

export const invitationsTable = (
  invitations: typeof InvitationListSchema.Type
): string =>
  renderTable(
    ["メールアドレス", "ロール", "パス", "招待日時"],
    invitations.map((item) => [
      item.email,
      item.role,
      pathScope(item.path),
      item.createdAt,
    ])
  );

const LINK_STATUS_LABELS = new Map([
  ["active", "有効"],
  ["exhausted", "使い切り"],
  ["expired", "期限切れ"],
  ["revoked", "失効"],
  ["target-gone", "対象なし"],
]);

export const inviteLinksTable = (links: InviteLinkList): string =>
  renderTable(
    ["ID", "パス", "ロール", "使用", "期限", "状態"],
    links.map((link) => [
      link.id,
      pathScope(link.path),
      link.role,
      `${link.useCount}/${link.maxUses}`,
      link.expiresAt,
      LINK_STATUS_LABELS.get(link.status) ?? link.status,
    ])
  );

const invitationsSection = (detail: SiteDetail): string => {
  if (detail.invitations === null) {
    return "  （share スコープが無いので表示できません）\n";
  }

  return detail.invitations.length === 0
    ? "  なし\n"
    : invitationsTable(detail.invitations);
};

export const siteDetailText = (detail: SiteDetail): string =>
  [
    `サイト: ${detail.name}`,
    `URL: ${detail.url}`,
    `公開範囲: ${detail.visibility}`,
    `公開期間: ${detail.publishFrom ?? "制限なし"} 〜 ${detail.publishUntil ?? "制限なし"}`,
    `現行リビジョン: ${detail.currentRevision ?? "-"}`,
    `持ち主: ${dash(detail.ownerEmail)}`,
    `作成: ${detail.createdAt}`,
    `更新: ${detail.updatedAt}`,
    ...(detail.deletingAt === undefined || detail.deletingAt === null
      ? []
      : [`削除中: ${detail.deletingAt} から`]),
    section("リビジョン（* が現行）", revisionsTable(detail)),
    section("パス規則", pathRulesTable(detail)),
    section("招待", invitationsSection(detail)),
  ]
    .join("\n")
    .replace(/\n+$/u, "\n");

const tokenState = (token: TokenList[number], now: number): string => {
  if (token.revokedAt !== null) {
    return "失効";
  }

  return token.expiresAt !== null && Date.parse(token.expiresAt) <= now
    ? "期限切れ"
    : "有効";
};

export const tokensTable = (tokens: TokenList, now = Date.now()): string =>
  renderTable(
    [
      "ID",
      "名前",
      "状態",
      "スコープ",
      "名前空間",
      "持ち主",
      "期限",
      "最終使用",
    ],
    tokens.map((token) => [
      token.id,
      token.name,
      tokenState(token, now),
      listOrDash(token.scopes),
      listOrDash(token.namespaces),
      dash(token.ownerEmail),
      dash(token.expiresAt),
      dash(token.lastUsedAt),
    ])
  );

export const auditTable = (entries: AuditList): string =>
  renderTable(
    ["日時", "操作", "サイト", "実行者", "詳細"],
    entries.map((entry) => [
      entry.at,
      entry.action,
      dash(entry.site),
      entry.actorEmail ?? dash(entry.tokenId),
      entry.detail,
    ])
  );
