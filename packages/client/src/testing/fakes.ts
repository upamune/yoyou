/**
 * テスト用の偽物: 呼び出しを記録して決めた応答を返す fetch と、手で開閉を操作できる WebSocket。
 */
import { createClient } from "../client.ts";
import type { YoyouClient } from "../client.ts";
import { isText, parseJson } from "../json.ts";
import type { JsonValue } from "../json.ts";
import type { SocketLike } from "../transport.ts";

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: RequestInit["body"];
  readonly signal: AbortSignal | null;
}

type Responder = (request: RecordedRequest) => Promise<Response> | Response;

export const jsonResponse = (
  body: JsonValue,
  status = 200,
  headers: Readonly<Record<string, string>> = {}
): Response => Response.json(body, { headers: { ...headers }, status });

export const errorResponse = (
  status: number,
  error: string,
  message = `${error} message`,
  headers: Readonly<Record<string, string>> = {}
): Response => jsonResponse({ error, message }, status, headers);

export interface FakeFetch {
  readonly requests: RecordedRequest[];
  /** 最後のリクエスト。 */
  readonly last: () => RecordedRequest;
  /** 次の呼び出しに返す応答（積んだ順に使う。尽きたら `{}` の 200）。 */
  readonly respond: (responder: Responder | Response) => FakeFetch;
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

export const createFakeFetch = (): FakeFetch => {
  const requests: RecordedRequest[] = [];
  const queue: Responder[] = [];

  const fake: FakeFetch = {
    fetch: async (input, init = {}) => {
      const request: RecordedRequest = {
        body: init.body,
        headers: new Headers(init.headers),
        method: init.method ?? "GET",
        signal: init.signal ?? null,
        url: input,
      };

      requests.push(request);

      const responder = queue.shift();

      return responder === undefined
        ? jsonResponse({})
        : await responder(request);
    },
    last: () => {
      const request = requests.at(-1);

      if (request === undefined) {
        throw new Error("fetch はまだ呼ばれていません");
      }

      return request;
    },
    requests,
    respond: (responder) => {
      queue.push(responder instanceof Response ? () => responder : responder);

      return fake;
    },
  };

  return fake;
};

/** 手で開閉を操作できる WebSocket。作られたものは FakeSocket.instances に残る。 */
export class FakeSocket extends EventTarget implements SocketLike {
  static instances: FakeSocket[] = [];

  readonly url: string;
  readonly sent: string[] = [];
  readyState = 0;
  closedWith: number | null = null;

  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.instances.push(this);
  }

  static latest(): FakeSocket {
    const socket = FakeSocket.instances.at(-1);

    if (socket === undefined) {
      throw new Error("WebSocket はまだ作られていません");
    }

    return socket;
  }

  static reset(): void {
    FakeSocket.instances = [];
  }

  send(data: string): void {
    if (this.readyState !== 1) {
      throw new Error("開いていない WebSocket に送った");
    }

    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  // --- サーバー側の操作 ---

  open(): this {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));

    return this;
  }

  /** JSON にして届ける。 */
  receive(message: JsonValue): this {
    return this.receiveText(JSON.stringify(message));
  }

  receiveText(data: string): this {
    this.dispatchEvent(new MessageEvent("message", { data }));

    return this;
  }

  drop(code = 1006): this {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code }));

    return this;
  }
}

export interface TestClient {
  readonly client: YoyouClient;
  readonly fetch: FakeFetch;
  readonly assigned: string[];
}

export const createTestClient = (
  href = "https://lunch.example.test/menu?day=1"
): TestClient => {
  const fetch = createFakeFetch();
  const assigned: string[] = [];

  const client = createClient({
    fetch: fetch.fetch,
    location: {
      assign: (url) => {
        assigned.push(url);
      },
      href,
    },
    WebSocket: FakeSocket,
  });

  return { assigned, client, fetch };
};

/** 本文の JSON。JSON の本文でなければ null。 */
export const bodyJson = (request: RecordedRequest): JsonValue | null =>
  isText(request.body) ? parseJson(request.body) : null;

/** multipart の本文の file フィールド。 */
export const uploadedFile = (request: RecordedRequest): File => {
  const file =
    request.body instanceof FormData ? request.body.get("file") : null;

  if (!(file instanceof File)) {
    throw new TypeError("file フィールドがありません");
  }

  return file;
};

const encoder = new TextEncoder();

/** チャンクを順に流す本文の SSE 応答。error を渡すと流し終えたあと読み出しを失敗させる。 */
export const sseResponse = (
  chunks: readonly (string | Uint8Array)[],
  options: { readonly error?: Error } = {}
): Response => {
  const queue = [...chunks];

  // 読まれるたびに 1 つずつ流す（先に error にすると、読まれていないチャンクも捨てられる）。
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      const chunk = queue.shift();

      if (chunk !== undefined) {
        controller.enqueue(
          chunk instanceof Uint8Array ? chunk : encoder.encode(chunk)
        );
      } else if (options.error === undefined) {
        controller.close();
      } else {
        controller.error(options.error);
      }
    },
  });

  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
};
