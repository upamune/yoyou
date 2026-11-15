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
  isStaleIncarnation,
  newestIncarnation,
  onJoin,
  onLeave,
  onMessage,
  PING,
  PONG,
  rateLimitedPayload,
  rejectPayload,
  takeToken,
  wantsNotice,
} from "../platform/room-protocol.ts";
import type {
  AttachmentValue,
  Bucket,
  Delivery,
} from "../platform/room-protocol.ts";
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

interface Connection {
  readonly ws: WebSocket;
  readonly attachment: AttachmentValue;
}

/**
 * 消して同じ名前で作り直したサイトの、前のサイトの接続を閉じて外す（再接続で閲覧者を確かめ直させる）。
 * incarnation は、これから参加・配信する側のサイトの代。
 */
const dropStale = (
  connections: readonly Connection[],
  incarnation?: string
): readonly Connection[] => {
  const newest = newestIncarnation(
    connections.map((connection) => connection.attachment),
    incarnation
  );

  return connections.filter((connection) => {
    if (!isStaleConnection(connection.attachment, newest)) {
      return true;
    }

    closeQuietly(connection.ws, CLOSE_EXPIRED, "site changed: reconnect");

    return false;
  });
};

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

export class Room extends DurableObject {
  /** 接続ごとの送信の残り回数（ハイバネーションで消えたら満タンからやり直す）。 */
  private readonly buckets = new WeakMap<WebSocket, Bucket>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  /**
   * 生きている接続と、その参加者の情報。寿命の過ぎた接続と、前のサイト（古い代）の接続は
   * ここで閉じて外す（閉じると webSocketClose で他の参加者に leave が届く）。
   */
  private connections(
    exclude?: WebSocket,
    incarnation?: string
  ): readonly Connection[] {
    return dropStale(this.live(exclude), incarnation);
  }

  private live(exclude?: WebSocket): readonly Connection[] {
    const now = Date.now();

    return this.ctx.getWebSockets().flatMap((ws) => {
      const attachment = ws === exclude ? null : attachmentOf(ws);

      if (attachment === null) {
        return [];
      }

      if (isExpired(attachment, now)) {
        closeQuietly(ws, CLOSE_EXPIRED, "expired: reconnect");

        return [];
      }

      return [{ attachment, ws }];
    });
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

    const peers = existing.map((connection) => connection.attachment);

    // 削除済みのサイトからの遅れた接続（新しいサイトの接続がすでにある）は入れない。
    if (isStaleConnection(attachment, newestIncarnation(peers))) {
      return refuse(client, server, CLOSE_EXPIRED, "site changed: reconnect");
    }

    const rejected = admit(attachment, peers);

    if (rejected !== null) {
      return refuse(
        client,
        server,
        CLOSE_ROOM_FULL,
        rejected,
        rejectPayload(rejected)
      );
    }

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    const connections = [...existing, { attachment, ws: server }];

    deliver(
      onJoin(
        attachment,
        connections.map((connection) => connection.attachment)
      ),
      connections
    );

    return new Response(null, { status: 101, webSocket: client });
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

  override webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer
  ): void {
    const sender = attachmentOf(ws);

    if (sender === null) {
      return;
    }

    if (isExpired(sender, Date.now())) {
      closeQuietly(ws, CLOSE_EXPIRED, "expired: reconnect");

      return;
    }

    if (!this.allow(ws)) {
      return;
    }

    const connections = this.connections();

    // 送り主が前のサイト（古い代）の接続なら、connections() が閉じている。
    if (!connections.some((connection) => connection.ws === ws)) {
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
      return;
    }

    const rest = this.connections(ws);

    deliver(
      onLeave(
        left,
        rest.map((connection) => connection.attachment)
      ),
      rest
    );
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
    // 削除済みのサイト（古い代）からの遅れた通知は、作り直したサイトの購読者に届けない。
    if (
      incarnation !== undefined &&
      isStaleIncarnation(
        incarnation,
        newestIncarnation(
          this.live().map((connection) => connection.attachment)
        )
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
