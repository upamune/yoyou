/**
 * WebSocket: ルーム単位のリアルタイム通信と、Database の変更通知（Durable Objects）。
 *
 * - ルーム: GET /_yoyou/api/rooms/:room を WebSocket にアップグレードする。
 *   1 ルーム = 1 Durable Object（名前は room:<site>:<room>）。サイトが違えば同じ名前でも別のルーム
 * - 変更通知: GET /_yoyou/api/db/:collection を WebSocket にアップグレードすると、
 *   そのコレクションの create / update / delete が届く（db:<site>:<collection>）
 *
 * 参加できるのはサイトを読める人（公開範囲と招待で決まる。viewer.ts）。送信できるのは
 * そのうちログインしている人だけ（Database の読み書きと同じ線引き）。閲覧者の確認は
 * 接続のときに 1 回だけ行う（接続中に招待を外しても、その接続は再接続まで残る）。
 *
 * 変更通知は、購読の登録表（D1 の db_subscriptions。migrations/0004）に行があるコレクションにだけ送る
 * （購読者のいないコレクションへの書き込みで Durable Object を呼ばない。docs/COST.md）。
 * 登録表の期限は、そのコレクションのどの購読の接続の寿命よりも SUBSCRIPTION_MARGIN_MS 以上あとにする。
 */
import { Effect, Schema } from "effect";

import {
  NotConfigured,
  NotFound,
  StorageError,
  TooManyRequests,
} from "../errors.ts";
import type { Room } from "../objects/room.ts";
import { ATTACHMENT_HEADER } from "../objects/shared.ts";
import { batch, d1 } from "../repo.ts";
import type { Bindings } from "../sites.ts";
import { findDisplayName } from "./identity.ts";
import { randomId } from "./random.ts";
import { viewerKey } from "./rate-limit.ts";
import { CONNECTION_TTL_MS } from "./room-protocol.ts";
import type {
  AttachmentValue,
  SubscriptionFilterValue,
} from "./room-protocol.ts";
import type { RoomSlotReason } from "./room-registry.ts";
import { liveSiteSql, siteIsLive } from "./viewer.ts";
import type { PlatformContext, SiteAccess } from "./viewer.ts";

const ROOM_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

export const RoomName = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(ROOM_PATTERN, {
      message: "ルーム名は英数字・_・- で 64 文字まで",
    })
  )
);

export type RoomKind = AttachmentValue["kind"];

/** Durable Object の名前。サイト名には : が入らないので、別サイト・別の種類とは混ざらない。 */
const objectName = (kind: RoomKind, site: string, name: string): string =>
  `${kind}:${site}:${name}`;

export const isWebSocketUpgrade = (request: Request): boolean =>
  request.headers.get("Upgrade")?.toLowerCase() === "websocket";

const roomsOf = (env: Bindings) =>
  env.ROOMS === undefined
    ? Effect.fail(
        new NotConfigured({ message: "WebSocket は設定されていません" })
      )
    : Effect.succeed(env.ROOMS);

const stubOf = (
  namespace: DurableObjectNamespace<Room>,
  kind: RoomKind,
  site: string,
  name: string
) => namespace.get(namespace.idFromName(objectName(kind, site, name)));

/**
 * 購読の登録表の期限と、接続の寿命の差。Worker と Durable Object の時計がずれても、
 * 登録表が先に切れて通知を取りこぼさないように空ける。
 */
const SUBSCRIPTION_MARGIN_MS = 60 * 1000;

/** 登録表の期限の残りがこれより短くなったら延ばす（延ばす書き込みを接続のたびにしない）。 */
const SUBSCRIPTION_REFRESH_MS = CONNECTION_TTL_MS / 2;

/** 1 サイトで同時に有効な db 購読コレクション数の上限。 */
export const MAX_SUBSCRIPTIONS_PER_SITE = 100;

/** 1 閲覧者（匿名は IP 単位）が 1 サイトで同時に新規登録できる db 購読コレクション数の上限。 */
export const MAX_SUBSCRIPTIONS_PER_VIEWER = 20;

