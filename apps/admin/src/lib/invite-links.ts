/** 招待リンクの表示と発行の既定値（docs/API.md の「招待リンク」）。 */
import type { InviteLink, InviteLinkStatus } from "./api/schema.ts";

export const LINK_STATUS_LABEL: Readonly<Record<InviteLinkStatus, string>> = {
  active: "有効",
  exhausted: "使い切り",
  expired: "期限切れ",
  revoked: "失効",
  "target-gone": "対象なし",
};

export const EXPIRY_PRESETS = [
  { days: 1, label: "1 日" },
  { days: 7, label: "7 日" },
  { days: 30, label: "30 日" },
  { days: 90, label: "90 日" },
] as const;

export const DEFAULT_EXPIRY_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 90 日ちょうどは API の上限に当たるので、1 分手前にする。 */
export const expiresAtAfterDays = (days: number, now: number): string =>
  new Date(now + days * DAY_MS - (days >= 90 ? 60 * 1000 : 0)).toISOString();

/** そのリンクがこの対象（サイト全体なら null、パスならそのパス）向けか。 */
export const isLinkFor = (link: InviteLink, path: string | null): boolean =>
  link.path === path;

export const activeFirst = (
  links: readonly InviteLink[]
): readonly InviteLink[] =>
  [...links].toSorted(
    (a, b) => Number(b.status === "active") - Number(a.status === "active")
  );
