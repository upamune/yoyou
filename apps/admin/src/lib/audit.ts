/** 監査ログ（docs/API.md の「監査ログの action」）の表示。 */
import { Option, Schema } from "effect";

import type { AuditEntry } from "./api/schema.ts";

const ACTION_LABEL = new Map([
  ["revision.deploy", "デプロイ"],
  ["revision.prune", "リビジョンの片付け"],
  ["revision.rollback", "ロールバック"],
  ["session.issue", "管理セッションの開始"],
  ["session.revoke", "管理セッションの終了"],
  ["site.create", "サイトの作成"],
  ["site.delete", "サイトの削除"],
  ["site.delete.failed", "サイトの削除に失敗"],
  ["site.delete.start", "サイトの削除を開始"],
  ["site.invitation.delete", "招待を外す"],
  ["site.invitation.put", "招待"],
  ["site.inviteLink.create", "招待リンクの発行"],
  ["site.inviteLink.join", "招待リンクで参加"],
  ["site.inviteLink.revoke", "招待リンクの失効"],
  ["site.pathRule.delete", "パス規則を外す"],
  ["site.pathRule.put", "パス規則の設定"],
  ["site.publication", "公開期間の変更"],
  ["site.visibility", "公開範囲の変更"],
  ["token.issue", "トークンの発行"],
  ["token.revoke", "トークンの失効"],
]);

export const actionLabel = (action: string): string =>
  ACTION_LABEL.get(action) ?? action;

/** 操作の大まかな種類（色分けと絞り込みに使う）。 */
export type ActionGroup = "deploy" | "sharing" | "token" | "danger";

export const actionGroup = (action: string): ActionGroup => {
  if (action.startsWith("site.delete") || action.endsWith(".revoke")) {
    return "danger";
  }

  if (action.startsWith("revision.") || action === "site.create") {
    return "deploy";
  }

  if (action.startsWith("token.") || action.startsWith("session.")) {
    return "token";
  }

  return "sharing";
};

const isText = Schema.is(Schema.String);
const DetailRecord = Schema.Record(Schema.String, Schema.Unknown);
const decodeRecord = Schema.decodeUnknownOption(DetailRecord);

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown)
);

const pairsOf = (
  record: typeof DetailRecord.Type
): readonly (readonly [string, string])[] =>
  Object.entries(record).map(([key, item]) => [
    key,
    Array.isArray(item) ? item.join(", ") : String(item),
  ]);

/** detail（JSON 文字列か object）を表示用の key=value の並びにする。読めなければ空。 */
export const auditDetail = (
  detail: AuditEntry["detail"]
): readonly (readonly [string, string])[] => {
  if (detail === null || detail === undefined) {
    return [];
  }

  if (!isText(detail)) {
    return pairsOf(detail);
  }

  const parsed = decodeJson(detail);

  if (Option.isNone(parsed)) {
    return detail === "" ? [] : [["detail", detail]];
  }

  return Option.match(decodeRecord(parsed.value), {
    onNone: () => [],
    onSome: pairsOf,
  });
};

/** 監査ログの 1 行の見出し（だれが・なにを）。 */
export const auditActor = (entry: AuditEntry): string =>
  entry.actorEmail ?? entry.tokenId ?? "（不明）";
