import { Effect } from "effect";
import type { Schema } from "effect";

import { requireScope } from "./auth.ts";
import { isReservedSiteName, reservedSiteNameMessage } from "./domain.ts";
import type { Role, Visibility } from "./domain.ts";
import { BadRequest, Conflict, Forbidden, NotFound } from "./errors.ts";
import type { AppError } from "./errors.ts";
import type { Limiter } from "./objects/limiter.ts";
import type { Room } from "./objects/room.ts";
import type { Warehouse } from "./objects/warehouse.ts";
import {
  abandonRevisionStatement,
  allocateRevision,
  auditStatement,
  batch,
  deleteInvitationStatement,
  deletePathInvitationsOfRuleStatement,
  deletePathInvitationStatement,
  deleteRetiredRevisionStatement,
  deletePathRuleStatement,
  findPathRule,
  findPreviousReadyRevision,
  findRevision,
  findSite,
  findSiteWithInvitationRole,
  finishRevisionStatement,
  isRetiredRevision,
  insertSiteStatement,
  listEditableSiteNames,
  listInvitations,
  listPathRules,
  listRevisions,
  listSites,
  retireRevisions,
  setCurrentRevisionStatement,
  setPublicationStatement,
  setVisibilityStatement,
  upsertInvitationStatement,
  upsertPathInvitationStatement,
  upsertPathRuleStatement,
} from "./repo.ts";
import type { AuditDetail, PathRuleRow, SiteRow } from "./repo.ts";
import {
  deletePointer,
  deleteSnapshot,
  validateSnapshotKeys,
  writePointer,
  writeSnapshot,
} from "./snapshot.ts";
import type { UploadFile } from "./snapshot.ts";
import { hasScope, invitationEmail, matchesNamespace } from "./token.ts";
import type { Principal } from "./token.ts";

