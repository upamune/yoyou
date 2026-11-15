/**
 * プラットフォーム API の呼び出し元サイトと閲覧者を決め、読み書きの可否を判定する。
 *
 * - サイト: リクエストの Host（<site>.<BASE_DOMAIN>）。API はサイトと同一オリジンの
 *   /_yoyou/api/ に置くので、ページの JS からは相対パスで呼べ、別サイトの JS は
 *   同一オリジンとして読めない（SPEC 3.6 のオリジン分離をそのまま使う）
 * - 閲覧者: 配信 Worker と同じ Cloudflare Access の JWT（ヘッダか、配信 Worker が発行する __Host- の Cookie）
 * - 可否: サイトの公開範囲で「読める」を決め、読める人のうち同定できた人が書ける
 */
import { identifyViewer, readAccessConfig } from "@yoyou/access";
import type { KeyStore } from "@yoyou/access";
import { Effect, Option, Schema } from "effect";

import { SiteName } from "../domain";
import type { Visibility } from "../domain";
import { NotFound, Unauthorized } from "../errors";
import { findInvitationRole, findSite } from "../repo";
import type { Bindings } from "../sites";

/** サイトに対する閲覧者の立場。null は所有者でも招待されてもいない（匿名を含む）。 */
export type ViewerRole = "editor" | "owner" | "viewer";

export interface SiteAccess {
  readonly site: string;
  /**
   * サイトの代（sites.created_at）。消して同じ名前で作り直したサイトを前のサイトと区別する
   * （Durable Object は名前で選ぶので、前のサイトのものに当たりうる）。
   */
  readonly incarnation: string;
  readonly visibility: Visibility;
  /** Access で同定できた閲覧者のメールアドレス（小文字）。匿名なら null。 */
  readonly email: string | null;
  readonly role: ViewerRole | null;
  /** 書き込み（DB の作成・更新・削除、ファイルのアップロード・削除）ができるか。 */
  readonly canWrite: boolean;
}

/** プラットフォーム API の 1 リクエスト分の実行文脈。 */
export interface PlatformContext {
  readonly env: Bindings;
  readonly access: SiteAccess;
  readonly now: string;
}

const decodeSiteName = Schema.decodeUnknownOption(SiteName);

/**
 * Host からサイト名を取り出す。ベースドメイン直下の 1 ラベルで、サイト名として
 * 正しいもの（予約名を除く）だけ。それ以外（api.<BASE_DOMAIN> など）は null。
 */
export const siteFromHost = (
  hostname: string,
  baseDomain: string
): string | null => {
  const host = hostname.toLowerCase();
  const suffix = `.${baseDomain.toLowerCase()}`;

  if (!host.endsWith(suffix)) {
    return null;
  }

  return Option.getOrNull(decodeSiteName(host.slice(0, -suffix.length)));
};

const READ_ROLES: Readonly<Record<Visibility, readonly ViewerRole[] | null>> = {
  // null = 閲覧者を問わない
  invited: ["owner", "editor", "viewer"],
  private: ["owner", "editor"],
  public: null,
};

/** 公開範囲と立場から、読めるか。 */
export const canRead = (
  visibility: Visibility,
  role: ViewerRole | null
): boolean => {
  const allowed = READ_ROLES[visibility];

  return allowed === null || (role !== null && allowed.includes(role));
};

/** サイトが無い・読めないは同じ 404 にして、サイトの存在を漏らさない（配信 Worker と同じ）。 */
const notFound = () => new NotFound({ message: "not found" });

const roleOf = (
  db: D1Database,
  site: string,
  ownerEmail: string | null,
  email: string | null
) => {
  if (email === null) {
    return Effect.succeed(null);
  }

  if (ownerEmail !== null && ownerEmail.trim().toLowerCase() === email) {
    return Effect.succeed<ViewerRole>("owner");
  }

  return findInvitationRole(db, site, email);
};

export interface ResolveInput {
  readonly env: Bindings;
  readonly request: Request;
  readonly keyStore: KeyStore;
  readonly nowSeconds: number;
}

/** 閲覧者のメールアドレス。Access が未設定なら誰も同定しない（public だけが読める）。 */
const viewerEmail = (input: ResolveInput) => {
  const config = readAccessConfig(
    input.env.ACCESS_TEAM_DOMAIN,
    input.env.ACCESS_AUD
  );

  return config === null
    ? Effect.succeed(null)
    : identifyViewer(input.request, config, input.keyStore, input.nowSeconds);
};

/**
 * 呼び出し元サイトと閲覧者を解決する。サイトが無い・Host がサイトでない・読めないは 404。
 * 書けるのは「読めて、かつ同定できた人」: public のサイトでも匿名は読むだけ
 * （インターネットからの書き込みを受けない）。
 */
export const resolveAccess = (input: ResolveInput) =>
  Effect.gen(function* resolve() {
    const url = new URL(input.request.url);
    const name = siteFromHost(url.hostname, input.env.BASE_DOMAIN);

    if (name === null) {
      return yield* notFound();
    }

    const site = yield* findSite(input.env.DB, name);

    // 削除中のサイトは無いものとして扱う（削除が掃除している最中に書かせない）。
    if (site === null || site.deletingAt !== null) {
      return yield* notFound();
    }

    const email = yield* viewerEmail(input);
    const role = yield* roleOf(input.env.DB, name, site.ownerEmail, email);

    if (!canRead(site.visibility, role)) {
      return yield* notFound();
    }

    return {
      canWrite: email !== null,
      email,
      incarnation: site.createdAt,
      role,
      site: name,
      visibility: site.visibility,
    } satisfies SiteAccess;
  });

export const LOGIN_PATH = "/_yoyou/login";

/** 書き込みの前に呼ぶ。匿名なら 401（ページ側は LOGIN_PATH へ誘導する）。 */
export const requireWrite = (access: SiteAccess) =>
  access.canWrite
    ? Effect.void
    : Effect.fail(
        new Unauthorized({
          message: `書き込みにはログインが必要です（${LOGIN_PATH}）`,
        })
      );
