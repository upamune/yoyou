/** クライアントの組み立て。API ごとの部品を 1 つのオブジェクトにまとめる。 */
import { createAi } from "./ai";
import type { Ai } from "./ai";
import { createDatabase } from "./db";
import type { Database } from "./db";
import { createFiles } from "./files";
import type { Files } from "./files";
import { createIdentity, login, logout } from "./identity";
import type { IdentityApi } from "./identity";
import { createRooms } from "./rooms";
import type { Rooms } from "./rooms";
import { createTransport } from "./transport";
import type { ClientOptions } from "./transport";
import { createWarehouse } from "./warehouse";
import type { Warehouse } from "./warehouse";

export interface YoyouClient {
  readonly identity: IdentityApi;
  /**
   * ログインへ遷移する（`/_yoyou/login?next=...`）。next を省くと今のパスとクエリに戻る。
   * 401 を受けても勝手には遷移しないので、ページがこれを呼ぶ。
   */
  readonly login: (next?: string) => void;
  /** ログアウトへ遷移する（`/_yoyou/logout`）。 */
  readonly logout: () => void;
  readonly db: Database;
  readonly files: Files;
  readonly ai: Ai;
  readonly warehouse: Warehouse;
  readonly rooms: Rooms;
}

export const createClient = (options: ClientOptions = {}): YoyouClient => {
  const transport = createTransport(options);

  return {
    ai: createAi(transport),
    db: createDatabase(transport),
    files: createFiles(transport),
    identity: createIdentity(transport),
    login: (next) => {
      login(transport, next);
    },
    logout: () => {
      logout(transport);
    },
    rooms: createRooms(transport),
    warehouse: createWarehouse(transport),
  };
};
