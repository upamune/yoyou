/**
 * 公開範囲（SPEC 3.4）の判定。D1 から読んだ値だけを使う純粋関数。
 *
 * - public: 誰でも閲覧可
 * - invited: 招待されたメールアドレス（viewer / editor）と所有者
 * - private: 所有者と editor
 */

export type Visibility = "invited" | "private" | "public";

export type Role = "editor" | "viewer";

export interface PathRule {
  readonly pathPrefix: string;
  readonly visibility: Visibility;
}

/**
 * 規則のパスがファイルパスに当たるか。"/" で終わる規則は前方一致、
 * それ以外はそのパス自身かその配下（"/admin" は "/administrator" に当たらない）。
 */
const ruleMatches = (prefix: string, filePath: string): boolean =>
  prefix.endsWith("/")
    ? filePath.startsWith(prefix)
    : filePath === prefix || filePath.startsWith(`${prefix}/`);

const RESTRICTIVENESS: Readonly<Record<Visibility, number>> = {
  invited: 1,
  private: 2,
  public: 0,
};

/** 長い規則が勝ち、同じ長さなら制限の強いほうが勝つ。 */
const outranks = (rule: PathRule, best: PathRule | null): boolean => {
  if (best === null || rule.pathPrefix.length !== best.pathPrefix.length) {
    return rule.pathPrefix.length > (best?.pathPrefix.length ?? -1);
  }

  return RESTRICTIVENESS[rule.visibility] > RESTRICTIVENESS[best.visibility];
};

/**
 * ファイルに効く公開範囲。当たる規則のうち最長のものを採り、無ければサイトの既定。
 * filePath はデコード済みで index.html まで補ったもの（"/docs/" → "/docs/index.html"）を渡す。
 * 実際に返すファイルで判定するので、"/docs/" と "/docs/index.html" で結果がずれない。
 */
export const effectiveVisibility = (
  siteVisibility: Visibility,
  rules: readonly PathRule[],
  filePath: string
): Visibility => {
  let best: PathRule | null = null;

  for (const rule of rules) {
    if (ruleMatches(rule.pathPrefix, filePath) && outranks(rule, best)) {
      best = rule;
    }
  }

  return best?.visibility ?? siteVisibility;
};

/**
 * プレビュー（/rev/<n>/）の公開範囲。リビジョン番号は連番で推測できるので、
 * 未公開の下書き（activate=false）や取り下げた旧版がインターネットに出ないよう、
 * public は invited に引き上げる（招待した人には見せられる）。
 */
export const previewVisibility = (visibility: Visibility): Visibility =>
  visibility === "public" ? "invited" : visibility;

const ALLOWED_ROLES: Readonly<Record<Visibility, readonly Role[]>> = {
  invited: ["viewer", "editor"],
  private: ["editor"],
  public: ["viewer", "editor"],
};

/** 所有者ではない閲覧者が、招待のロールで見てよいか。 */
export const roleCanView = (visibility: Visibility, role: Role | null) =>
  role !== null && ALLOWED_ROLES[visibility].includes(role);

/** メールアドレスは大文字小文字を区別せずに比べる（招待は小文字で保存されている）。 */
const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export const isOwner = (ownerEmail: string | null, email: string): boolean =>
  ownerEmail !== null && normalizeEmail(ownerEmail) === email;