export interface Bindings {
  readonly BASE_DOMAIN: string;
  readonly DB: D1Database;
  readonly SITES: R2Bucket;
  /** Access のチームドメイン（例: myteam.cloudflareaccess.com）。プラットフォーム API の閲覧者の同定に使う。 */
  readonly ACCESS_TEAM_DOMAIN?: string;
  /** Access アプリケーションの AUD タグ（カンマ区切りで複数可）。 */
  readonly ACCESS_AUD?: string;
  /**
   * 管理セッション（POST /v1/session）: 管理用の Access アプリの AUD タグ（カンマ区切りで複数可）。
   * 空なら管理セッションは 503。サイトのログイン用（ACCESS_AUD）とは別のアプリにする。
   */
  readonly ADMIN_ACCESS_AUD?: string;
  /** 管理セッション: admin の権限を与えるメールアドレス（カンマ区切り）。それ以外は deploy ＋ @invited。 */
  readonly ADMIN_EMAILS?: string;
  /** AI: Workers AI のバインディング。無ければ AI は 503。 */
  readonly AI?: AiBinding;
  /** AI: 使うモデル（例: @cf/meta/llama-3.3-70b-instruct-fp8-fast）。空なら AI は 503。 */
  readonly AI_MODEL?: string;
  /** AI: AI_MODEL のほかにページが model で選べる Workers AI のモデル（カンマ区切り。空なら AI_MODEL だけ）。 */
  readonly AI_MODELS?: string;
  /** AI: 画像生成に使うモデル（例: @cf/black-forest-labs/flux-1-schnell）。空なら画像生成は 503。 */
  readonly AI_IMAGE_MODEL?: string;
  /** AI: 1 回の応答の最大トークン数の上限（既定 1024）。 */
  readonly AI_MAX_TOKENS?: string;
  /** AI: 経由させる AI Gateway の ID（任意。キャッシュ・ログ・アカウント単位の上限に使う）。 */
  readonly AI_GATEWAY_ID?: string;
  /** AI: AI Gateway のキャッシュ TTL（秒の正の整数。空・不正なら使わない。AI_GATEWAY_ID があるときだけ有効）。 */
  readonly AI_GATEWAY_CACHE_TTL?: string;
  /** AI: 閲覧者ごとの呼び出し回数の上限（Rate Limiting バインディング）。無ければ回数は数えない。 */
  readonly AI_RATE_LIMIT?: RateLimiter;
  /** AI: 画像生成の呼び出し回数の上限（Rate Limiting バインディング。チャットとは別に数える）。 */
  readonly AI_IMAGE_RATE_LIMIT?: RateLimiter;
  /** AI（Ollama Cloud）: API キー（Secret。ページには渡さない）。無ければ provider: "ollama" は 503。 */
  readonly OLLAMA_API_KEY?: string;
  /** AI（Ollama Cloud）: model を指定しないときのモデル（例: gpt-oss:120b）。 */
  readonly OLLAMA_MODEL?: string;
  /** AI（Ollama Cloud）: OLLAMA_MODEL のほかに選べるモデル（カンマ区切り）。OLLAMA_MODEL と両方空なら 503。 */
  readonly OLLAMA_MODELS?: string;
  /** AI（Ollama Cloud）: 閲覧者ごとの回数の上限（Rate Limiting バインディング）。無ければ AI_RATE_LIMIT の枠で数える。 */
  readonly OLLAMA_RATE_LIMIT?: RateLimiter;
  /** WebSocket: ルームの Durable Object。無ければ WebSocket は 503。 */
  readonly ROOMS?: DurableObjectNamespace<Room>;
  /** Data warehouse: サイトごとのキー・バリューの Durable Object。無ければ 503。 */
  readonly WAREHOUSE?: DurableObjectNamespace<Warehouse>;
  /**
   * Database / File / Warehouse の回数の上限を数える Durable Object（サイトごと）。
   * 無ければ数えない。上限は下の RATE_LIMIT_*（60 秒あたり。0 で数えない。空なら既定値）。
   */
  readonly RATE_LIMITER?: DurableObjectNamespace<Limiter>;
  readonly RATE_LIMIT_DB_SITE?: string;
  readonly RATE_LIMIT_DB_VIEWER?: string;
  readonly RATE_LIMIT_FILES_SITE?: string;
  readonly RATE_LIMIT_FILES_VIEWER?: string;
  readonly RATE_LIMIT_ROOMS_SITE?: string;
  readonly RATE_LIMIT_ROOMS_VIEWER?: string;
  readonly RATE_LIMIT_WAREHOUSE_SITE?: string;
  readonly RATE_LIMIT_WAREHOUSE_VIEWER?: string;
  /**
   * リビジョンの保持数。デプロイのたびに、新しい ready のリビジョンをこの数だけ残し、
   * それより古いもの（現行を除く）のスナップショットと行を消す。0・空・不正なら無制限。
   */
  readonly REVISION_RETENTION?: string;
}

/** Workers AI に渡す会話の 1 発言。 */
interface AiMessage {
  readonly role: "assistant" | "system" | "user";
  readonly content: string;
}

/** Workers AI に渡す入力（キー名は Workers AI の API のまま）。 */
export interface AiInputs {
  readonly messages: readonly AiMessage[];
  readonly max_tokens: number;
  readonly stream: boolean;
  readonly temperature?: number;
}

/** Workers AI の画像生成に渡す入力（FLUX・Stable Diffusion のどちらも受け付けるキーだけ）。 */
export interface AiImageInputs {
  readonly prompt: string;
  readonly seed?: number;
}

export interface AiRunOptions {
  /** AI Gateway を通すときの Gateway の ID。 */
  readonly gateway?: { readonly id: string; readonly cacheTtl?: number };
}

/** Workers AI の応答。JSON（形はモデルごとに違う）か、stream のときの SSE。 */
export type AiOutput =
  | ReadableStream<Uint8Array>
  | Readonly<Record<string, Schema.Json>>;

/** Workers AI のバインディングのうち使う部分（テストで差し替えられるよう最小限にする）。 */
export interface AiBinding {
  run: (
    model: string,
    inputs: AiImageInputs | AiInputs,
    options: AiRunOptions
  ) => Promise<AiOutput>;
}

/** Workers の Rate Limiting バインディング。 */
export interface RateLimiter {
  limit: (options: { key: string }) => Promise<{ success: boolean }>;
}

/** 1 リクエスト分の実行文脈。 */
export interface RequestContext {
  readonly env: Bindings;
  readonly principal: Principal;
  readonly now: string;
}

