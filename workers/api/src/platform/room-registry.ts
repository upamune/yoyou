/**
 * サイト全体での WebSocket ルーム（kind = "room"）のアクティブなルーム数・接続数の管理。
 *
 * Room Durable Object はルーム名ごとに別インスタンスになるため、1 ルーム内の制限（MAX_PEERS /
 * MAX_CONNECTIONS_PER_VIEWER）だけでは任意のルーム名を次々に作って無制限に Durable Object を
 * 起動できてしまう。そこでサイト単位の Limiter Durable Object（objects/limiter.ts）に
 * このレジストリを置き、Room の stub を取得する前にサイト全体・閲覧者単位の上限を強制する。
 */

/** 1 サイトで同時に開ける異なるルーム数の上限。 */
export const MAX_ROOMS_PER_SITE = 50;

/** 1 閲覧者（匿名は接続元 IP 単位）が 1 サイトで同時に開ける異なるルーム数の上限。 */
export const MAX_ROOMS_PER_VIEWER = 5;

/** 1 閲覧者が 1 サイトの全ルーム合計で同時に張れる接続数の上限。 */
export const MAX_ROOM_CONNECTIONS_PER_VIEWER = 20;

/** 1 サイトの全ルーム合計で同時に張れる接続数の上限。 */
export const MAX_ROOM_CONNECTIONS_PER_SITE = 500;

/** 上限超過時に返す Retry-After の最大値（秒）。 */
const MAX_RETRY_AFTER_SECONDS = 60;

export interface RoomSlot {
  readonly peerId: string;
  readonly room: string;
  readonly viewer: string;
  readonly incarnation: string;
  readonly expiresAt: number;
}

export type RoomSlotReason =
  | "SiteConnectionLimit"
  | "SiteRoomLimit"
  | "ViewerConnectionLimit"
  | "ViewerRoomLimit";

export type RoomSlotDecision =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: RoomSlotReason;
      readonly retryAfter: number;
    };

interface SlotSummary {
  readonly siteConnections: number;
  readonly siteRooms: ReadonlySet<string>;
  readonly viewerConnections: number;
  readonly viewerRooms: ReadonlySet<string>;
  readonly earliestSiteExpiry: number;
  readonly earliestViewerExpiry: number;
}

/** 期限切れ・古い代（incarnation）のスロットを取り除く。 */
export const pruneRoomSlots = (
  slots: Map<string, RoomSlot>,
  now: number,
  incarnation?: string
): void => {
  for (const [peerId, slot] of slots) {
    if (
      slot.expiresAt <= now ||
      (incarnation !== undefined && slot.incarnation < incarnation)
    ) {
      slots.delete(peerId);
    }
  }
};

const summarizeSlots = (
  slots: ReadonlyMap<string, RoomSlot>,
  viewer: string
): SlotSummary => {
  const siteRooms = new Set<string>();
  const viewerRooms = new Set<string>();
  let viewerConnections = 0;
  let earliestSiteExpiry = Number.POSITIVE_INFINITY;
  let earliestViewerExpiry = Number.POSITIVE_INFINITY;

  for (const slot of slots.values()) {
    siteRooms.add(slot.room);
    earliestSiteExpiry = Math.min(earliestSiteExpiry, slot.expiresAt);

    if (slot.viewer === viewer) {
      viewerConnections += 1;
      viewerRooms.add(slot.room);
      earliestViewerExpiry = Math.min(earliestViewerExpiry, slot.expiresAt);
    }
  }

  return {
    earliestSiteExpiry,
    earliestViewerExpiry,
    siteConnections: slots.size,
    siteRooms,
    viewerConnections,
    viewerRooms,
  };
};

const retryAfterFor = (earliestExpiry: number, now: number): number => {
  if (!Number.isFinite(earliestExpiry)) {
    return MAX_RETRY_AFTER_SECONDS;
  }

  return Math.max(
    1,
    Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil((earliestExpiry - now) / 1000))
  );
};

const rejectReason = (
  summary: SlotSummary,
  room: string
): RoomSlotReason | null => {
  if (summary.siteConnections >= MAX_ROOM_CONNECTIONS_PER_SITE) {
    return "SiteConnectionLimit";
  }

  if (summary.viewerConnections >= MAX_ROOM_CONNECTIONS_PER_VIEWER) {
    return "ViewerConnectionLimit";
  }

  if (
    !summary.siteRooms.has(room) &&
    summary.siteRooms.size >= MAX_ROOMS_PER_SITE
  ) {
    return "SiteRoomLimit";
  }

  if (
    !summary.viewerRooms.has(room) &&
    summary.viewerRooms.size >= MAX_ROOMS_PER_VIEWER
  ) {
    return "ViewerRoomLimit";
  }

  return null;
};

/**
 * ルーム接続スロットを 1 つ確保する。上限内なら slots へ登録して ok: true を返し、
 * 上限を超えていれば登録せずに理由と Retry-After を返す。
 */
export const acquireRoomSlot = (
  slots: Map<string, RoomSlot>,
  request: RoomSlot,
  now: number
): RoomSlotDecision => {
  pruneRoomSlots(slots, now, request.incarnation);

  const summary = summarizeSlots(slots, request.viewer);
  const reason = rejectReason(summary, request.room);

  if (reason !== null) {
    const earliest =
      reason === "ViewerConnectionLimit" || reason === "ViewerRoomLimit"
        ? summary.earliestViewerExpiry
        : summary.earliestSiteExpiry;

    return { ok: false, reason, retryAfter: retryAfterFor(earliest, now) };
  }

  slots.set(request.peerId, request);

  return { ok: true };
};

/** 指定した peerId 群のスロットを解放し、解放できた件数を返す。 */
export const releaseRoomSlots = (
  slots: Map<string, RoomSlot>,
  peerIds: readonly string[]
): number => {
  let released = 0;

  for (const peerId of peerIds) {
    if (slots.delete(peerId)) {
      released += 1;
    }
  }

  return released;
};

/** 指定した代以前のスロットをすべて消す（サイト削除・再作成時の掃除）。 */
export const clearRoomSlots = (
  slots: Map<string, RoomSlot>,
  incarnation: string
): void => {
  for (const [peerId, slot] of slots) {
    if (slot.incarnation <= incarnation) {
      slots.delete(peerId);
    }
  }
};
