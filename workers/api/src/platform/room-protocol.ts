/**
 * WebSocket のルームのやりとり（どのメッセージを誰に届けるか）。
 *
 * Durable Object（objects/room.ts）からは「受け取ったものを渡し、返ってきた配送先に送る」だけにして、
 * 判断はここの純粋な関数に寄せる（workerd を立てずに単体テストできるように）。
 *
 * ルームは 2 種類ある。
 * - room: サイトのページどうしが自由にメッセージを送り合う（カーソル共有・チャットなど）。
 *   参加と退出を全員に知らせる
 * - db: Database のコレクションの変更通知（create / update / delete）を受け取るだけ。
 *   クライアントからは送れない
 */
import { Option, Schema } from "effect";

import {
  Comparable,
  FieldPath,
  MAX_FILTERS,
  MAX_IN_VALUES,
  Scalar,
} from "./query.ts";

/** ルームに参加している 1 接続。id は接続ごとに振る推測できない値。 */
const Peer = Schema.Struct({
  displayName: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  id: Schema.String,
});

export type PeerValue = typeof Peer.Type;

type ScalarValue = typeof Scalar.Type;

/**
 * Database の購読の絞り込みの 1 条件。検索（query.ts）の eq / in と同じ意味:
 * 型も含めて等しい（"1" と 1 と true は別物）、null はフィールドが無い文書にも当たる。
 */
const SubscriptionCondition = Schema.Union([
  Schema.Struct({ field: FieldPath, op: Schema.Literal("eq"), value: Scalar }),
  Schema.Struct({
    field: FieldPath,
    op: Schema.Literal("in"),
    value: Schema.Array(Comparable).pipe(
      Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_IN_VALUES))
    ),
  }),
]);

/** 購読の絞り込み（条件はすべて AND）。 */
export const SubscriptionFilter = Schema.Array(SubscriptionCondition).pipe(
  Schema.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_FILTERS))
);

export type SubscriptionFilterValue = typeof SubscriptionFilter.Type;

/**
 * 接続に付けて保存する情報（Durable Object のハイバネーションをまたいで残る）。
 * API Worker が閲覧者を確かめてから作り、Durable Object はこれをそのまま信じる。
 */
export const Attachment = Schema.Struct({
  /** 送信できるか（ログインしている閲覧者だけ。public のサイトの匿名は受信だけ）。 */
  canSend: Schema.Boolean,
  /** この時刻（エポックミリ秒）を過ぎた接続は閉じる（再接続で閲覧者を確かめ直させる）。 */
  expiresAt: Schema.Finite,
  kind: Schema.Literals(["room", "db"]),
  peer: Peer,
  /**
   * 他の参加者にメールアドレスを見せるか。public のサイトでは匿名の参加者に
   * ログインした人のメールアドレスが漏れるので見せない（DB が書き手を返さないのと同じ）。
   */
  showEmails: Schema.Boolean,
  /**
   * サイトの代（sites.created_at）。サイトを消して同じ名前で作り直すと Durable Object は同じものに
   * 当たるので、前のサイトの接続を新しいサイトの接続と混ぜないために使う。
   * この仕組みより前に繋がった接続には無い。
   */
  incarnation: Schema.optionalKey(Schema.String),
  /** 接続先のサイト名（Room DO が切断・期限切れ時に Limiter のスロットを解放するために使う）。 */
  site: Schema.optionalKey(Schema.String),
  /** db の購読の絞り込み。あれば条件に合う文書の変更だけを届ける。 */
  filter: Schema.optionalKey(SubscriptionFilter),
  /**
   * 接続数を数える単位（メールアドレス、匿名なら接続元の IP）。他の参加者には見せない。
   * 1 人で接続を埋めてルームを使えなくさせないために使う。
   */
  viewer: Schema.String,
});

export type AttachmentValue = typeof Attachment.Type;

export const AttachmentJson = Schema.fromJsonString(Attachment);

/** 1 メッセージの上限（UTF-8 のバイト数）。 */
export const MAX_MESSAGE_BYTES = 64 * 1024;

/**
 * 1 ルームの同時接続数の上限。room は参加・退出を全員に配るので小さく、
 * db（変更通知を配るだけ）は大きくする。
 */
export const MAX_PEERS: Readonly<Record<AttachmentValue["kind"], number>> = {
  db: 1000,
  room: 100,
};

/** 1 人（匿名は 1 つの IP）が 1 ルームに張れる接続数の上限（タブを複数開く程度は許す）。 */
export const MAX_CONNECTIONS_PER_VIEWER = 10;