/** 1 回の登録処理で掃除する期限切れ行の上限（サイト単位・全体単位それぞれ）。 */
const SUBSCRIPTION_SWEEP_BATCH = 100;

/** 購読コレクション数の上限を超えたときの Retry-After（秒）。 */
const SUBSCRIPTION_LIMIT_RETRY_SECONDS = 60;

const iso = (ms: number): string => new Date(ms).toISOString();

/** 登録の batch で読む行（D1 の行も形を確かめてから使う）。 */
const decodeRegistration = Schema.decodeUnknownEffect(
  Schema.Struct({
    profiles: Schema.Array(Schema.Struct({ displayName: Schema.String })),
    subscriptions: Schema.Array(Schema.Struct({ expiresAt: Schema.String })),
  })
);

const SUBSCRIPTION_EXPIRY_SQL = `SELECT expires_at AS expiresAt
   FROM db_subscriptions
  WHERE site = ?1 AND collection = ?2
    AND ${liveSiteSql("?1", "?3")}`;

const ACTIVE_SUBSCRIPTION_EXPIRY_SQL = `SELECT expires_at AS expiresAt
   FROM db_subscriptions
  WHERE site = ?1 AND collection = ?2
    AND expires_at > ?4
    AND ${liveSiteSql("?1", "?3")}`;

const PROFILE_SQL = `SELECT display_name AS displayName
   FROM profiles
  WHERE site = ?1 AND email = ?2
    AND ${liveSiteSql("?1", "?3")}`;

/**
 * 期限切れの購読登録を書き込みの有無によらず掃除する文（サイト内＋全体、件数上限付き）。
 * 呼び出し元のサイトと代（incarnation）が生きているときだけ実行し、旧 incarnation からの
 * 呼び出しが作り直されたサイトの行に触れないようにする。
 */
const sweepExpiredStatements = (
  db: D1Database,
  site: string,
  incarnation: string,
  nowIso: string
): readonly D1PreparedStatement[] => [
  db
    .prepare(
      `DELETE FROM db_subscriptions
        WHERE rowid IN (
          SELECT rowid FROM db_subscriptions
           WHERE site = ?1 AND expires_at <= ?2
             AND ${liveSiteSql("?1", "?3")}
           LIMIT ?4
        )`
    )
    .bind(site, nowIso, incarnation, SUBSCRIPTION_SWEEP_BATCH),
  db
    .prepare(
      `DELETE FROM db_subscriptions
        WHERE rowid IN (
          SELECT rowid FROM db_subscriptions
           WHERE expires_at <= ?1
             AND ${liveSiteSql("?2", "?3")}
           LIMIT ?4
        )`
    )
    .bind(nowIso, site, incarnation, SUBSCRIPTION_SWEEP_BATCH),
];

