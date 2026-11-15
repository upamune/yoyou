/**
 * API への HTTP と WebSocket の入口。fetch / WebSocket / location は差し替えられる（テストと別配置用）。
 * 既定はページのグローバル（呼んだ時点のもの）を使う。
 */
import {
  badResponse,
  errorFromResponse,
  isAbort,
  networkError,
} from "./errors.ts";
import { isJsonValue, trusted } from "./json.ts";

/** API の置き場所の既定（サイトと同一オリジン）。 */
const DEFAULT_BASE_URL = "/_yoyou/api";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** クライアントが使う WebSocket の機能（ブラウザの WebSocket はこれを満たす）。 */
export interface SocketLike {
  readonly readyState: number;
  readonly send: (data: string) => void;
  readonly close: (code?: number) => void;
  /** listener には MessageEvent（message）・CloseEvent（close）・Event（open）が渡る。 */
  readonly addEventListener: (
    type: "close" | "message" | "open",
    listener: (event: Event) => void
  ) => void;
}

/** `new WebSocket(url)` できるもの。 */
export type WebSocketConstructor = new (url: string) => SocketLike;

/** ページの場所。ログインへの遷移と WebSocket の URL の組み立てに使う。 */
export interface ClientLocation {
  readonly href: string;
  readonly assign: (url: string) => void;
}

export interface ClientOptions {
  /** API の置き場所。既定は `/_yoyou/api`（相対ならページの URL を基準にする）。 */
  readonly baseUrl?: string;
  readonly fetch?: Fetch;
  readonly WebSocket?: WebSocketConstructor;
  readonly location?: ClientLocation;
}

type QueryValue = number | string | undefined;

export interface Transport {
  /** API のパス（`/db/posts`）を、fetch に渡す URL にする。 */
  readonly url: (path: string) => string;
  /** 2xx 以外は YoyouError で reject する。 */
  readonly send: (path: string, init?: RequestInit) => Promise<Response>;
  /** send して JSON を読む。JSON でなければ YoyouError（BadResponse）。 */
  readonly json: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly openSocket: (path: string) => SocketLike;
  readonly location: () => ClientLocation;
}

/** 値が undefined の項目は付けない。 */
export const withQuery = (
  path: string,
  params: Readonly<Record<string, QueryValue>>
): string => {
  const search = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }

  const query = search.toString();

  return query === "" ? path : `${path}?${query}`;
};

/** JSON の本文のリクエスト。json は JSON.stringify したもの。 */
export const jsonRequest = (method: string, json: string): RequestInit => ({
  body: json,
  headers: { "content-type": "application/json" },
  method,
});

const readJson = async <T>(response: Response): Promise<T> => {
  let parsed: unknown;

  try {
    parsed = await response.json();
  } catch (error) {
    throw badResponse(response.status, "応答が JSON ではありません", error);
  }

  if (!isJsonValue(parsed)) {
    throw badResponse(response.status, "応答が JSON ではありません");
  }

  return trusted<T>(parsed);
};

export const createTransport = (options: ClientOptions = {}): Transport => {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const location = () => options.location ?? globalThis.location;
  const url = (path: string) => `${baseUrl}${path}`;

  const send = async (path: string, init?: RequestInit) => {
    const fetcher = options.fetch ?? globalThis.fetch;
    let response: Response;

    try {
      response = await fetcher(url(path), init);
    } catch (error) {
      throw isAbort(error) ? error : networkError(error);
    }

    if (!response.ok) {
      throw await errorFromResponse(response);
    }

    return response;
  };

  const openSocket = (path: string) => {
    const target = new URL(url(path), location().href);

    target.protocol = target.protocol === "http:" ? "ws:" : "wss:";

    const Socket = options.WebSocket ?? globalThis.WebSocket;

    return new Socket(target.href);
  };

  return {
    json: async <T>(path: string, init?: RequestInit) =>
      await readJson<T>(await send(path, init)),
    location,
    openSocket,
    send,
    url,
  };
};
