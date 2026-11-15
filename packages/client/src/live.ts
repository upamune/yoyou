/**
 * 切れたら繋ぎ直す WebSocket（Database の購読とルームで共通）。
 *
 * - 繋がっている間は 30 秒ごとに `{"type":"ping"}` を送る（Durable Object を起こさずに pong が返る）
 * - 切れたら指数バックオフ（1 秒から倍々、30 秒で頭打ち）で繋ぎ直す。寿命切れ（close 4001）も同じ
 * - 繋がる前に切れたら（サイトが無い・読めないと接続は 404 で失敗するが、ブラウザはステータスを見せない）、
 *   HTTP で原因を確かめる（probe）。400 / 401 / 403 / 404 などの続けても直らない理由なら諦めて onError、
 *   429 は Retry-After だけ待ち、通信の失敗や 5xx は繋ぎ直しを続ける
 * - 満員（RoomFull / TooManyConnections のあと close 1013）は繋ぎ直さずに onError
 * - close() のあとは繋ぎ直さない
 */
import { errorFromBody, YoyouError } from "./errors.ts";
import { isJsonObject, isString, isText, parseJson } from "./json.ts";
import type { JsonObject } from "./json.ts";
import type { SocketLike } from "./transport.ts";

const PING = '{"type":"ping"}';
const PING_INTERVAL_MS = 30_000;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

/** 待ち時間を最大でこの割合だけ縮める（一斉に切れた接続が同時に繋ぎ直さないように）。 */
const JITTER = 0.25;

/** 満員のときの close コード（Try Again Later）。 */
const CLOSE_TRY_AGAIN_LATER = 1013;
const CLOSE_NORMAL = 1000;
const OPEN = 1;

/** 参加を断られた理由（このあと close 1013 で閉じられる）。 */
const REFUSALS: ReadonlySet<string> = new Set([
  "RoomFull",
  "TooManyConnections",
]);

/** 受け入れられた合図（ここまで来たら待ち時間を戻す）。 */
const ADMITTED: ReadonlySet<string> = new Set(["ready", "welcome"]);

export interface LiveOptions {
  readonly open: () => SocketLike;
  /** 繋がらなかったときに HTTP で原因を確かめる。続けても直らないなら YoyouError で reject する。 */
  readonly probe: () => Promise<void>;
  /** pong と参加拒否の error を除いたメッセージ（type を持つ JSON のオブジェクト）。 */
  readonly onMessage: (type: string, message: JsonObject) => void;
  readonly onDisconnect?: (() => void) | undefined;
  readonly onError?: ((error: YoyouError) => void) | undefined;
}

/** サーバーの `{ type: "error", error, message }` を YoyouError にする。 */
export const socketError = (message: JsonObject): YoyouError =>
  errorFromBody(
    message,
    { code: "SocketError", message: "WebSocket でエラーが届きました" },
    0
  );

/** 繋ぎ直しても直らない失敗か（通信の失敗・5xx・429 は待てば直りうる）。 */
const isPermanent = (cause: unknown): cause is YoyouError =>
  cause instanceof YoyouError &&
  cause.status >= 400 &&
  cause.status < 500 &&
  cause.status !== 429;

const retryAfterMs = (cause: unknown): number =>
  cause instanceof YoyouError && cause.retryAfter !== null
    ? cause.retryAfter * 1000
    : 0;

/** 指数バックオフの待ち時間（attempt 回目）。 */
const backoff = (attempt: number): number =>
  Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt) *
  (1 - Math.random() * JITTER);

export class LiveSocket {
  private socket: SocketLike | null = null;
  private stopped = false;
  private opened = false;
  private attempt = 0;
  private refusal: JsonObject | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;

  private readonly options: LiveOptions;

  constructor(options: LiveOptions) {
    this.options = options;
    this.connect();
  }

  /** 繋がっていれば送って true。繋がっていなければ送らずに false。 */
  send(text: string): boolean {
    if (this.socket?.readyState !== OPEN) {
      return false;
    }

    this.socket.send(text);

    return true;
  }

  /** 閉じて、もう繋ぎ直さない。 */
  close(): void {
    const current = this.socket;

    this.stop();
    this.socket = null;
    current?.close(CLOSE_NORMAL);
  }

  private connect(): void {
    this.opened = false;
    this.refusal = null;

    try {
      this.socket = this.options.open();
    } catch (error) {
      this.stop(
        new YoyouError({
          cause: error,
          code: "BadRequest",
          message: "WebSocket を開けません",
          status: 0,
        })
      );

      return;
    }

    this.socket.addEventListener("open", () => {
      this.onOpen();
    });
    this.socket.addEventListener("message", (event) => {
      this.onMessage(event);
    });
    this.socket.addEventListener("close", (event) => {
      this.onClose(event);
    });
  }

  private stop(error?: YoyouError): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);

    if (error !== undefined) {
      this.options.onError?.(error);
    }
  }

  private retry(minimum = 0): void {
    const delay = Math.max(minimum, backoff(this.attempt));

    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.connect();
    }, delay);
  }

  /** 繋がる前に切れた。原因を確かめて、続けても直らないなら諦める。 */
  private async recover(): Promise<void> {
    try {
      await this.options.probe();
    } catch (error) {
      if (this.stopped) {
        return;
      }

      if (isPermanent(error)) {
        this.stop(error);
      } else {
        this.retry(retryAfterMs(error));
      }

      return;
    }

    if (!this.stopped) {
      this.retry();
    }
  }

  private onOpen(): void {
    this.opened = true;
    this.pingTimer = setInterval(() => {
      this.send(PING);
    }, PING_INTERVAL_MS);
  }

  private onMessage(event: Event): void {
    const data: unknown = event instanceof MessageEvent ? event.data : null;
    const message = isText(data) ? parseJson(data) : null;

    if (!isJsonObject(message) || !isString(message.type)) {
      return;
    }

    if (
      message.type === "error" &&
      isString(message.error) &&
      REFUSALS.has(message.error)
    ) {
      this.refusal = message;
    } else if (message.type !== "pong") {
      this.deliver(message.type, message);
    }
  }

  private deliver(type: string, message: JsonObject): void {
    if (ADMITTED.has(type)) {
      this.attempt = 0;
    }

    this.options.onMessage(type, message);
  }

  private onClose(event: Event): void {
    clearInterval(this.pingTimer);
    this.socket = null;

    if (this.stopped) {
      return;
    }

    if (this.opened) {
      this.options.onDisconnect?.();
    }

    if (event instanceof CloseEvent && event.code === CLOSE_TRY_AGAIN_LATER) {
      this.stop(
        this.refusal === null
          ? new YoyouError({
              code: "TryAgainLater",
              message: "接続を断られました",
              status: 0,
            })
          : socketError(this.refusal)
      );
    } else if (this.opened) {
      this.retry();
    } else {
      void this.recover();
    }
  }
}
