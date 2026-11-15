/** URL のクエリ（外部入力）の検証。読めない値は既定に倒す。 */
import { Option, Schema } from "effect";

import { TokenKindSchema, VisibilitySchema } from "./api/schema.ts";

/** URL のクエリを解いた値（TanStack Router が JSON として読んだもの）。 */
type RawSearch = Readonly<Record<string, Schema.Json>>;

const decodeOr =
  <S extends Schema.Decoder<unknown>>(schema: S, fallback: S["Type"]) =>
  (input: RawSearch): S["Type"] =>
    Option.getOrElse(Schema.decodeOption(schema)(input), () => fallback);

const SitesSearchSchema = Schema.Struct({
  q: Schema.optionalKey(Schema.String),
  visibility: Schema.optionalKey(VisibilitySchema),
});

export const SITE_TABS = [
  "overview",
  "revisions",
  "access",
  "links",
  "activity",
] as const;

const SiteSearchSchema = Schema.Struct({
  tab: Schema.optionalKey(Schema.Literals(SITE_TABS)),
});

const TokensSearchSchema = Schema.Struct({
  kind: Schema.optionalKey(TokenKindSchema),
});

export type TokensSearch = typeof TokensSearchSchema.Type;

const AuditSearchSchema = Schema.Struct({
  group: Schema.optionalKey(
    Schema.Literals(["deploy", "sharing", "token", "danger"])
  ),
  limit: Schema.optionalKey(Schema.Literals(["100", "200", "500"])),
  site: Schema.optionalKey(Schema.String),
});

export type AuditSearch = typeof AuditSearchSchema.Type;

/** 検索条件から 1 項目を外す（exactOptionalPropertyTypes のもとで、undefined を入れずに消す）。 */
export const without = <S extends object, K extends keyof S>(
  search: S,
  key: K
): Omit<S, K> => {
  const { [key]: _removed, ...rest } = search;

  return rest;
};

/** 項目ごとに検証し、壊れた項目だけを落とす。 */
const decodeFields =
  <S extends Schema.Decoder<unknown>>(schema: S) =>
  (input: RawSearch): S["Type"] => {
    const kept = Object.fromEntries(
      Object.entries(input).filter(([key, value]) =>
        Option.isSome(Schema.decodeOption(schema)({ [key]: value }))
      )
    );

    return decodeOr(schema, {})(kept);
  };

export const validateSitesSearch = decodeFields(SitesSearchSchema);
export const validateSiteSearch = decodeFields(SiteSearchSchema);
export const validateTokensSearch = decodeFields(TokensSearchSchema);
export const validateAuditSearch = decodeFields(AuditSearchSchema);