/** 接続の寿命。過ぎたら CLOSE_EXPIRED で閉じ、クライアントの再接続で閲覧者を確かめ直す。 */
export const CONNECTION_TTL_MS = 60 * 60 * 1000;

/** 寿命が来て閉じるときの close コード（再接続してよい）。 */
export const CLOSE_EXPIRED = 4001;

export const isExpired = (attachment: AttachmentValue, now: number): boolean =>
  attachment.expiresAt <= now;

/** 生きている接続の中で最も早い期限切れ時刻（接続が無ければ null）。alarm の予約に使う。 */
export const nextExpiration = (
  connections: readonly { readonly attachment: AttachmentValue }[]
): number | null =>
  connections.length === 0
    ? null
    : Math.min(
        ...connections.map((connection) => connection.attachment.expiresAt)
      );

/** 参加させてよいか。断るならその理由（error の種類）。 */
export const admit = (
  joining: AttachmentValue,
  peers: readonly AttachmentValue[]
): "RoomFull" | "TooManyConnections" | null => {
  if (peers.length >= MAX_PEERS[joining.kind]) {
    return "RoomFull";
  }

  const mine = peers.filter((peer) => peer.viewer === joining.viewer).length;

  return mine >= MAX_CONNECTIONS_PER_VIEWER ? "TooManyConnections" : null;
};

/** 接続ごとの送信の上限（トークンバケット）: 1 秒に RATE 通、瞬間的には BURST 通まで。 */
export const RATE_PER_SECOND = 25;
export const BURST = 50;

/** ハイバネーション中でも Durable Object を起こさずに返す ping / pong。 */
export const PING = '{"type":"ping"}';
export const PONG = '{"type":"pong"}';

