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

import { NotConfigured, NotFound, StorageError } from "../errors.ts";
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
import { liveSiteSql } from "./viewer.ts";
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

const PROFILE_SQL = `SELECT display_name AS displayName
   FROM profiles
  WHERE site = ?1 AND email = ?2
    AND ${liveSiteSql("?1", "?3")}`;

/**
 * db の購読: 表示名を読み、登録表の期限を（残りが短ければ）延ばして、その期限を返す。1 往復。
 * 削除中・作り直し済みのサイトには登録しない（期限が読めなければ 404）。
 */
const registerSubscription = (
  ctx: PlatformContext,
  collection: string,
  email: string | null
) => {
  const { DB: db } = ctx.env;
  const { incarnation, site } = ctx.access;
  const now = Date.parse(ctx.now);

  return batch(db, "subscriptions.register", [
    db
      .prepare(
        `INSERT INTO db_subscriptions (site, collection, expires_at)
         SELECT ?1, ?2, ?3
          WHERE ${liveSiteSql("?1", "?5")}
         ON CONFLICT (site, collection) DO UPDATE SET expires_at = excluded.expires_at
          WHERE db_subscriptions.expires_at < ?4`
      )
      .bind(
        site,
        collection,
        iso(now + CONNECTION_TTL_MS + SUBSCRIPTION_MARGIN_MS),
        iso(now + SUBSCRIPTION_REFRESH_MS + SUBSCRIPTION_MARGIN_MS),
        incarnation
      ),
    db.prepare(SUBSCRIPTION_EXPIRY_SQL).bind(site, collection, incarnation),
    ...(email === null
      ? []
      : [db.prepare(PROFILE_SQL).bind(site, email, incarnation)]),
  ]).pipe(
    Effect.flatMap(([, registered, profile]) =>
      decodeRegistration({
        profiles: profile?.results ?? [],
        subscriptions: registered?.results ?? [],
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
        ? Effect.fail(new NotFound({ message: "not found" }))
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
  email: string | null
) => {
  if (kind === "db") {
    return registerSubscription(ctx, name, email);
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

    const { displayName, subscribedUntil } = yield* peerInfo(
      ctx,
      kind,
      name,
      email
    );

    // 匿名は接続元の IP で数える（Cloudflare が付ける。無い環境ではまとめて 1 人とみなす）。
    const viewer = viewerKey(email, request);

    const attachment: AttachmentValue = {
      canSend: kind === "room" && ctx.access.canWrite,
      expiresAt: Math.min(
        Date.parse(ctx.now) + CONNECTION_TTL_MS,
        subscribedUntil
      ),
      incarnation: ctx.access.incarnation,
      kind,
      peer: { displayName, email, id: randomId() },
      showEmails: ctx.access.visibility !== "public",
      viewer,
    };

    return filter === undefined ? attachment : { ...attachment, filter };
  });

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
    });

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
