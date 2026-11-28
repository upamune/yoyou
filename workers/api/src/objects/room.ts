/**
 * WebSocket のルーム（Durable Object。1 ルーム = 1 インスタンス）。
 *
 * API Worker が閲覧者を確かめ、参加者の情報（Attachment）をヘッダに載せて渡してくる。
 * ここはその接続を受け入れて、room-protocol.ts が決めた配送先にメッセージを送るだけ。
 * Durable Object へは API Worker のバインディングからしか届かないので、ヘッダは信じてよい。
 *
 * ハイバネーション API（acceptWebSocket）を使い、誰も送っていない間はメモリから降りる。
 * ping は setWebSocketAutoResponse で起こさずに返す。
 */
import { DurableObject } from "cloudflare:workers";
import { Option, Schema } from "effect";

import {
  admit,
  Attachment,
  AttachmentJson,
  CLOSE_EXPIRED,
  fullBucket,
  isExpired,
  isStaleConnection,
  isStaleNotice,
  newestIncarnation,
  nextExpiration,
  onJoin,
  onLeave,
  onMessage,
  PING,
  PONG,
  pruneConnections,
  rateLimitedPayload,
  rejectPayload,
  takeToken,
  wantsNotice,
} from "../platform/room-protocol.ts";
import type {
  AttachmentValue,
  Bucket,
  Delivery,
  LiveConnection,
} from "../platform/room-protocol.ts";
import type { Limiter } from "./limiter.ts";
import { ATTACHMENT_HEADER } from "./shared.ts";

/** 閉じる。すでに閉じていれば何もしない。 */
const closeQuietly = (ws: WebSocket, code: number, reason: string): void => {
  try {
    ws.close(code, reason);
  } catch {
    // すでに閉じている。
  }
};

/** 満員のときの close コード（Try Again Later）。 */
const CLOSE_ROOM_FULL = 1013;

const decodeAttachmentHeader = Schema.decodeUnknownOption(AttachmentJson);
const decodeAttachment = Schema.decodeUnknownOption(Attachment);

const attachmentOf = (ws: WebSocket): AttachmentValue | null =>
  Option.getOrNull(decodeAttachment(ws.deserializeAttachment()));

/** close の理由は 123 バイトまで。 */
const CLOSE_REASON_MAX = 123;

/** 受け取った close コードを送り返せる形にする（1005 / 1006 などは送れない）。 */
const replyCloseCode = (code: number): number =>
  code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;

type Connection = LiveConnection<WebSocket>;

/**
 * 参加を断る。接続してから（理由があれば送って）閉じる（ブラウザは 101 以外の応答の中身を読めない）。
 */
const refuse = (
  client: WebSocket,
  server: WebSocket,
  code: number,
  reason: string,
  payload?: string
): Response => {
  server.accept();

  if (payload !== undefined) {
    server.send(payload);
  }

  server.close(code, reason);

  return new Response(null, { status: 101, webSocket: client });
};

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json)
);

/** 配送先（参加者の id）に送る。閉じかけの接続への送信は捨てる（webSocketClose で片付く）。 */
const deliver = (
  deliveries: readonly Delivery[],
  connections: readonly Connection[]
): void => {
  const byId = new Map(
    connections.map((connection) => [
      connection.attachment.peer.id,
      connection.ws,
    ])
  );

  for (const delivery of deliveries) {
    try {
      byId.get(delivery.to)?.send(delivery.payload);
    } catch {
      // 送れなかった分は捨てる。
    }
  }
};

interface RoomEnv extends Cloudflare.Env {
  readonly RATE_LIMITER?: DurableObjectNamespace<Limiter>;
}

const roomSlotEntry = (
  attachment: AttachmentValue
): readonly [string, string] | null =>
  attachment.kind === "room" && attachment.site !== undefined
    ? [attachment.site, attachment.peer.id]
    : null;

const appendSlotId = (
  bySite: Map<string, string[]>,
  site: string,
  peerId: string
): void => {
  const ids = bySite.get(site);

  if (ids === undefined) {
    bySite.set(site, [peerId]);

    return;
  }

  ids.push(peerId);
};

