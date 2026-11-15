/**
 * Durable Object と API Worker の両方から使う定数。
 * objects/*.ts は cloudflare:workers を読むので（Node のテストでは読めない）、値はここに置く。
 */

/** API Worker からルームの Durable Object に参加者の情報を渡すヘッダ。 */
export const ATTACHMENT_HEADER = "x-yoyou-room-attachment";

/** Data warehouse の 1 サイトの合計（キーと値の UTF-8 のバイト数）の上限。 */
export const MAX_WAREHOUSE_BYTES = 64 * 1024 * 1024;
