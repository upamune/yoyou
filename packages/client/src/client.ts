/** クライアントの組み立て。API ごとの部品を 1 つのオブジェクトにまとめる。 */
import { createAi } from "./ai.ts";
import type { Ai } from "./ai.ts";
import { createDatabase } from "./db.ts";
import type { Database } from "./db.ts";
import { createFiles } from "./files.ts";
import type { Files } from "./files.ts";
import { createIdentity, login, logout } from "./identity.ts";
import type { IdentityApi } from "./identity.ts";
import { createRooms } from "./rooms.ts";
import type { Rooms } from "./rooms.ts";
import { createTransport } from "./transport.ts";
import type { ClientOptions } from "./transport.ts";
import { createWarehouse } from "./warehouse.ts";
import type { Warehouse } from "./warehouse.ts";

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
