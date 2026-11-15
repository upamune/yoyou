/** 共有の画面で共通に使う部品（ロールの選択肢と、招待リンクの状態のバッジ）。 */
import type { InviteLinkStatus } from "../lib/api/schema.ts";
import { LINK_STATUS_LABEL } from "../lib/invite-links.ts";
import { Badge } from "./ui/badge.tsx";
import type { BadgeTone } from "./ui/badge.tsx";

export const ROLE_OPTIONS = [
  { hint: "見るだけ", label: "viewer", value: "viewer" },
  {
    hint: "非公開の部分も見られる。サイト全体ならデプロイも",
    label: "editor",
    value: "editor",
  },
] as const;

const LINK_STATUS_TONE: Readonly<Record<InviteLinkStatus, BadgeTone>> = {
  active: "ok",
  exhausted: "muted",
  expired: "muted",
  revoked: "danger",
  "target-gone": "warn",
};

export const LinkStatusBadge = ({
  status,
}: {
  readonly status: InviteLinkStatus;
}) => (
  <Badge tone={LINK_STATUS_TONE[status]}>{LINK_STATUS_LABEL[status]}</Badge>
);
