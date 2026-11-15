/**
 * サイトの削除（DELETE /v1/sites/:site。admin のみ）。
 *
 * 1 サイトのデータは D1（サイト・リビジョン・パス規則・招待・文書・ファイルのメタデータ・表示名）、
 * R2（sites/<site>/ のリビジョンと現行ポインタ、uploads/<site>/ のアップロード）、
 * Data warehouse の Durable Object に分かれていて、1 つのトランザクションでは消せない。そこで次の順に進める。
 *
 * 1. D1 の sites.deleting_at を立てる（監査ログ site.delete.start と同じ batch）。以後このサイトは
 *    配信・プラットフォーム API からは無いものとして扱い、デプロイ・共有設定の変更・同名での作成を断る
 * 2. 進行中のデプロイ（最近確保された uploading のリビジョン）があれば 409 で止める
 *    （書きかけのリビジョンを R2 に取り残さないため。新しいリビジョンは 1 のあと確保できない）
 * 3. Warehouse の Durable Object の中身を消す
 * 4. R2 の sites/<site>/ と uploads/<site>/ を消す。1 回で消す量には上限があり、残れば 202 を返す
 * 5. D1 の行をすべて消す（監査ログ site.delete と同じ batch）。ここで初めて名前が空く
 *
 * 2〜5 で失敗したら、行は削除中のまま残り（名前は塞がったまま）、監査ログに site.delete.failed と
 * 失敗した段階（step）を記録して、そのエラー（2 は 409、ほかは 500）を返す。どの段階も何度やっても
 * 同じ結果になるので、同じ DELETE をやり直せば続きから進む。名前が空くのは 5 のあとだけで、1 のあとは
 * 新しいリビジョンを確保できず、確保済みのデプロイも仕上げで削除中に気づいて書いたものを捨てる
 * （sites.ts の deploy）ので、同名で作り直したサイトに前のリビジョンのファイルや Warehouse の中身は残らない
 * （残りうるのは、どこからも参照されないアップロードの本体だけ。docs/PLATFORM.md の「まだ無いもの」）。
 */
import { Effect } from "effect";

import { requireScope } from "./auth.ts";
import { Conflict, NotFound } from "./errors.ts";
import type { AppError, StorageError } from "./errors.ts";
import {
  auditStatement,
  batch,
  countLiveUploads,
  d1 as storage,
  findSite,
  markDeletingStatement,
  purgeSiteStatements,
} from "./repo.ts";
import type { AuditDetail, SiteRow } from "./repo.ts";
import type { RequestContext } from "./sites.ts";

/** 1 回の呼び出しで R2 から消す一覧のページ数の上限（接頭辞ごと。1 ページ 1,000 件）。 */
const MAX_PURGE_PAGES = 20;

/**
 * この時間より前に確保されたまま uploading のリビジョンは、デプロイが途中で落ちたものとみなす
 * （進行中として削除を止め続けない）。
 */
const STALE_UPLOAD_MS = 15 * 60 * 1000;

interface SiteDeletion {
  readonly site: string;
  /** すべて消し終えたか。false なら R2 に残りがあり、もう一度呼ぶと続きを消す。 */
  readonly deleted: boolean;
  /** この呼び出しで R2 から消したオブジェクトの数。 */
  readonly removedObjects: number;
  /** Warehouse の Durable Object を消したか（バインディングが無ければ false）。 */
  readonly warehouseCleared: boolean;
}

const auditOf = (
  ctx: RequestContext,
  action: string,
  site: string,
  detail: AuditDetail,
  options: { readonly onlyIfChanged?: boolean } = {}
) =>
  auditStatement(
    ctx.env.DB,
    {
      action,
      actorEmail: ctx.principal.ownerEmail,
      at: ctx.now,
      detail,
      site,
      tokenId: ctx.principal.tokenId,
    },
    options
  );

/**
 * 失敗した段階を監査ログに残してから、そのまま失敗させる。記録自体の失敗は無視する
 * （元のエラーを返すほうが大事）。
 */
const step =
  (ctx: RequestContext, site: string, name: string) =>
  <A, E extends AppError>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.tapError((failure) =>
        batch(ctx.env.DB, "audit.siteDeleteFailed", [
          auditOf(ctx, "site.delete.failed", site, {
            error: failure._tag,
            step: name,
          }),
        ]).pipe(Effect.ignore)
      )
    );