/** 新規サイトの既定の公開範囲。エージェントが勝手に公開しても外に漏れない側に倒す。 */
const DEFAULT_VISIBILITY: Visibility = "private";

export const siteUrl = (env: Bindings, site: string): string =>
  `https://${site}.${env.BASE_DOMAIN}/`;

export const auditEntry = (
  ctx: RequestContext,
  action: string,
  site: string | null,
  detail: AuditDetail
) => ({
  action,
  actorEmail: ctx.principal.ownerEmail,
  at: ctx.now,
  detail,
  site,
  tokenId: ctx.principal.tokenId,
});

const audit = (
  ctx: RequestContext,
  action: string,
  site: string | null,
  detail: AuditDetail = {}
) => auditStatement(ctx.env.DB, auditEntry(ctx, action, site, detail));

/**
 * D1 の現行リビジョン（正）を R2 のポインタへ書き出す。
 * 書いた値ではなく D1 を読み直して書くので、デプロイ・ロールバックが並行しても
 * 後から書いた側が D1 の最新値に揃える。失敗時は同じリビジョンへの
 * ロールバックを再実行すれば揃え直せる。
 */
const syncPointer = (ctx: RequestContext, name: string, incarnation: string) =>
  Effect.gen(function* sync() {
    const site = yield* findSite(ctx.env.DB, name);

    // 認可した代が削除中でないときだけ書き出す（削除が消した R2 や別の代にポインタを戻さない）。
    if (
      site?.deletingAt === null &&
      site.createdAt === incarnation &&
      site.currentRevision !== null
    ) {
      yield* writePointer(ctx.env.SITES, name, site.currentRevision);
      yield* dropPointerIfReplaced(ctx, name, incarnation);
    }
  });

/**
 * 書いている間にサイトが削除に入った・消された・作り直されたなら、書いたポインタを消す
 * （削除が R2 を掃除したあとに書いたポインタを、作り直したサイトに残さない）。
 */
const dropPointerIfReplaced = (
  ctx: RequestContext,
  name: string,
  incarnation: string
) =>
  findSite(ctx.env.DB, name).pipe(
    Effect.flatMap((after) =>
      after?.deletingAt === null && after.createdAt === incarnation
        ? Effect.void
        : deletePointer(ctx.env.SITES, name)
    )
  );

export const loadSite = (ctx: RequestContext, name: string) =>
  findSite(ctx.env.DB, name).pipe(
    Effect.filterOrFail(
      (site): site is SiteRow => site !== null,
      () => new NotFound({ message: `site ${name} not found` })
    )
  );

/** 削除中のサイトへの変更（デプロイ・ロールバック・共有設定）は 409。 */
const siteBeingDeleted = (site: string) =>
  new Conflict({
    message: `site ${site} は削除中です（DELETE /v1/sites/${site} をやり直すと削除を完了します）`,
  });

/** 削除中のサイトなら 409。 */
const requireActive = (site: SiteRow) =>
  site.deletingAt === null
    ? Effect.void
    : Effect.fail(siteBeingDeleted(site.name));

/** 変更の対象にできるサイト（存在して、削除中でない）。 */
export const loadActiveSite = (ctx: RequestContext, name: string) =>
  loadSite(ctx, name).pipe(Effect.tap(requireActive));

const outsideNamespace = (site: string) =>
  new Forbidden({ message: `このトークンは ${site} に書き込めません` });

const requireNamespace = (ctx: RequestContext, site: string) =>
  matchesNamespace(ctx.principal.namespaces, site)
    ? Effect.void
    : Effect.fail(outsideNamespace(site));

const canDeployTo = (
  ctx: RequestContext,
  site: string,
  invitedRole: Role | null
): boolean =>
  matchesNamespace(ctx.principal.namespaces, site) ||
  (invitationEmail(ctx.principal) !== null && invitedRole === "editor");

/**
 * デプロイ・ロールバック・閲覧の対象サイトを、権限確認（名前空間または @invited の editor 招待）と
 * 同じクエリで原子的に読む。返した SiteRow.createdAt が認可時点のサイトの代になる。
 */
