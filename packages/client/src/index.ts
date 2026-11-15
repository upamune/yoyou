/**
 * yoyou の同梱クライアント。サイトのページから、ビルドなしでプラットフォーム API を呼ぶ。
 *
 * ```html
 * <script type="module">
 *   import { yoyou } from "/_yoyou/client.js";
 *   const me = await yoyou.identity.get();
 * </script>
 * ```
 *
 * 配信 Worker が `/_yoyou/client.js` で配る（プラットフォームと版が常に一致する）。
 * リポジトリの他の部分と違って Effect を使わず、Promise を返す素の TypeScript で書く:
 * サイトのページにそのまま読み込ませる依存なしの小さなライブラリにするため。
 */
import { createClient } from "./client";

export { createClient } from "./client";

export type { YoyouClient } from "./client";

export { YoyouError } from "./errors";

export type {
  Ai,
  AiProvider,
  ChatInput,
  ChatMessage,
  ChatOptions,
  ChatResult,
  StreamOptions,
  Usage,
} from "./ai";

export type {
  Collection,
  Condition,
  Database,
  Document,
  DocumentDeleted,
  DocumentList,
  ListOptions,
  QueryOptions,
  SubscribeHandlers,
  SubscribeOptions,
  SubscriptionCondition,
} from "./db";

export type { FileInfo, FileList, Files } from "./files";

export type { Identity, IdentityApi } from "./identity";

export type { Peer, Room, RoomHandlers, Rooms, Welcome } from "./rooms";

export type { JsonObject, JsonValue } from "./json";

export type {
  ClientLocation,
  ClientOptions,
  SocketLike,
  WebSocketConstructor,
} from "./transport";

export type { Entry, EntryList, Warehouse } from "./warehouse";

/** ページのグローバル（fetch / WebSocket / location）を使う既定のクライアント。 */
export const yoyou = createClient();

export default yoyou;
