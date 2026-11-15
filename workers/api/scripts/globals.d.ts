/**
 * Node で動かすスクリプト（configure など）の型の補い。
 *
 * local-config.ts が読む @yoyou/access は Worker 向けで、Web Crypto の CryptoKey を大域の型として使う。
 * @types/node は大域の CryptoKey を値（コンストラクタ）としてしか宣言しないので、同じ実体の型を足す。
 */
import type { webcrypto } from "node:crypto";

declare global {
  type CryptoKey = webcrypto.CryptoKey;
}