const upsertSubscriptionStatement = (
  db: D1Database,
  params: {
    readonly site: string;
    readonly collection: string;
    readonly incarnation: string;
    readonly viewer: string;
    readonly nowIso: string;
    readonly nextExpiry: string;
    readonly refreshBefore: string;
  }
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO db_subscriptions (site, collection, expires_at, viewer)
       SELECT ?1, ?2, ?3, ?7
        WHERE ${liveSiteSql("?1", "?5")}
          AND (
            EXISTS (
              SELECT 1 FROM db_subscriptions
               WHERE site = ?1 AND collection = ?2 AND expires_at > ?6
            )
            OR (
              (SELECT COUNT(*) FROM db_subscriptions
                WHERE site = ?1 AND expires_at > ?6) < ?8
              AND (SELECT COUNT(*) FROM db_subscriptions
                    WHERE site = ?1 AND viewer = ?7 AND expires_at > ?6) < ?9
            )
          )
       ON CONFLICT (site, collection) DO UPDATE
          SET expires_at = excluded.expires_at,
              viewer = CASE
                WHEN db_subscriptions.expires_at <= ?6 THEN excluded.viewer
                ELSE db_subscriptions.viewer
              END
        WHERE db_subscriptions.expires_at < ?4`
    )
    .bind(
      params.site,
      params.collection,
      params.nextExpiry,
      params.refreshBefore,
      params.incarnation,
      params.nowIso,
      params.viewer,
      MAX_SUBSCRIPTIONS_PER_SITE,
      MAX_SUBSCRIPTIONS_PER_VIEWER
    );

/** 登録できなかった理由（サイトの消失・作り直しは 404、上限超過は 429）を返す。 */
const missingSubscriptionError = (
  db: D1Database,
  access: Pick<SiteAccess, "incarnation" | "site">
) =>
  siteIsLive(db, access).pipe(
    Effect.flatMap((live) =>
      Effect.fail(
        live
          ? new TooManyRequests({
              message: "購読できるコレクション数の上限に達しました",
              retryAfter: SUBSCRIPTION_LIMIT_RETRY_SECONDS,
            })
          : new NotFound({ message: "not found" })
      )
    )
  );

/**
 * db の購読: 期限切れ行を掃除しつつ登録表の期限を（残りが短ければ）延ばし、表示名と期限を返す。1 往復。
 * 削除中・作り直し済みのサイトには登録せず（404）、サイト・閲覧者の上限を超えたら 429。
 */
const registerSubscription = (
  ctx: PlatformContext,
  collection: string,
  email: string | null,
  viewer: string
) => {
  const { DB: db } = ctx.env;
  const { incarnation, site } = ctx.access;
  const now = Date.parse(ctx.now);
  const nowIso = iso(now);

  return batch(db, "subscriptions.register", [
    ...sweepExpiredStatements(db, site, incarnation, nowIso),
    upsertSubscriptionStatement(db, {
      collection,
      incarnation,
      nextExpiry: iso(now + CONNECTION_TTL_MS + SUBSCRIPTION_MARGIN_MS),
      nowIso,
      refreshBefore: iso(
        now + SUBSCRIPTION_REFRESH_MS + SUBSCRIPTION_MARGIN_MS
      ),
      site,
      viewer,
    }),
    db
      .prepare(ACTIVE_SUBSCRIPTION_EXPIRY_SQL)
      .bind(site, collection, incarnation, nowIso),
    ...(email === null
      ? []
      : [db.prepare(PROFILE_SQL).bind(site, email, incarnation)]),
  ]).pipe(
    Effect.flatMap((results) =>
      decodeRegistration({
        profiles: results[4]?.results ?? [],
        subscriptions: results[3]?.results ?? [],
      }).pipe(
        Effect.mapError(
          (cause) =>
            new StorageError({ cause, operation: "subscriptions.register" })
        )
      )
    ),
    Effect.flatMap(({ profiles, subscriptions }) => {
      const [row] = subscriptions;

      return row === undefined
        ? missingSubscriptionError(db, ctx.access)
        : Effect.succeed({
            displayName: profiles[0]?.displayName ?? null,
            subscribedUntil: Date.parse(row.expiresAt) - SUBSCRIPTION_MARGIN_MS,
          });
    })
  );
};

/** 表示名と、接続の寿命の上限（db の購読なら登録表の期限まで）。 */
const peerInfo = (
  ctx: PlatformContext,
  kind: RoomKind,
  name: string,
  email: string | null,
  viewer: string
) => {
  if (kind === "db") {
    return registerSubscription(ctx, name, email, viewer);
  }

  return (
    email === null
      ? Effect.succeed(null)
      : findDisplayName(ctx.env.DB, ctx.access, email)
  ).pipe(
    Effect.map((displayName) => ({
      displayName,
      subscribedUntil: Number.POSITIVE_INFINITY,
    }))
  );
};

/** 接続する閲覧者の情報（Durable Object が接続に付けて持つ）。 */
const attachmentFor = (
  ctx: PlatformContext,
  request: Request,
  kind: RoomKind,
  name: string,
  filter: SubscriptionFilterValue | undefined
) =>
  Effect.gen(function* attach() {
    const { email } = ctx.access;
    // 匿名は接続元の IP で数える（Cloudflare が付ける。無い環境ではまとめて 1 人とみなす）。
    const viewer = viewerKey(email, request);

    const { displayName, subscribedUntil } = yield* peerInfo(
      ctx,
      kind,
      name,
      email,
      viewer
    );

    const attachment: AttachmentValue = {
      canSend: kind === "room" && ctx.access.canWrite,
      expiresAt: Math.min(
        Date.parse(ctx.now) + CONNECTION_TTL_MS,
        subscribedUntil,
        ctx.access.publishUntil !== null &&
          ctx.access.publishUntil !== undefined
          ? Date.parse(ctx.access.publishUntil)
          : Number.POSITIVE_INFINITY
      ),
      incarnation: ctx.access.incarnation,
      kind,
      peer: { displayName, email, id: randomId() },
      showEmails: ctx.access.visibility !== "public",
      site: ctx.access.site,
      viewer,
    };

    return filter === undefined ? attachment : { ...attachment, filter };
  });

const ROOM_LIMIT_MESSAGES: Readonly<Record<RoomSlotReason, string>> = {
  SiteConnectionLimit: "このサイトのルーム同時接続数の上限に達しました",
  SiteRoomLimit: "このサイトで同時に開けるルーム数の上限に達しました",
  ViewerConnectionLimit: "1 人が同時に張れるルーム接続数の上限に達しました",
  ViewerRoomLimit: "1 人が同時に開けるルーム数の上限に達しました",
};

/**
 * Room Durable Object を起動する前に、サイト単位の Limiter でアクティブなルーム数・接続数の
 * スロットを確保する（任意のルーム名で無制限に Durable Object を作らせない）。
 */
const acquireRoomSlotIfNeeded = (
  ctx: PlatformContext,
  kind: RoomKind,
  name: string,
  attachment: AttachmentValue
) => {
  const limiter = ctx.env.RATE_LIMITER;

  if (kind !== "room" || limiter === undefined) {
    return Effect.succeed(false);
  }

  return Effect.tryPromise({
    catch: (cause) => new StorageError({ cause, operation: "rooms.acquire" }),
    try: async () =>
      await limiter
        .get(limiter.idFromName(`limit:${ctx.access.site}`))
        .acquireRoom(
          {
            expiresAt: attachment.expiresAt,
            incarnation: ctx.access.incarnation,
            peerId: attachment.peer.id,
            room: name,
            viewer: attachment.viewer,
          },
          Date.parse(ctx.now)
        ),
  }).pipe(
    Effect.flatMap((decision) =>
      decision.ok
        ? Effect.succeed(true)
        : Effect.fail(
            new TooManyRequests({
              message: ROOM_LIMIT_MESSAGES[decision.reason],
              retryAfter: decision.retryAfter,
            })
          )
    )
  );
};

const releaseRoomSlotQuietly = (
  ctx: PlatformContext,
  peerId: string
): Effect.Effect<void> => {
  const limiter = ctx.env.RATE_LIMITER;

  if (limiter === undefined) {
    return Effect.void;
  }

  return Effect.tryPromise(
    async () =>
      await limiter
        .get(limiter.idFromName(`limit:${ctx.access.site}`))
        .releaseRooms([peerId])
  ).pipe(Effect.ignore);
};

/**
 * WebSocket の接続を Durable Object に渡し、その 101 応答を返す。
 * 応答は作り直す（Durable Object から返った応答のヘッダは変更できず、共通ヘッダを付けられないため）。
 * filter は db の購読の絞り込み（条件に合う文書の変更だけを届ける）。
 */
export const connectRoom = (
  ctx: PlatformContext,
  request: Request,
  kind: RoomKind,
  name: string,
  filter?: SubscriptionFilterValue
) =>
  Effect.gen(function* connect() {
    const namespace = yield* roomsOf(ctx.env);
    const attachment = yield* attachmentFor(ctx, request, kind, name, filter);

    const acquired = yield* acquireRoomSlotIfNeeded(
      ctx,
      kind,
      name,
      attachment
    );

    const headers = new Headers({
      [ATTACHMENT_HEADER]: JSON.stringify(attachment),
      Upgrade: "websocket",
    });

    const response = yield* Effect.tryPromise({
      catch: (cause) => new StorageError({ cause, operation: "rooms.connect" }),
      try: async () =>
        await stubOf(namespace, kind, ctx.access.site, name).fetch(
          request.url,
          { headers }
        ),
    }).pipe(
      Effect.onError(() =>
        acquired ? releaseRoomSlotQuietly(ctx, attachment.peer.id) : Effect.void
      )
    );

    if (acquired && response.status !== 101) {
      yield* releaseRoomSlotQuietly(ctx, attachment.peer.id);
    }

    return new Response(response.body, {
      headers: new Headers(response.headers),
      status: response.status,
      webSocket: response.webSocket,
    });
  });

/** Database の変更通知の本文。 */
type DbEvent =
  | { readonly type: "create" | "update"; readonly document: unknown }
  | {
      readonly type: "delete";
      readonly id: string;
      /** 消した時刻（update の updatedAt と比べて順を決められるように）。 */
      readonly deletedAt: string;
    };

/** 変更通知と、購読の絞り込みの判定に使う文書の本体（削除なら消える前のもの）。 */
export interface DbNotice {
  readonly event: DbEvent;
  readonly data: unknown;
}

/** 登録表の期限（無ければ null。サイトの代が一致しない場合も null）。 */
const subscriptionExpiry = (
  env: Bindings,
  access: Pick<SiteAccess, "incarnation" | "site">,
  collection: string
) =>
  d1(
    "subscriptions.find",
    async () =>
      await env.DB.prepare(SUBSCRIPTION_EXPIRY_SQL)
        .bind(access.site, collection, access.incarnation)
        .first<{ expiresAt: string }>()
  ).pipe(Effect.map((row) => row?.expiresAt ?? null));

/** 期限の過ぎた登録を消す（その間に新しい購読が期限を延ばしたりサイトを作り直していたら消さない）。 */
const dropExpiredSubscription = (
  env: Bindings,
  access: Pick<SiteAccess, "incarnation" | "site">,
  collection: string,
  seen: string
) =>
  d1(
    "subscriptions.drop",
    async () =>
      await env.DB.prepare(
        `DELETE FROM db_subscriptions
          WHERE site = ?1 AND collection = ?2 AND expires_at = ?3
            AND ${liveSiteSql("?1", "?4")}`
      )
        .bind(access.site, collection, seen, access.incarnation)
        .run()
  );

/**
 * コレクションの購読者に変更を知らせる。書き込みはもう終わっているので、失敗しても
 * 書き込みの応答には影響させない（ログにだけ出す）。ROOMS が無ければ何もしない。
 *
 * 登録表に行が無ければ Durable Object を呼ばない（購読者がいない）。期限の過ぎた行は、
 * 一度だけ通知して期限の過ぎた接続を閉じさせ（閉じれば購読者は繋ぎ直して登録し直す）、それから消す。
 */
export const publishDbEvent = (
  env: Bindings,
  access: Pick<SiteAccess, "incarnation" | "site">,
  collection: string,
  notice: DbNotice,
  now: string
) => {
  const namespace = env.ROOMS;

  if (namespace === undefined) {
    return Effect.void;
  }

  return Effect.gen(function* publish() {
    const expiresAt = yield* subscriptionExpiry(env, access, collection);

    if (expiresAt === null) {
      return;
    }

    yield* Effect.tryPromise({
      catch: (cause) => new StorageError({ cause, operation: "rooms.publish" }),
      try: async () =>
        await stubOf(namespace, "db", access.site, collection).publish(
          JSON.stringify({ collection, ...notice.event }),
          JSON.stringify(notice.data ?? null),
          access.incarnation
        ),
    });

    if (Date.parse(expiresAt) <= Date.parse(now)) {
      yield* dropExpiredSubscription(env, access, collection, expiresAt);
    }
  }).pipe(
    Effect.tapError((failure) =>
      Effect.sync(() => {
        console.error(
          "db event publish failed",
          failure.operation,
          failure.cause
        );
      })
    ),
    Effect.ignore
  );
};