const loadAuthorizedSite = (ctx: RequestContext, name: string) =>
  Effect.gen(function* load() {
    yield* requireScope(ctx.principal, "deploy");

    const email = matchesNamespace(ctx.principal.namespaces, name)
      ? null
      : invitationEmail(ctx.principal);

    const row = yield* findSiteWithInvitationRole(ctx.env.DB, name, email);

    if (row === null) {
      yield* requireNamespace(ctx, name);

      return yield* new NotFound({ message: `site ${name} not found` });
    }

    if (!canDeployTo(ctx, name, row.invitedRole)) {
      return yield* outsideNamespace(name);
    }

    return row;
  });

/** 公開範囲・招待の変更権限: share スコープ ＋ 名前空間。editor 招待では変えられない。 */
const canShare = (ctx: RequestContext, site: string): boolean =>
  hasScope(ctx.principal, "share") &&
  matchesNamespace(ctx.principal.namespaces, site);

export const requireShare = (ctx: RequestContext, site: string) =>
  requireScope(ctx.principal, "share").pipe(
    Effect.andThen(requireNamespace(ctx, site))
  );

/** サイトを作る。既にあれば何もしない。作成と監査ログは同じ batch で原子的に書く。 */
const createSiteRecord = (
  ctx: RequestContext,
  name: string,
  visibility: Visibility
) =>
  batch(ctx.env.DB, "sites.create", [
    insertSiteStatement(
      ctx.env.DB,
      { name, ownerEmail: ctx.principal.ownerEmail, visibility },
      ctx.now
    ),
    auditStatement(
      ctx.env.DB,
      auditEntry(ctx, "site.create", name, { visibility }),
      { onlyIfChanged: true }
    ),
  ]).pipe(Effect.map(([insert]) => (insert?.meta.changes ?? 0) > 0));

const toSiteView = (env: Bindings, site: SiteRow) => ({
  createdAt: site.createdAt,
  currentRevision: site.currentRevision,
  deletingAt: site.deletingAt,
  name: site.name,
  ownerEmail: site.ownerEmail,
  publishFrom: site.publishFrom,
  publishUntil: site.publishUntil,
  updatedAt: site.updatedAt,
  url: siteUrl(env, site.name),
  visibility: site.visibility,
});

export const createSite = (
  ctx: RequestContext,
  input: { readonly name: string; readonly visibility?: Visibility }
) =>
  Effect.gen(function* create() {
    yield* requireScope(ctx.principal, "deploy");
    yield* requireNamespace(ctx, input.name);

    const created = yield* createSiteRecord(
      ctx,
      input.name,
      input.visibility ?? DEFAULT_VISIBILITY
    );

    if (!created) {
      return yield* new Conflict({
        message: `site ${input.name} already exists（削除中を含む）`,
      });
    }

    return toSiteView(ctx.env, yield* loadSite(ctx, input.name));
  });

/** トークンから見えるサイト（名前空間内＋ editor 招待）。 */
export const listVisibleSites = (ctx: RequestContext) =>
  Effect.gen(function* list() {
    yield* requireScope(ctx.principal, "deploy");

    const email = invitationEmail(ctx.principal);

    const editable = new Set(
      email === null ? [] : yield* listEditableSiteNames(ctx.env.DB, email)
    );

    const sites = yield* listSites(ctx.env.DB);

    return sites
      .filter(
        (site) =>
          editable.has(site.name) ||
          matchesNamespace(ctx.principal.namespaces, site.name)
      )
      .map((site) => toSiteView(ctx.env, site));
  });

export const getSiteDetail = (ctx: RequestContext, name: string) =>
  Effect.gen(function* detail() {
    const site = yield* loadAuthorizedSite(ctx, name);

    const [revisions, pathRules] = yield* Effect.all([
      listRevisions(ctx.env.DB, name),
      listPathRules(ctx.env.DB, name),
    ]);

    // 招待先のメールアドレスは、共有設定を変えられるトークンにだけ見せる。
    const invitations = canShare(ctx, name)
      ? yield* listInvitations(ctx.env.DB, name)
      : null;

    return { ...toSiteView(ctx.env, site), invitations, pathRules, revisions };
  });

