/**
 * プラットフォーム API の呼び出し元サイトと閲覧者を決め、読み書きの可否を判定する。
 *
 * - サイト: リクエストの Host（<site>.<BASE_DOMAIN>）。API はサイトと同一オリジンの
 *   /_yoyou/api/ に置くので、ページの JS からは相対パスで呼べ、別サイトの JS は
 *   同一オリジンとして読めない（SPEC 3.6 のオリジン分離をそのまま使う）
 * - 閲覧者: 配信 Worker と同じ Cloudflare Access の JWT（ヘッダか、配信 Worker が発行する __Host- の Cookie）
 * - 可否: サイトの公開範囲で「読める」を決め、読める人のうち同定できた人が書ける
 */
import {
  hashTokenHex,
  identifyViewer,
  inPublicationWindow,
  readAccessConfig,
} from "@yoyou/access";
import type { KeyStore } from "@yoyou/access";
import { Effect, Option, Schema } from "effect";
import { flow } from "effect/Function";

import { isReservedSiteName, SiteName, VisibilitySchema } from "../domain.ts";
import type { Visibility } from "../domain.ts";
import { NotFound, StorageError, Unauthorized } from "../errors.ts";
import { batch, d1 } from "../repo.ts";
import type { Bindings } from "../sites.ts";

/** サイトに対する閲覧者の立場。null は所有者でも招待されてもいない（匿名を含む）。 */
export type ViewerRole = "editor" | "owner" | "viewer";

export interface SiteAccess {
  readonly site: string;
  /**
   * サイトの代（sites.created_at）。消して同じ名前で作り直したサイトを前のサイトと区別する
   * （Durable Object は名前で選ぶので、前のサイトのものに当たりうる）。
   */
  readonly incarnation: string;
  readonly publishUntil?: string | null;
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

  const name = Option.getOrNull(decodeSiteName(host.slice(0, -suffix.length)));