/** ルーム接続（kind = "room"）の peerId をサイト名ごとにまとめる。 */
const groupSlotsBySite = (
  attachments: readonly AttachmentValue[]
): ReadonlyMap<string, readonly string[]> => {
  const bySite = new Map<string, string[]>();

  for (const attachment of attachments) {
    const entry = roomSlotEntry(attachment);

    if (entry !== null) {
      appendSlotId(bySite, entry[0], entry[1]);
    }
  }

  return bySite;
};

interface ConnectionDenial {
  readonly code: number;
  readonly payload?: string;
  readonly reason: string;
}

const admitConnection = (
  attachment: AttachmentValue,
  existing: readonly Connection[],
  now: number
): ConnectionDenial | null => {
  if (isExpired(attachment, now)) {
    return { code: CLOSE_EXPIRED, reason: "expired: reconnect" };
  }

  const peers = existing.map((connection) => connection.attachment);

  // 削除済みのサイトからの遅れた接続（新しいサイトの接続がすでにある）は入れない。
  if (isStaleConnection(attachment, newestIncarnation(peers))) {
    return { code: CLOSE_EXPIRED, reason: "site changed: reconnect" };
  }

  const rejected = admit(attachment, peers);

  return rejected === null
    ? null
    : {
        code: CLOSE_ROOM_FULL,
        payload: rejectPayload(rejected),
        reason: rejected,
      };
};

export class Room extends DurableObject<RoomEnv> {
  /** 接続ごとの送信の残り回数（ハイバネーションで消えたら満タンからやり直す）。 */
  private readonly buckets = new WeakMap<WebSocket, Bucket>();