/** 予約名（admin / api / www）なら 400。 */
const requireUnreserved = (name: string) =>
  isReservedSiteName(name)
    ? Effect.fail(new BadRequest({ message: reservedSiteNameMessage(name) }))
    : Effect.void;

/**
 * デプロイ先のサイトを用意し、認可時点のサイトの代（created_at）を返す。
 * 無ければ名前空間の範囲で自動作成する。予約名には作らず、予約名を足す前からあるサイトにも
 * デプロイしない（配信 Worker が返さないため）。
 */
const ensureDeployableSite = (ctx: RequestContext, name: string) =>
  Effect.gen(function* ensure() {
    yield* requireScope(ctx.principal, "deploy");
    yield* requireUnreserved(name);

    const email = matchesNamespace(ctx.principal.namespaces, name)
      ? null
      : invitationEmail(ctx.principal);

    const existing = yield* findSiteWithInvitationRole(ctx.env.DB, name, email);

    if (existing === null) {
      yield* requireNamespace(ctx, name);

      const created = yield* createSiteRecord(ctx, name, DEFAULT_VISIBILITY);

      return created ? ctx.now : (yield* loadActiveSite(ctx, name)).createdAt;
    }

    if (!canDeployTo(ctx, name, existing.invitedRole)) {
      return yield* outsideNamespace(name);
    }

    yield* requireActive(existing);

    return existing.createdAt;
  });

const uploadRevision = (
  ctx: RequestContext,
  site: string,
  incarnation: string,
  revision: number,
  files: readonly UploadFile[]
) =>
  writeSnapshot(ctx.env.SITES, site, incarnation, revision, files).pipe(
    Effect.onError(() => abandonRevision(ctx, site, incarnation, revision))
  );

/**
 * 仕上げられなかったリビジョンを failed にして書きかけの R2 オブジェクトをすべて消し、
 * R2 の削除まで完了したら（サイトが削除中でなければ）failed の行自体も削除する。
 * R2 の削除に失敗した場合は failed のまま残し、次のデプロイの片付けで再試行する。
 */
const abandonRevision = (
  ctx: RequestContext,
  site: string,
  incarnation: string,
  revision: number
) =>
  Effect.gen(function* abandon() {
    yield* batch(ctx.env.DB, "revisions.fail", [
      abandonRevisionStatement(ctx.env.DB, site, incarnation, revision),
    ]);
    yield* deleteSnapshot(ctx.env.SITES, site, incarnation, revision);
    yield* batch(ctx.env.DB, "revisions.dropFailed", [
      deleteRetiredRevisionStatement(ctx.env.DB, site, incarnation, revision),
    ]);
  }).pipe(Effect.ignore);

/** 仕上げの文が効かなかった（アップロードの間にサイトの削除や作り直しが起きた）なら、書いたものを捨てて 409。 */
const ensureFinished = (
  ctx: RequestContext,
  site: string,
  incarnation: string,
  revision: number,
  changes: number
) =>
  changes > 0
    ? Effect.void
    : abandonRevision(ctx, site, incarnation, revision).pipe(
        Effect.andThen(Effect.fail(siteBeingDeleted(site)))
      );

/** リビジョンの保持数の既定値（REVISION_RETENTION 未設定のとき）。 */
const DEFAULT_REVISION_RETENTION = 30;

/** リビジョンの保持数（REVISION_RETENTION）。未設定・空・不正なら既定の30件、0 なら null（無制限）。 */
const revisionRetention = (env: Bindings): number | null => {
  const raw = env.REVISION_RETENTION?.trim();

  if (raw === undefined || raw === "") {
    return DEFAULT_REVISION_RETENTION;
  }

  const parsed = Number(raw);

  if (!Number.isInteger(parsed) || parsed < 0) {
    return DEFAULT_REVISION_RETENTION;
  }

  return parsed === 0 ? null : parsed;
};

/**
 * 保持数を超えた古いリビジョンを片付ける（デプロイのあと）。先に failed にして配信・ロールバックの
 * 対象から外し、R2 のスナップショットを消してから行を消す。R2 で失敗したものは failed のまま残り、
 * 次のデプロイでやり直す。片付けに失敗してもデプロイは成功のまま（ログにだけ出す）。
 * 消したリビジョンの番号を返す。
 */
