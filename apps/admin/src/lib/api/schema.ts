/**
 * 管理 API（docs/API.md）の応答の形。応答は外部入力なので、使うフィールドをここで検証する。
 * 余分なフィールドは捨てる（API に項目が増えても壊れない）。
 */
import { Schema } from "effect";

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

const NullableString = Schema.NullOr(Schema.String);

export const ErrorBody = Schema.Struct({
  error: Schema.String,
  message: Schema.String,
});

export const SessionSchema = Schema.Struct({
  admin: Schema.Boolean,
  email: Schema.String,
  expiresAt: Schema.String,
  id: Schema.String,
  namespaces: Schema.Array(Schema.String),
  scopes: Schema.Array(Schema.String),
  token: Schema.String,
});

export type Session = typeof SessionSchema.Type;

const SiteFields = {
  createdAt: Schema.String,
  currentRevision: Schema.NullOr(Schema.Int),
  deletingAt: NullableString,
  name: Schema.String,
  ownerEmail: NullableString,
  publishFrom: Schema.optionalKey(NullableString),
  publishUntil: Schema.optionalKey(NullableString),
  updatedAt: Schema.String,
  url: Schema.String,
  visibility: VisibilitySchema,
};

const SiteSchema = Schema.Struct(SiteFields);

export type Site = typeof SiteSchema.Type;

export const SiteList = Schema.Array(SiteSchema);

const RevisionSchema = Schema.Struct({
  createdAt: Schema.String,
  fileCount: Schema.Int,
  number: Schema.Int,
  status: Schema.Literals(["uploading", "ready", "failed"]),
  tokenId: NullableString,
  totalBytes: Schema.Int,
});

export type Revision = typeof RevisionSchema.Type;

const PathRuleSchema = Schema.Struct({
  createdAt: Schema.String,
  pathPrefix: Schema.String,
  visibility: VisibilitySchema,
});

export type PathRule = typeof PathRuleSchema.Type;

const InvitationSchema = Schema.Struct({
  createdAt: Schema.String,
  email: Schema.String,
  path: NullableString,
  role: RoleSchema,
});

export type Invitation = typeof InvitationSchema.Type;

export const SiteDetailSchema = Schema.Struct({
  ...SiteFields,
  invitations: Schema.NullOr(Schema.Array(InvitationSchema)),
  pathRules: Schema.Array(PathRuleSchema),
  revisions: Schema.Array(RevisionSchema),
});

export type SiteDetail = typeof SiteDetailSchema.Type;

const InviteLinkStatusSchema = Schema.Literals([
  "active",
  "revoked",
  "target-gone",
  "expired",
  "exhausted",
]);

export type InviteLinkStatus = typeof InviteLinkStatusSchema.Type;

const InviteLinkFields = {
  createdAt: Schema.String,
  expiresAt: Schema.String,
  id: Schema.String,
  maxUses: Schema.Int,
  path: NullableString,
  role: RoleSchema,
  site: Schema.String,
  useCount: Schema.Int,
};

const InviteLinkSchema = Schema.Struct({
  ...InviteLinkFields,
  createdBy: NullableString,
  createdByToken: NullableString,
  revokedAt: NullableString,
  status: InviteLinkStatusSchema,
});

export type InviteLink = typeof InviteLinkSchema.Type;

export const InviteLinkList = Schema.Array(InviteLinkSchema);

export const CreatedInviteLinkSchema = Schema.Struct({
  ...InviteLinkFields,
  token: Schema.String,
  url: Schema.String,
});

export type CreatedInviteLink = typeof CreatedInviteLinkSchema.Type;

export const TokenKindSchema = Schema.Literals(["api", "session"]);

export type TokenKind = typeof TokenKindSchema.Type;

const TokenSchema = Schema.Struct({
  createdAt: Schema.String,
  expiresAt: NullableString,
  id: Schema.String,
  kind: TokenKindSchema,
  lastUsedAt: NullableString,
  name: Schema.String,
  namespaces: Schema.Array(Schema.String),
  ownerEmail: NullableString,
  revokedAt: NullableString,
  scopes: Schema.Array(Schema.String),
});

export type Token = typeof TokenSchema.Type;

export const TokenList = Schema.Array(TokenSchema);

export const IssuedTokenSchema = Schema.Struct({
  expiresAt: NullableString,
  id: Schema.String,
  name: Schema.String,
  namespaces: Schema.Array(Schema.String),
  ownerEmail: NullableString,
  scopes: Schema.Array(Schema.String),
  token: Schema.String,
});

export type IssuedToken = typeof IssuedTokenSchema.Type;

/** detail は JSON 文字列か object（形は action ごとに違うので、中身は表示のときに読む）。 */
const AuditDetailSchema = Schema.NullOr(
  Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)])
);

const AuditEntrySchema = Schema.Struct({
  action: Schema.String,
  actorEmail: NullableString,
  at: Schema.String,
  detail: Schema.optional(AuditDetailSchema),
  id: Schema.Int,
  site: NullableString,
  tokenId: NullableString,
});

export type AuditEntry = typeof AuditEntrySchema.Type;

export const AuditList = Schema.Array(AuditEntrySchema);

export const RollbackResult = Schema.Struct({
  previous: Schema.NullOr(Schema.Int),
  revision: Schema.Int,
  site: Schema.String,
  url: Schema.String,
});

/** 形を見ない応答（PUT / DELETE の確認だけ）。 */
export const Ignored = Schema.Unknown;
