/**
 * Database / File uploads / Data warehouse のリクエストの回数を数える（Durable Object。1 サイト = 1 インスタンス）。
 *
 * カウンタはメモリにだけ持つ（ストレージは使わない）。Durable Object がメモリから降りると
 * 数え直しになるが、降りるのは呼び出しが途絶えたときだけなので、回数の上限としては困らない。
 * 1 インスタンスの中では処理が直列になるので、同時のリクエストでも数え漏らさない。
 * 判断は platform/rate-limit.ts の純粋な関数に寄せる。ここに届くのは API Worker のバインディングからだけ。
 */
import { DurableObject } from "cloudflare:workers";

import { consume, prune } from "../platform/rate-limit";
import type {
  RateCounter,
  RateDecision,
  RateRule,
} from "../platform/rate-limit";

/** カウンタがこの数を超えたら、窓の過ぎたものを捨てる。 */
const PRUNE_THRESHOLD = 10_000;

export class Limiter extends DurableObject {
  private readonly counters = new Map<string, RateCounter>();

  /** rules をすべて 1 回ずつ数える（RPC）。上限に達していれば数えずに断る。 */
  hit(rules: readonly RateRule[], now: number): RateDecision {
    if (this.counters.size > PRUNE_THRESHOLD) {
      prune(this.counters, now);
    }

    return consume(this.counters, rules, now);
  }
}