const pruneRevisions = (
  ctx: RequestContext,
  site: string,
  incarnation: string
) => {
  const keep = revisionRetention(ctx.env);

  return Effect.gen(function* prune() {
    const retired = yield* retireRevisions(ctx.env.DB, site, incarnation, keep);

    // 消す直前にも確かめる（片付けの間にサイトが消されて同じ名前で作り直されたら、そのサイトの
    // 同じ番号のスナップショットを消さない）。
    const cleared = yield* Effect.forEach(retired, (revision) =>
      isRetiredRevision(ctx.env.DB, site, incarnation, revision.number).pipe(
        Effect.flatMap((stillRetired) =>
          stillRetired
            ? deleteSnapshot(
                ctx.env.SITES,
                site,
                revision.incarnation,
                revision.number
              ).pipe(Effect.as([revision.number]))
            : Effect.succeed([])
        ),
        Effect.orElseSucceed((): number[] => [])
      )
    ).pipe(Effect.map((lists) => lists.flat()));

    if (cleared.length > 0) {
      yield* batch(ctx.env.DB, "revisions.prune", [
        ...cleared.map((revision) =>
          deleteRetiredRevisionStatement(
            ctx.env.DB,
            site,
            incarnation,
            revision
          )
        ),
        audit(ctx, "revision.prune", site, {
          keep,
          revisions: cleared.map(String),
        }),
      ]);
    }

    return cleared;
  }).pipe(
    Effect.tapError((failure) =>
      Effect.sync(() => {
        console.error("revision prune failed", failure);
      })
    ),
    Effect.orElseSucceed((): readonly number[] => [])
  );
};

/**
 * デプロイ: ファイル群を新しいリビジョンとして R2 に不変保存し、
 * activate なら現行ポインタを切り替える。保持数（REVISION_RETENTION）があれば古いものを片付ける。
 */
export const deploy = (
  ctx: RequestContext,
  site: string,
  files: readonly UploadFile[],
  options: { readonly activate: boolean }
) =>
  Effect.gen(function* run() {
    const incarnation = yield* ensureDeployableSite(ctx, site);

    yield* validateSnapshotKeys(site, incarnation, files);

    const revision = yield* allocateRevision(
      ctx.env.DB,
      site,
      incarnation,
      ctx.principal.tokenId,
      ctx.now
    ).pipe(
      Effect.filterOrFail(
        (allocated): allocated is number => allocated !== null,
        () => siteBeingDeleted(site)
      )
    );

    yield* uploadRevision(ctx, site, incarnation, revision, files);

    const fileCount = files.length;
    const totalBytes = files.reduce((sum, file) => sum + file.body.size, 0);

    const finish = finishRevisionStatement(
      ctx.env.DB,
      site,
      incarnation,
      revision,
      {
        fileCount,
        status: "ready",
        totalBytes,
      }
    );

    // 直前の文（仕上げか切り替え）が効いたときだけ記録する（削除中・別代なら どちらも効かない）。
    const record = auditStatement(
      ctx.env.DB,
      auditEntry(ctx, "revision.deploy", site, {
        activate: options.activate,
        fileCount,
        revision,
        totalBytes,
      }),
      { onlyIfChanged: true }
    );

    const statements = options.activate
      ? [
          finish,
          setCurrentRevisionStatement(
            ctx.env.DB,
            site,
            incarnation,
            revision,
            ctx.now
          ),
        ]
      : [finish];

    const [finished] = yield* batch(ctx.env.DB, "revisions.finish", [
      ...statements,
      record,
    ]);

    yield* ensureFinished(
      ctx,
      site,
      incarnation,
      revision,
      finished?.meta.changes ?? 0
    );

    if (options.activate) {
      yield* syncPointer(ctx, site, incarnation);
    }

    const pruned = yield* pruneRevisions(ctx, site, incarnation);

    return {
      active: options.activate,
      fileCount,
      previewUrl: `${siteUrl(ctx.env, site)}rev/${revision}/`,
      prunedRevisions: pruned,
      revision,
      site,
      totalBytes,
      url: siteUrl(ctx.env, site),
    };
  });