const ClientMessage = Schema.Union([
  Schema.Struct({
    data: Schema.Json,
    /** 宛先の参加者の id。省略すると自分以外の全員。 */
    to: Schema.optionalKey(Schema.String),
    type: Schema.Literal("message"),
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
]);

const decodeClientMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(ClientMessage)
);

/** 送り先と送る本文（JSON 文字列）。 */
export interface Delivery {
  readonly to: string;
  readonly payload: string;
}

type ErrorCode =
  | "BadMessage"
  | "RateLimited"
  | "ReadOnly"
  | "RoomFull"
  | "TooLarge"
  | "TooManyConnections";

const errorPayload = (error: ErrorCode, message: string): string =>
  JSON.stringify({ error, message, type: "error" });

/** viewer に見せる形の参加者。自分自身か showEmails のときだけメールアドレスを出す。 */
export const peerFor = (
  viewer: AttachmentValue,
  subject: AttachmentValue
): PeerValue => ({
  displayName: subject.peer.displayName,
  email:
    viewer.showEmails || viewer.peer.id === subject.peer.id
      ? subject.peer.email
      : null,
  id: subject.peer.id,
});

const others = (
  self: AttachmentValue,
  peers: readonly AttachmentValue[]
): readonly AttachmentValue[] =>
  peers.filter((peer) => peer.peer.id !== self.peer.id);

/**
 * 参加したときの配送。本人には自分と他の参加者の一覧（welcome）、他の参加者には join。
 * db のルームは参加者を知らせず、本人に ready だけを返す。
 */
export const onJoin = (
  joined: AttachmentValue,
  peers: readonly AttachmentValue[]
): readonly Delivery[] => {
  if (joined.kind === "db") {
    return [{ payload: JSON.stringify({ type: "ready" }), to: joined.peer.id }];
  }

  const rest = others(joined, peers);

  return [
    {
      payload: JSON.stringify({
        canSend: joined.canSend,
        peers: rest.map((peer) => peerFor(joined, peer)),
        self: peerFor(joined, joined),
        type: "welcome",
      }),
      to: joined.peer.id,
    },
    ...rest.map((peer) => ({
      payload: JSON.stringify({ peer: peerFor(peer, joined), type: "join" }),
      to: peer.peer.id,
    })),
  ];
};

/** 抜けたときの配送（残っている参加者に leave）。 */
export const onLeave = (
  left: AttachmentValue,
  peers: readonly AttachmentValue[]
): readonly Delivery[] =>
  left.kind === "db"
    ? []
    : others(left, peers).map((peer) => ({
        payload: JSON.stringify({ peer: peerFor(peer, left), type: "leave" }),
        to: peer.peer.id,
      }));

const byteLength = (text: string): number =>
  new TextEncoder().encode(text).byteLength;

const replyError = (
  sender: AttachmentValue,
  error: ErrorCode,
  message: string
): readonly Delivery[] => [
  { payload: errorPayload(error, message), to: sender.peer.id },
];

/**
 * クライアントから届いたメッセージの配送。テキストの JSON だけを受け付け、
 * 送り主（from）はサーバーが付ける（なりすませない）。
 */
export const onMessage = (
  sender: AttachmentValue,
  raw: string | ArrayBuffer,
  peers: readonly AttachmentValue[]
): readonly Delivery[] => {
  if (raw instanceof ArrayBuffer) {
    return replyError(sender, "BadMessage", "JSON のテキストだけを送れます");
  }

  if (byteLength(raw) > MAX_MESSAGE_BYTES) {
    return replyError(
      sender,
      "TooLarge",
      `メッセージは ${MAX_MESSAGE_BYTES} バイトまで`
    );
  }

  const message = Option.getOrNull(decodeClientMessage(raw));

  if (message === null) {
    return replyError(
      sender,
      "BadMessage",
      '{ "type": "message", "data": ..., "to"?: "<peer id>" } の形で送ってください'
    );
  }

  if (message.type === "ping") {
    return [{ payload: PONG, to: sender.peer.id }];
  }

  if (sender.kind === "db" || !sender.canSend) {
    return replyError(
      sender,
      "ReadOnly",
      sender.kind === "db"
        ? "変更通知のルームには送れません"
        : "送信にはログインが必要です（/_yoyou/login）"
    );
  }

  const targets = others(sender, peers).filter(
    (peer) => message.to === undefined || peer.peer.id === message.to
  );

  return targets.map((peer) => ({
    payload: JSON.stringify({
      data: message.data,
      from: peerFor(peer, sender),
      type: "message",
    }),
    to: peer.peer.id,
  }));
};

/** 送信の残り回数。接続ごとにメモリに持つ（ハイバネーションで消えたら満タンからやり直す）。 */
export interface Bucket {
  readonly tokens: number;
  readonly updatedAt: number;
  /** 直近で上限を超えたことを本人に知らせ済みか（超えるたびにエラーを返して増幅しない）。 */
  readonly warned: boolean;
}

export const fullBucket = (now: number): Bucket => ({
  tokens: BURST,
  updatedAt: now,
  warned: false,
});

/** 1 通ぶん使う。足りなければ ok: false（notify は初めて超えたときだけ true）。 */
/** takeToken の結果。 */
export interface Taken {
  readonly bucket: Bucket;
  readonly ok: boolean;
  /** 上限を超えたことを本人に知らせるか（超えた最初の 1 回だけ）。 */
  readonly notify: boolean;
}

export const takeToken = (bucket: Bucket, now: number): Taken => {
  const refilled = Math.min(
    BURST,
    bucket.tokens + ((now - bucket.updatedAt) / 1000) * RATE_PER_SECOND
  );

  if (refilled >= 1) {
    return {
      bucket: { tokens: refilled - 1, updatedAt: now, warned: false },
      notify: false,
      ok: true,
    };
  }

  return {
    bucket: { tokens: refilled, updatedAt: now, warned: true },
    notify: !bucket.warned,
    ok: false,
  };
};

export const rateLimitedPayload = (): string =>
  errorPayload(
    "RateLimited",
    `送信は 1 秒に ${RATE_PER_SECOND} 通まで（超えた分は捨てました）`
  );

/** 参加を断るときに送る本文。 */
export const rejectPayload = (
  reason: "RoomFull" | "TooManyConnections"
): string =>
  reason === "RoomFull"
    ? errorPayload("RoomFull", "ルームの参加者が上限に達しています")
    : errorPayload(
        "TooManyConnections",
        `1 人が 1 ルームに張れる接続は ${MAX_CONNECTIONS_PER_VIEWER} 本まで`
      );

// --- サイトの代 ------------------------------------------------------------------

/** 接続（と、これから参加・配信する側の代）の中でいちばん新しいサイトの代。無ければ null。 */
export const newestIncarnation = (
  attachments: readonly AttachmentValue[],
  extra?: string
): string | null => {
  const candidates = [
    ...attachments.map((attachment) => attachment.incarnation),
    extra,
  ];

  let newest: string | null = null;

  for (const incarnation of candidates) {
    if (
      incarnation !== undefined &&
      (newest === null || incarnation > newest)
    ) {
      newest = incarnation;
    }
  }

  return newest;
};

/**
 * 削除済みのサイト（古い代）の接続か。閉じて再接続させる（再接続では閲覧者を確かめ直すので、
 * 消したサイトの閲覧者が作り直したサイトのやりとりを受け取り続けない）。
 * 現在の代（newest）が判明しているときは、代を持たない移行前の接続も stale として閉じる。
 */
export const isStaleConnection = (
  attachment: AttachmentValue,
  newest: string | null
): boolean =>
  newest !== null &&
  (attachment.incarnation === undefined ||
    isStaleIncarnation(attachment.incarnation, newest));

/** incarnation が newest より古い代か。 */
export const isStaleIncarnation = (
  incarnation: string,
  newest: string | null
): boolean => newest !== null && incarnation < newest;

/** 配信する変更通知が、現在の接続の代より古い（または代が判明しているのに代が無い）か。 */
export const isStaleNotice = (
  incarnation: string | undefined,
  newest: string | null
): boolean =>
  newest !== null &&
  (incarnation === undefined || isStaleIncarnation(incarnation, newest));

interface SocketRecord<W> {
  readonly ws: W;
  readonly attachment: AttachmentValue | null;
}

export interface LiveConnection<W> {
  readonly ws: W;
  readonly attachment: AttachmentValue;
}

interface ClosedSocket<W> {
  readonly ws: W;
  readonly code: number;
  readonly reason: string;
}

interface PruneResult<W> {
  readonly live: readonly LiveConnection<W>[];
  readonly closed: readonly ClosedSocket<W>[];
}

const decodeValidSockets = <W>(
  sockets: readonly SocketRecord<W>[],
  now: number
): PruneResult<W> => {
  const live: LiveConnection<W>[] = [];
  const closed: ClosedSocket<W>[] = [];

  for (const { attachment, ws } of sockets) {
    if (attachment === null) {
      closed.push({
        code: CLOSE_EXPIRED,
        reason: "invalid attachment: reconnect",
        ws,
      });
    } else if (isExpired(attachment, now)) {
      closed.push({ code: CLOSE_EXPIRED, reason: "expired: reconnect", ws });
    } else {
      live.push({ attachment, ws });
    }
  }

  return { closed, live };
};

/**
 * 既存の接続から、復号できない接続・寿命切れの接続・古い代（および現在の代が判明しているときの
 * 代を持たないレガシー接続）を閉じる対象として分離し、残った接続だけを返す。
 * peer リスト構築前およびハイバネーション復帰後の各経路で共通して使う。
 */
export const pruneConnections = <W>(
  sockets: readonly SocketRecord<W>[],
  now: number,
  incarnation?: string
): PruneResult<W> => {
  const decoded = decodeValidSockets(sockets, now);

  const newest = newestIncarnation(
    decoded.live.map((connection) => connection.attachment),
    incarnation
  );

  const live: LiveConnection<W>[] = [];
  const closed: ClosedSocket<W>[] = [...decoded.closed];

  for (const connection of decoded.live) {
    if (isStaleConnection(connection.attachment, newest)) {
      closed.push({
        code: CLOSE_EXPIRED,
        reason: "site changed: reconnect",
        ws: connection.ws,
      });
    } else {
      live.push(connection);
    }
  }

  return { closed, live };
};

// --- 購読の絞り込み ----------------------------------------------------------------

/** JSON の値（文書の本体とそのフィールド）。 */
type JsonValue = typeof Schema.Json.Type;

type JsonObject = Readonly<Record<string, JsonValue>>;

const isJsonObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** "a.b.c" のフィールドの値。途中がオブジェクトでなければ undefined（無い）。 */
const fieldValue = (data: JsonValue, path: string): JsonValue | undefined => {
  let value: JsonValue | undefined = data;

  for (const segment of path.split(".")) {
    value =
      isJsonObject(value) && Object.hasOwn(value, segment)
        ? value[segment]
        : undefined;
  }

  return value;
};

const scalarEquals = (
  actual: JsonValue | undefined,
  expected: ScalarValue
): boolean =>
  expected === null
    ? actual === undefined || actual === null
    : actual === expected;

/** 文書の本体（data）が絞り込みの条件にすべて当たるか。 */
export const matchesFilter = (
  filter: SubscriptionFilterValue,
  data: JsonValue
): boolean =>
  filter.every((condition) => {
    const actual = fieldValue(data, condition.field);

    return condition.op === "eq"
      ? scalarEquals(actual, condition.value)
      : condition.value.some((expected) => scalarEquals(actual, expected));
  });

/**
 * 変更通知を届けるか。絞り込みの無い購読には常に届ける。絞り込みのある購読には、
 * 変更後の文書（削除なら消える前の文書）が条件に当たるときだけ届ける。
 */
export const wantsNotice = (
  attachment: AttachmentValue,
  data: JsonValue | undefined
): boolean =>
  attachment.filter === undefined ||
  (data !== undefined && matchesFilter(attachment.filter, data));
