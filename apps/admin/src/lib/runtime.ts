/** ブラウザで使う管理 API と管理セッションの実体（1 ページに 1 つ）。 */
import { makeApi } from "./api/api.ts";
import type { Fetch } from "./api/client.ts";
import { makeSessionStore } from "./api/session.ts";

const browserFetch: Fetch = async (input, init) => await fetch(input, init);

export const session = makeSessionStore(browserFetch);

export const api = makeApi(browserFetch, session);