const resolveRollbackTarget = (
  ctx: RequestContext,
  site: SiteRow,
  requested: number | undefined
) =>
  Effect.gen(function* resolve() {
    if (requested !== undefined) {
      return yield* findRevision(
        ctx.env.DB,
        site.name,
        site.createdAt,
        requested
      );
    }

    if (site.currentRevision === null) {
      return null;
    }

    return yield* findPreviousReadyRevision(
      ctx.env.DB,
      site.name,
      site.createdAt,
      site.currentRevision
    );
  });

/**
 * ロールバック: 現行ポインタを既存の ready リビジョンへ戻す。
 * revision 省略時は現行の 1 つ前の ready リビジョン。
 */
export const rollback = (
  ctx: RequestContext,
  name: string,
  requested: number | undefined
) =>
  Effect.gen(function* run() {
    const site = yield* loadAuthorizedSite(ctx, name);

    yield* requireActive(site);

    const target = yield* resolveRollbackTarget(ctx, site, requested);

    if (target === null || target.status !== "ready") {
      return yield* new NotFound({
        message: "切り替え可能なリビジョンがありません",
      });
    }

    const [moved] = yield* batch(ctx.env.DB, "revisions.rollback", [
      setCurrentRevisionStatement(
        ctx.env.DB,
        name,
        site.createdAt,
        target.number,
        ctx.now
      ),
      auditStatement(
        ctx.env.DB,
        auditEntry(ctx, "revision.rollback", name, {
          from: site.currentRevision,
          to: target.number,
        }),
        { onlyIfChanged: true }
      ),
    ]);

    // 確かめたあとに保持数を超えて片付けられた・削除や作り直しが起きたなら、付け替えは効いていない。
    if ((moved?.meta.changes ?? 0) === 0) {
      return yield* new NotFound({
        message: "切り替え可能なリビジョンがありません",
      });
    }

    yield* syncPointer(ctx, name, site.createdAt);

    return {
      previous: site.currentRevision,
      revision: target.number,
      site: name,
      url: siteUrl(ctx.env, name),
    };
  });

interface SharingChange {
  readonly statements: readonly D1PreparedStatement[];
  readonly detail: AuditDetail;
  /** 最後の文が 1 行変えたときだけ監査ログを書く（変わらなければ記録しない）。 */
  readonly auditOnlyIfChanged?: boolean;
}

/**
 * 共有設定（公開範囲・パス規則・招待）の変更の共通部分:
 * share 権限を確認し、変更と監査ログを同じ batch で原子的に書く。
 */
const changeSharing = (
  ctx: RequestContext,
  name: string,
  action: string,
  build: (site: SiteRow) => Effect.Effect<SharingChange, AppError>
) =>
  Effect.gen(function* run() {
    yield* requireShare(ctx, name);

    const site = yield* loadActiveSite(ctx, name);
    const change = yield* build(site);

    const results = yield* batch(ctx.env.DB, action, [
      ...change.statements,
      auditStatement(ctx.env.DB, auditEntry(ctx, action, name, change.detail), {
        onlyIfChanged: change.auditOnlyIfChanged === true,
      }),
    ]);

    return results.at(-2)?.meta.changes ?? 0;
  });

export const setPublication = (
  ctx: RequestContext,
  name: string,
  {
    publishFrom,
    publishUntil,
  }: {
    readonly publishFrom: string | null;
    readonly publishUntil: string | null;
  }
) =>
  changeSharing(ctx, name, "site.publication", () => {
    if (
      publishFrom !== null &&
      publishUntil !== null &&
      publishFrom >= publishUntil
    ) {
      return Effect.fail(
        new BadRequest({ message: "終了日時は開始日時より後にしてください" })
      );
    }

    return Effect.succeed({
      detail: { publishFrom, publishUntil },
      statements: [
        setPublicationStatement(
          ctx.env.DB,
          name,
          publishFrom,
          publishUntil,
          ctx.now
        ),
      ],
    });
  }).pipe(Effect.as({ site: name, publishFrom, publishUntil }));

