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
 */
import { Effect, Schema } from "effect";

import { NotConfigured, StorageError } from "../errors";
import type { Room } from "../objects/room";
import { ATTACHMENT_HEADER } from "../objects/shared";
import type { Bindings } from "../sites";
import { findDisplayName } from "./identity";
import { randomId } from "./random";
import { viewerKey } from "./rate-limit";
import { CONNECTION_TTL_MS } from "./room-protocol";
import type { AttachmentValue, SubscriptionFilterValue } from "./room-protocol";
import type { PlatformContext, SiteAccess } from "./viewer";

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

/** 接続する閲覧者の情報（Durable Object が接続に付けて持つ）。 */
const attachmentFor = (
  ctx: PlatformContext,
  request: Request,
  kind: RoomKind,
  filter: SubscriptionFilterValue | undefined
) =>
  Effect.gen(function* attach() {
    const { email } = ctx.access;

    const displayName =
      email === null
        ? null
        : yield* findDisplayName(ctx.env.DB, ctx.access.site, email);

    // 匿名は接続元の IP で数える（Cloudflare が付ける。無い環境ではまとめて 1 人とみなす）。
    const viewer = viewerKey(email, request);

    const attachment: AttachmentValue = {
      canSend: kind === "room" && ctx.access.canWrite,
      expiresAt: Date.parse(ctx.now) + CONNECTION_TTL_MS,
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
    const attachment = yield* attachmentFor(ctx, request, kind, filter);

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
export type DbEvent =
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

/**
 * コレクションの購読者に変更を知らせる。書き込みはもう終わっているので、失敗しても
 * 書き込みの応答には影響させない（ログにだけ出す）。ROOMS が無ければ何もしない。
 */
export const publishDbEvent = (
  env: Bindings,
  access: Pick<SiteAccess, "incarnation" | "site">,
  collection: string,
  notice: DbNotice
) => {
  const namespace = env.ROOMS;

  return namespace === undefined
    ? Effect.void
    : Effect.tryPromise({
        catch: (cause) =>
          new StorageError({ cause, operation: "rooms.publish" }),
        try: async () =>
          await stubOf(namespace, "db", access.site, collection).publish(
            JSON.stringify({ collection, ...notice.event }),
            JSON.stringify(notice.data ?? null),
            access.incarnation
          ),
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