  constructor(ctx: DurableObjectState, env: RoomEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  /** サイト単位の Limiter から閉じた・断ったルーム接続のスロットを解放する。 */
  private releaseSlots(attachments: readonly AttachmentValue[]): void {
    const limiter = this.env.RATE_LIMITER;

    if (limiter === undefined || attachments.length === 0) {
      return;
    }

    for (const [site, peerIds] of groupSlotsBySite(attachments)) {
      this.ctx.waitUntil(
        limiter
          .get(limiter.idFromName(`limit:${site}`))
          .releaseRooms(peerIds)
          .catch(() => {
            // スロットは expiresAt でも自然失効するため、解放失敗は握りつぶす。
          })
      );
    }
  }

  /** 最も早い期限切れ時刻に合わせて alarm を予約する（接続が無ければ解除する）。 */
  private syncAlarm(connections: readonly Connection[]): void {
    const nextAt = nextExpiration(connections);

    this.ctx.waitUntil(
      (nextAt === null
        ? this.ctx.storage.deleteAlarm()
        : this.ctx.storage.setAlarm(nextAt)
      ).catch(() => {
        // 接続のメッセージ・再接続時にも期限切れは検査する。
      })
    );
  }

  /**
   * 生きている接続と、その参加者の情報。復号できない接続・寿命の過ぎた接続・
   * 前のサイト（古い代、および現在の代が判明しているときの代無しレガシー接続）は
   * peer リスト構築前に閉じて外す。
   */
  private connections(
    exclude?: WebSocket,
    incarnation?: string
  ): readonly Connection[] {
    const sockets = this.ctx
      .getWebSockets()
      .filter((ws) => ws !== exclude)
      .map((ws) => ({ attachment: attachmentOf(ws), ws }));

    const attachments = new Map(
      sockets.flatMap(({ attachment, ws }) =>
        attachment === null ? [] : [[ws, attachment] as const]
      )
    );

    const { closed, live } = pruneConnections(sockets, Date.now(), incarnation);
    const released: AttachmentValue[] = [];

    for (const item of closed) {
      closeQuietly(item.ws, item.code, item.reason);

      const attachment = attachments.get(item.ws);

      if (attachment !== undefined) {
        released.push(attachment);
      }
    }

    this.releaseSlots(released);

    return live;
  }

  override fetch(request: Request): Response {
    const attachment = Option.getOrNull(
      decodeAttachmentHeader(request.headers.get(ATTACHMENT_HEADER))
    );

    if (attachment === null) {
      return new Response("bad attachment", { status: 400 });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    const existing = this.connections(undefined, attachment.incarnation);
    const denial = admitConnection(attachment, existing, Date.now());

    if (denial !== null) {
      this.releaseSlots([attachment]);
      this.syncAlarm(existing);

      return refuse(client, server, denial.code, denial.reason, denial.payload);
    }

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    const connections = [...existing, { attachment, ws: server }];

    this.syncAlarm(connections);

    deliver(
      onJoin(
        attachment,
        connections.map((connection) => connection.attachment)
      ),
      connections
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  /** アイドル状態の接続も期限（expiresAt）が来たら能動的に閉じてスロットを解放する。 */
  override async alarm(): Promise<void> {
    const live = this.connections();
    const nextAt = nextExpiration(live);

    if (nextAt === null) {
      await this.ctx.storage.deleteAlarm();

      return;
    }

    await this.ctx.storage.setAlarm(nextAt);
  }

  /** 送信の上限の内か。超えたら捨て、超えた最初の 1 回だけ本人に知らせる。 */
  private allow(ws: WebSocket): boolean {
    const now = Date.now();
    const taken = takeToken(this.buckets.get(ws) ?? fullBucket(now), now);

    this.buckets.set(ws, taken.bucket);

    if (taken.notify) {
      ws.send(rateLimitedPayload());
    }

    return taken.ok;
  }

  /** メッセージの送り主を確かめる（復号不能・期限切れなら閉じて null）。 */
  private activeSender(ws: WebSocket): AttachmentValue | null {
    const sender = attachmentOf(ws);

    if (sender === null) {
      closeQuietly(ws, CLOSE_EXPIRED, "invalid attachment: reconnect");

      return null;
    }

    if (isExpired(sender, Date.now())) {
      this.releaseSlots([sender]);
      closeQuietly(ws, CLOSE_EXPIRED, "expired: reconnect");

      return null;
    }

    return sender;
  }

  override webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer
  ): void {
    const sender = this.activeSender(ws);

    if (sender === null) {
      return;
    }

    const connections = this.connections();

    // 送り主が前のサイト（古い代・代無しレガシー接続）なら、connections() が閉じている。
    if (!connections.some((connection) => connection.ws === ws)) {
      return;
    }

    if (!this.allow(ws)) {
      return;
    }

    deliver(
      onMessage(
        sender,
        message,
        connections.map((connection) => connection.attachment)
      ),
      connections
    );
  }

  private leave(ws: WebSocket): void {
    const left = attachmentOf(ws);

    if (left === null) {
      closeQuietly(ws, CLOSE_EXPIRED, "invalid attachment: reconnect");

      return;
    }

    this.releaseSlots([left]);

    const rest = this.connections(ws, left.incarnation);

    this.syncAlarm(rest);

    const restPeers = rest.map((connection) => connection.attachment);

    // 前のサイト（古い代・代無しレガシー接続）が閉じても、新しいサイトの参加者には leave を送らない。
    if (isStaleConnection(left, newestIncarnation(restPeers))) {
      return;
    }

    deliver(onLeave(left, restPeers), rest);
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.leave(ws);

    closeQuietly(ws, replyCloseCode(code), reason.slice(0, CLOSE_REASON_MAX));
  }

  override webSocketError(ws: WebSocket): void {
    this.leave(ws);
  }

  /**
   * db のルームの購読者に変更通知を送る（RPC。API Worker が DB に書いたあとに呼ぶ）。
   * document は絞り込みの判定に使う文書の本体の JSON（削除なら消える前のもの）。
   * incarnation は書き込んだサイトの代。送った接続の数を返す。
   */
  publish(payload: string, document: string, incarnation?: string): number {
    const active = this.connections();

    // 削除済みのサイト（古い代・代が判明しているときの代無し）からの遅れた通知は届けない。
    if (
      isStaleNotice(
        incarnation,
        newestIncarnation(active.map((connection) => connection.attachment))
      )
    ) {
      return 0;
    }

    const data = Option.getOrUndefined(decodeJson(document));

    const targets = this.connections(undefined, incarnation).filter(
      (connection) =>
        connection.attachment.kind === "db" &&
        wantsNotice(connection.attachment, data)
    );

    deliver(
      targets.map((connection) => ({
        payload,
        to: connection.attachment.peer.id,
      })),
      targets
    );

    return targets.length;
  }
}