  // 予約名（admin / api / www）はサイトとして配信しないので、プラットフォーム API もサイトとして扱わない。
  return name === null || isReservedSiteName(name) ? null : name;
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

/** サイトが無い・読めない・削除や作り直しで失効したは同じ 404 にして、サイトの存在を漏らさない（配信 Worker と同じ）。 */
export const siteNotFound = () => new NotFound({ message: "not found" });

/**
 * 認可の時点で読んだサイト（名前と代）が、削除されず・作り直されず生きていることを
 * 同じ SQL 文の中で原子的に確かめる条件。
 */
export const liveSiteSql = (
  siteParam: string,
  incarnationParam: string
): string =>
  `EXISTS (SELECT 1 FROM sites WHERE name = ${siteParam} AND created_at = ${incarnationParam} AND deleting_at IS NULL)`;

/**
 * 原子的な書き込みが 0 行で弾かれたあと、エラーの種類（404 失効 vs 413 上限超過）を
 * 決めるためだけに呼ぶ。書き込み自体の成否は常に書き込み SQL の liveSiteSql で守る。
 */
export const siteIsLive = (
  db: D1Database,
  access: Pick<SiteAccess, "incarnation" | "site">
) =>
  d1(
    "sites.isLive",
    async () =>
      await db
        .prepare(
          "SELECT 1 AS found FROM sites WHERE name = ?1 AND created_at = ?2 AND deleting_at IS NULL"
        )
        .bind(access.site, access.incarnation)
        .first<{ found: number }>()
  ).pipe(Effect.map((row) => row !== null));

const roleOf = (
  ownerEmail: string | null,
  email: string | null,
  invited: ViewerRole | null
): ViewerRole | null => {
  if (email === null) {
    return null;
  }

  if (ownerEmail !== null && ownerEmail.trim().toLowerCase() === email) {
    return "owner";
  }

  return invited;
};

/** D1 の行も形を確かめてから使う（食い違ったら StorageError）。 */
const SiteAccessRows = Schema.Array(
  Schema.Struct({
    createdAt: Schema.String,
    deletingAt: Schema.NullOr(Schema.String),
    ownerEmail: Schema.NullOr(Schema.String),
    publishFrom: Schema.NullOr(Schema.String),
    publishUntil: Schema.NullOr(Schema.String),
    visibility: VisibilitySchema,
  })
);

const InvitationRows = Schema.Array(
  Schema.Struct({ role: Schema.Literals(["viewer", "editor"]) })
);

const decodeRows = <S extends Schema.Decoder<unknown>>(schema: S) =>
  flow(
    Schema.decodeUnknownEffect(schema),
    Effect.mapError(
      (cause) => new StorageError({ cause, operation: "sites.access" })
    )
  );

/**
 * サイトと（同定できていれば）閲覧者の招待を 1 往復で読む（docs/COST.md）。
 * 閲覧者の検証は D1 を使わないので先に済ませ、そのメールアドレスで招待を引く。
 */
const loadSiteAccess = (db: D1Database, site: string, email: string | null) =>
  batch(db, "sites.access", [
    db
      .prepare(
        `SELECT visibility, publish_from AS publishFrom, publish_until AS publishUntil, owner_email AS ownerEmail, created_at AS createdAt,
                deleting_at AS deletingAt
           FROM sites WHERE name = ?`
      )
      .bind(site),
    ...(email === null
      ? []
      : [
          db
            .prepare(
              "SELECT role FROM site_invitations WHERE site = ? AND email = ?"
            )
            .bind(site, email),
        ]),
  ]).pipe(
    Effect.flatMap(([sites, invitations]) =>
      Effect.all({
        invitations: decodeRows(InvitationRows)(invitations?.results ?? []),
        sites: decodeRows(SiteAccessRows)(sites?.results ?? []),
      })
    ),
    Effect.map(({ invitations, sites }) => ({
      invited: invitations[0]?.role ?? null,
      site: sites[0] ?? null,
    }))
  );

export interface ResolveInput {
  readonly env: Bindings;
  readonly request: Request;
  readonly keyStore: KeyStore;
  readonly nowSeconds: number;
}

const findSiteSession = (
  db: D1Database,
  host: string,
  now: string,
  token: string
) =>
  hashTokenHex(token).pipe(
    Effect.flatMap((tokenHash) =>
      d1(
        "siteSessions.find",
        async () =>
          await db
            .prepare(
              `SELECT email FROM site_sessions
                WHERE token_hash = ?1 AND host = ?2 AND expires_at > ?3`
            )
            .bind(tokenHash, host, now)
            .first<{ email: string }>()
      )
    ),
    Effect.map((row) => row?.email ?? null)
  );

/** 閲覧者のメールアドレス。Access が未設定なら誰も同定しない（public だけが読める）。 */
const viewerEmail = (input: ResolveInput, host: string) => {
  const siteConfig = readAccessConfig(
    input.env.ACCESS_TEAM_DOMAIN,
    input.env.ACCESS_AUD
  );

  const adminConfig = readAccessConfig(
    input.env.ACCESS_TEAM_DOMAIN,
    input.env.ADMIN_ACCESS_AUD
  );

  if (siteConfig === null && adminConfig === null) {
    return Effect.succeed(null);
  }

  const now = new Date(input.nowSeconds * 1000).toISOString();

  return identifyViewer(
    input.request,
    siteConfig,
    input.keyStore,
    input.nowSeconds,
    (token) => findSiteSession(input.env.DB, host, now, token)
  );
};

/**
 * 呼び出し元サイトと閲覧者を解決する。サイトが無い・Host がサイトでない・読めないは 404。
 * 書けるのは「読めて、かつ同定できた人」: public のサイトでも匿名は読むだけ
 * （インターネットからの書き込みを受けない）。
 */
export const resolveAccess = (input: ResolveInput) =>
  Effect.gen(function* resolve() {
    const url = new URL(input.request.url);
    const host = url.hostname.toLowerCase();
    const name = siteFromHost(host, input.env.BASE_DOMAIN);

    if (name === null) {
      return yield* siteNotFound();
    }

    const email = yield* viewerEmail(input, host);
    const { invited, site } = yield* loadSiteAccess(input.env.DB, name, email);

    // 削除中のサイトは無いものとして扱う（削除が掃除している最中に書かせない）。
    if (site === null || site.deletingAt !== null) {
      return yield* siteNotFound();
    }

    const role = roleOf(site.ownerEmail, email, invited);

    const visibility = inPublicationWindow(site, input.nowSeconds)
      ? site.visibility
      : "private";

    if (!canRead(visibility, role)) {
      return yield* siteNotFound();
    }

    return {
      canWrite: email !== null,
      email,
      incarnation: site.createdAt,
      publishUntil: canRead("private", role) ? null : site.publishUntil,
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
