/**
 * JSON の値の型と、サーバーから届いた値を見分ける小さな型ガード。
 *
 * 応答は同一オリジンの自前 API が返すものなので重い検証はしない。形の主張（as）は trusted の 1 か所に寄せ、
 * 実行時に確かめるのは「JSON として読めたか」「オブジェクトか」「文字列か」程度にとどめる。
 */

/** JSON で表せる値。 */
export type JsonValue =
  | boolean
  | number
  | string
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** JSON のオブジェクト（文書の本体の既定の型）。 */
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export const isString = (value: JsonValue | undefined): value is string =>
  typeof value === "string";

export const isJsonObject = (
  value: JsonValue | undefined
): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** WebSocket の message などで届いたものがテキストか。 */
export const isText = (data: unknown): data is string =>
  typeof data === "string";

/** JSON.parse / Response.json の結果か（どちらも undefined 以外は JSON の値しか返さない）。 */
export const isJsonValue = (parsed: unknown): parsed is JsonValue =>
  parsed !== undefined;

/** JSON のテキストを読む。読めなければ null。 */
export const parseJson = (text: string): JsonValue | null => {
  try {
    const parsed: unknown = JSON.parse(text);

    return isJsonValue(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * 自前の API が返した JSON を、呼び出し側（ページ）が決めた型として扱う。
 * 形は API の契約（docs/PLATFORM.md）が保証し、ここでは確かめない。型の主張はこの 1 か所に寄せる。
 */
/* oxlint-disable typescript/no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- 戻り値の型を呼び出し側が決める窓口 */
// SAFETY: 同一オリジンの自前 API の応答で、形は API の契約が保証する。T はページが文書の型として決めるもの。
export const trusted = <T>(value: JsonValue | undefined): T => value as T;
/* oxlint-enable typescript/no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion */
