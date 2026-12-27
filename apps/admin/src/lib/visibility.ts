/**
 * 公開範囲の表示と判定（配信 Worker の判定の写し。docs/DELIVERY.md の「公開範囲の判定」）。
 * 画面で「このパスは誰に見えるか」を出すために使う。正は配信 Worker で、ここは説明用。
 */
import type { PathRule, SiteDetail, Visibility } from "./api/schema.ts";

export const VISIBILITIES: readonly Visibility[] = [
  "public",
  "invited",
  "private",
];

export const VISIBILITY_LABEL: Readonly<Record<Visibility, string>> = {
  invited: "招待のみ",
  private: "非公開",
  public: "公開",
};

export const VISIBILITY_HINT: Readonly<Record<Visibility, string>> = {
  invited: "所有者と招待した人（viewer / editor）",
  private: "所有者と editor の招待だけ",
  public: "インターネットの誰でも",
};

/** 制限の強さ（大きいほど強い）。 */
const STRICTNESS: Readonly<Record<Visibility, number>> = {
  invited: 1,
  private: 2,
  public: 0,
};

/** 規則のパスがファイルのパスに当たるか。"/" で終われば前方一致、そうでなければ自身かその配下。 */
export const ruleMatches = (rulePath: string, filePath: string): boolean =>
  rulePath.endsWith("/")
    ? filePath.startsWith(rulePath)
    : filePath === rulePath || filePath.startsWith(`${rulePath}/`);

/** 判定は index.html を補ったパスで行う（/docs/ と /docs/index.html で結果がずれない）。 */
const withIndex = (path: string): string =>
  path.endsWith("/") ? `${path}index.html` : path;

/** ファイルのパスに当たる規則のうち最長のもの（同じ長さなら制限の強いほう）。 */
export const ruleFor = (
  rules: readonly PathRule[],
  path: string
): PathRule | null => {
  const file = withIndex(path);
  let best: PathRule | null = null;

  for (const rule of rules) {
    if (!ruleMatches(rule.pathPrefix, file)) {
      continue;
    }

    if (
      best === null ||
      rule.pathPrefix.length > best.pathPrefix.length ||
      (rule.pathPrefix.length === best.pathPrefix.length &&
        STRICTNESS[rule.visibility] > STRICTNESS[best.visibility])
    ) {
      best = rule;
    }
  }

  return best;
};

/** そのパスの実効の公開範囲。 */
export const effectiveVisibility = (
  siteVisibility: Visibility,
  rules: readonly PathRule[],
  path: string
): Visibility => ruleFor(rules, path)?.visibility ?? siteVisibility;

/** パス規則に入れてよいパスか（管理 API の検証と同じ: / 始まり、512 文字以内、空・.・.. のセグメントなし）。 */
export const pathRuleProblem = (path: string): string | null => {
  if (!path.startsWith("/")) {
    return "パスは / で始めてください";
  }

  if (path.length > 512) {
    return "パスは 512 文字以内にしてください";
  }

  const segments = path.slice(1).split("/");
  const inner = path.endsWith("/") ? segments.slice(0, -1) : segments;

  if (
    path !== "/" &&
    inner.some(
      (segment) => segment === "" || segment === "." || segment === ".."
    )
  ) {
    return "空のセグメント・.・.. は使えません";
  }

  // oxlint-disable-next-line no-control-regex -- 制御文字の検出が目的
  return /[\u0000-\u001F\u007F]/u.test(path) ? "制御文字は使えません" : null;
};

type OpenSite = Pick<
  SiteDetail,
  "url" | "visibility" | "publishFrom" | "publishUntil"
> & {
  readonly pathRules?: readonly PathRule[];
};

/**
 * 管理画面の「開く」専用。管理ホストのセッションはサイトに届かないため、
 * 閲覧に認証が要るページはサイトログインを通して元のパスへ戻す。
 * プレビューは public でも招待制。コピー・共有用の URL は変更しない。
 */
export const openUrl = (site: OpenSite, path = "/"): string => {
  const { publishFrom = null, publishUntil = null } = site;
  const now = Date.now();

  const inWindow =
    (publishFrom === null || now >= Date.parse(publishFrom)) &&
    (publishUntil === null || now < Date.parse(publishUntil));

  const url = new URL(site.url);

  if (
    inWindow &&
    !path.startsWith("/rev/") &&
    effectiveVisibility(site.visibility, site.pathRules ?? [], path) ===
      "public"
  ) {
    url.pathname = path;
  } else {
    url.pathname = "/_yoyou/login";
    url.searchParams.set("next", path);
  }

  return url.href;
};