export const setVisibility = (
  ctx: RequestContext,
  name: string,
  visibility: Visibility
) =>
  changeSharing(ctx, name, "site.visibility", (site) =>
    Effect.succeed({
      detail: { from: site.visibility, to: visibility },
      statements: [
        setVisibilityStatement(ctx.env.DB, name, visibility, ctx.now),
      ],
    })
  ).pipe(Effect.as({ site: name, visibility }));

export const putPathRule = (
  ctx: RequestContext,
  name: string,
  rule: { readonly path: string; readonly visibility: Visibility }
) =>
  changeSharing(ctx, name, "site.pathRule.put", () =>
    Effect.succeed({
      detail: rule,
      statements: [
        upsertPathRuleStatement(
          ctx.env.DB,
          name,
          { pathPrefix: rule.path, visibility: rule.visibility },
          ctx.now
        ),
      ],
    })
  ).pipe(Effect.as({ ...rule, site: name }));

/** パス規則を外す。その規則に紐づくパス単位の招待も一緒に消す（招待リンクは対象の消失として扱う）。 */
export const deletePathRule = (
  ctx: RequestContext,
  name: string,
  path: string
) =>
  changeSharing(ctx, name, "site.pathRule.delete", () =>
    Effect.succeed({
      detail: { path },
      statements: [
        deletePathInvitationsOfRuleStatement(ctx.env.DB, name, path),
        deletePathRuleStatement(ctx.env.DB, name, path),
      ],
    })
  ).pipe(Effect.asVoid);

const missingPathRule = (site: string, path: string) =>
  new NotFound({
    message: `パス規則 ${path} がありません（先に PUT /v1/sites/${site}/path-rules で作る）`,
  });

/** パス単位の招待・招待リンクの対象になるパス規則（完全一致）。無ければ 404。 */
export const requirePathRule = (
  ctx: RequestContext,
  site: string,
  path: string
) =>
  findPathRule(ctx.env.DB, site, path).pipe(
    Effect.filterOrFail(
      (rule): rule is PathRuleRow => rule !== null,
      () => missingPathRule(site, path)
    )
  );

/**
 * 招待する（既にあればロールを変える）。path を付けると、そのパス規則の配下だけの招待になる。
 * パス規則が無ければ 404（確かめてから入れるまでの間に外された場合も 404）。
 */
export const putInvitation = (
  ctx: RequestContext,
  name: string,
  invitation: {
    readonly email: string;
    readonly role: Role;
    readonly path?: string;
  }
) =>
  Effect.gen(function* put() {
    const email = invitation.email.toLowerCase();
    const { role } = invitation;
    const path = invitation.path ?? null;

    const changed = yield* changeSharing(ctx, name, "site.invitation.put", () =>
      path === null
        ? Effect.succeed({
            detail: { email, path, role },
            statements: [
              upsertInvitationStatement(
                ctx.env.DB,
                name,
                { email, role },
                ctx.now
              ),
            ],
          })
        : requirePathRule(ctx, name, path).pipe(
            Effect.as({
              auditOnlyIfChanged: true,
              detail: { email, path, role },
              statements: [
                upsertPathInvitationStatement(
                  ctx.env.DB,
                  name,
                  { email, path, role },
                  ctx.now
                ),
              ],
            })
          )
    );

    if (path !== null && changed === 0) {
      return yield* missingPathRule(name, path);
    }

    return { email, path, role, site: name };
  });

/** 招待を外す。path を付けるとパス単位の招待を外す（無ければ何もしない）。 */
export const deleteInvitation = (
  ctx: RequestContext,
  name: string,
  rawEmail: string,
  path: string | null = null
) => {
  const email = rawEmail.toLowerCase();

  return changeSharing(ctx, name, "site.invitation.delete", () =>
    Effect.succeed({
      detail: { email, path },
      statements: [
        path === null
          ? deleteInvitationStatement(ctx.env.DB, name, email)
          : deletePathInvitationStatement(ctx.env.DB, name, path, email),
      ],
    })
  ).pipe(Effect.asVoid);
};

/** サイト単位とパス単位の招待の一覧（share 権限）。 */
export const listSiteInvitations = (ctx: RequestContext, name: string) =>
  Effect.gen(function* list() {
    yield* requireShare(ctx, name);
    yield* loadSite(ctx, name);

    return yield* listInvitations(ctx.env.DB, name);
  });