/** 削除中の印を立てる（すでに立っていれば何もしない）。 */
const begin = (ctx: RequestContext, site: SiteRow) =>
  site.deletingAt === null
    ? batch(ctx.env.DB, "sites.markDeleting", [
        markDeletingStatement(ctx.env.DB, site.name, ctx.now),
        auditOf(
          ctx,
          "site.delete.start",
          site.name,
          {},
          { onlyIfChanged: true }
        ),
      ]).pipe(Effect.asVoid)
    : Effect.void;

const ensureNoLiveDeploy = (ctx: RequestContext, site: string) => {
  const since = new Date(Date.parse(ctx.now) - STALE_UPLOAD_MS).toISOString();

  return countLiveUploads(ctx.env.DB, site, since).pipe(
    Effect.filterOrFail(
      (count) => count === 0,
      () =>
        new Conflict({
          message: `site ${site} にはデプロイが進行中です。終わってから DELETE をやり直してください`,
        })
    ),
    Effect.asVoid
  );
};

const clearWarehouse = (ctx: RequestContext, site: SiteRow) => {
  const namespace = ctx.env.WAREHOUSE;

  if (namespace === undefined) {
    return Effect.succeed(false);
  }

  return storage("site.delete.warehouse", async () => {
    await namespace.get(namespace.idFromName(site.name)).clear(site.createdAt);

    return true;
  });
};

interface Purged {
  readonly removed: number;
  readonly done: boolean;
}

/**
 * prefix の下を最大 pages ページ消す。消したぶん一覧の先頭が進むので、毎回先頭から取り直す
 * （cursor を持ち越さないので、途中で失敗してもやり直せば続きから消える）。
 */
const purgePrefix = (
  bucket: R2Bucket,
  prefix: string,
  pages: number
): Effect.Effect<Purged, StorageError> =>
  Effect.gen(function* purge() {
    const listed = yield* storage(
      "site.delete.list",
      async () => await bucket.list({ prefix })
    );

    const keys = listed.objects.map((object) => object.key);

    if (keys.length > 0) {
      yield* storage("site.delete.objects", async () => {
        await bucket.delete(keys);
      });
    }

    if (!listed.truncated || keys.length === 0 || pages <= 1) {
      return { done: !listed.truncated, removed: keys.length };
    }

    const rest = yield* purgePrefix(bucket, prefix, pages - 1);

    return { done: rest.done, removed: keys.length + rest.removed };
  });

/** サイトの R2 のオブジェクト（デプロイしたリビジョンと現行ポインタ、アップロード）を消す。 */
const purgeObjects = (bucket: R2Bucket, site: string) =>
  Effect.gen(function* purge() {
    const revisions = yield* purgePrefix(
      bucket,
      `sites/${site}/`,
      MAX_PURGE_PAGES
    );

    if (!revisions.done) {
      return revisions;
    }

    const uploads = yield* purgePrefix(
      bucket,
      `uploads/${site}/`,
      MAX_PURGE_PAGES
    );

    return {
      done: uploads.done,
      removed: revisions.removed + uploads.removed,
    };
  });

/** D1 の行を消して名前を空ける（監査ログ site.delete と同じ batch）。 */
const finish = (ctx: RequestContext, result: SiteDeletion) =>
  batch(ctx.env.DB, "sites.purge", [
    ...purgeSiteStatements(ctx.env.DB, result.site),
    auditOf(
      ctx,
      "site.delete",
      result.site,
      {
        removedObjects: result.removedObjects,
        warehouseCleared: result.warehouseCleared,
      },
      { onlyIfChanged: true }
    ),
  ]);

export const deleteSite = (ctx: RequestContext, name: string) =>
  Effect.gen(function* remove() {
    yield* requireScope(ctx.principal, "admin");

    const site = yield* findSite(ctx.env.DB, name);

    if (site === null) {
      return yield* new NotFound({ message: `site ${name} not found` });
    }

    yield* step(ctx, name, "begin")(begin(ctx, site));
    yield* step(ctx, name, "deploys")(ensureNoLiveDeploy(ctx, name));

    const warehouseCleared = yield* step(
      ctx,
      name,
      "warehouse"
    )(clearWarehouse(ctx, site));

    const objects = yield* step(
      ctx,
      name,
      "objects"
    )(purgeObjects(ctx.env.SITES, name));

    const result: SiteDeletion = {
      deleted: objects.done,
      removedObjects: objects.removed,
      site: name,
      warehouseCleared,
    };

    if (objects.done) {
      yield* step(ctx, name, "records")(finish(ctx, result));
    }

    return result;
  });
