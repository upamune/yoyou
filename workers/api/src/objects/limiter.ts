/**
 * Database / File uploads / WebSocket Rooms / Data warehouse のリクエスト回数と
 * アクティブなルーム接続スロットを管理する（Durable Object。1 サイト = 1 インスタンス）。
 *
 * カウンタとアクティブスロットはメモリにだけ持つ（ストレージは使わない）。Durable Object がメモリから
 * 降りると数え直しになるが、降りるのは呼び出しが途絶えたときだけなので、回数の上限・同時接続上限としては困らない。
 * 1 インスタンスの中では処理が直列になるので、同時のリクエストでも数え漏らさない。
 * 判断は platform/rate-limit.ts と platform/room-registry.ts の純粋な関数に寄せる。
 * ここに届くのは API Worker / Room Durable Object のバインディングからだけ。
 */
import { DurableObject } from "cloudflare:workers";

import { consume, prune } from "../platform/rate-limit.ts";
import type {
  RateCounter,
  RateDecision,
  RateRule,
} from "../platform/rate-limit.ts";
import {
  acquireRoomSlot,
  clearRoomSlots,
  releaseRoomSlots,
} from "../platform/room-registry.ts";
import type { RoomSlot, RoomSlotDecision } from "../platform/room-registry.ts";

/** カウンタがこの数を超えたら、窓の過ぎたものを捨てる。 */
const PRUNE_THRESHOLD = 10_000;

export class Limiter extends DurableObject {
  private readonly counters = new Map<string, RateCounter>();
  private readonly rooms = new Map<string, RoomSlot>();

  /**
   * rules をすべて want 回（残りの範囲で、少なくとも 1 回）ずつ数える（RPC）。
   * 上限に達していれば数えずに断る。want は API Worker の前借り（platform/rate-limit.ts）。
   */
  hit(rules: readonly RateRule[], now: number, want = 1): RateDecision {
    if (this.counters.size > PRUNE_THRESHOLD) {
      prune(this.counters, now);
    }

    return consume(this.counters, rules, now, Math.max(1, Math.floor(want)));
  }

  /** ルーム接続スロットを 1 つ確保する（Room DO を起動する前に呼ぶ）。 */
  acquireRoom(slot: RoomSlot, now: number): RoomSlotDecision {
    return acquireRoomSlot(this.rooms, slot, now);
  }

  /** 閉じた・拒否されたルーム接続のスロットを解放する。 */
  releaseRooms(peerIds: readonly string[]): number {
    return releaseRoomSlots(this.rooms, peerIds);
  }

  /** 指定した代以前のルーム接続スロットをすべて消す。 */
  clearRooms(incarnation: string): void {
    clearRoomSlots(this.rooms, incarnation);
  }
}
