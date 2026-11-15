/**
 * 招待された側の見え方（共有パネルのプレビュー）。
 *
 * 招待の対象（サイト全体か、あるパス規則）とロール（viewer / editor）から、サイトの各区画
 * （サイト全体と各パス規則）を見られるか、デプロイ・プラットフォーム API・共有設定の変更ができるかを出す。
 * 判定は docs/DELIVERY.md の表と docs/API.md の「招待（サイト単位とパス単位）」に従う。
 */
import type { PathRule, Role, Visibility } from "./api/schema.ts";
import { effectiveVisibility, ruleMatches } from "./visibility.ts";

export interface InviteTarget {
  readonly role: Role;
  /** パス単位の招待ならパス規則のパス、サイト全体なら null。 */
  readonly path: string | null;
}

interface AreaAccess {
  /** 区画のパス（サイト全体は "/"）。 */
  readonly path: string;
  readonly visibility: Visibility;
  /** この区画で招待のロールが効くか。 */
  readonly covered: boolean;
  readonly canView: boolean;
}

interface Capability {
  readonly key: "deploy" | "platform" | "share";
  readonly label: string;
  readonly allowed: boolean;
  readonly note: string;
}

export interface InvitePreview {
  readonly areas: readonly AreaAccess[];
  readonly capabilities: readonly Capability[];
}

const canViewWith = (visibility: Visibility, role: Role | null): boolean => {
  if (visibility === "public") {
    return true;
  }

  if (role === null) {
    return false;
  }

  return visibility === "invited" || role === "editor";
};

/**
 * プラットフォーム API の可否（docs/PLATFORM.md の「読み書きの可否」）。サイト全体の公開範囲と
 * サイト単位の招待だけで決まり、パス規則とパス単位の招待は効かない。public ならログインした人は誰でも書ける。
 */
const platformAccess = (
  siteVisibility: Visibility,
  target: InviteTarget
): Pick<Capability, "allowed" | "note"> => {
  if (siteVisibility === "public") {
    return { allowed: true, note: "public のサイトはログインした人なら誰でも" };
  }

  const siteRole = target.path === null ? target.role : null;

  if (siteRole === null) {
    return {
      allowed: false,
      note: "パス単位の招待は効かない（サイト単位のみ）",
    };
  }

  return canViewWith(siteVisibility, siteRole)
    ? { allowed: true, note: `${siteRole} として` }
    : { allowed: false, note: "private のサイトは editor だけ" };
};

const capabilitiesOf = (
  siteVisibility: Visibility,
  target: InviteTarget
): readonly Capability[] => {
  const siteEditor = target.path === null && target.role === "editor";
  const platform = platformAccess(siteVisibility, target);

  return [
    {
      allowed: siteEditor,
      key: "deploy",
      label: "デプロイ・ロールバック",
      note: siteEditor
        ? "@invited のトークンか管理セッションで"
        : "サイト全体の editor だけ（パス単位では不可）",
    },
    {
      allowed: platform.allowed,
      key: "platform",
      label: "DB・ファイルなどのプラットフォーム API",
      note: platform.note,
    },
    {
      allowed: false,
      key: "share",
      label: "公開範囲・招待の変更",
      note: "share 権限のあるトークンだけ",
    },
  ];
};

/** 招待の対象とロールから、区画ごとの閲覧可否とできることを出す。 */
export const previewInvite = (
  siteVisibility: Visibility,
  rules: readonly PathRule[],
  target: InviteTarget
): InvitePreview => {
  const paths = ["/", ...rules.map((rule) => rule.pathPrefix)];

  const areas = paths.map((path) => {
    const visibility = effectiveVisibility(siteVisibility, rules, path);
    const covered = target.path === null || ruleMatches(target.path, path);

    return {
      canView: canViewWith(visibility, covered ? target.role : null),
      covered,
      path,
      visibility,
    };
  });

  return { areas, capabilities: capabilitiesOf(siteVisibility, target) };
};
