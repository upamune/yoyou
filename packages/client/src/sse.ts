/**
 * Server-Sent Events の読み取り（AI のストリーム用）。チャンクの境目が event や行の途中に来ても、
 * 空行で区切られた event ごとに返す。途中で終わった最後の event は捨てる（SSE の仕様どおり）。
 */
import { isAbort, networkError } from "./errors.ts";

export interface SseEvent {
  /** `event:` の値。無ければ "message"。 */
  readonly event: string;
  /** `data:` の行を改行でつないだもの。 */
  readonly data: string;
}

interface Field {
  readonly name: string;
  readonly value: string;
}

/** 1 行を名前と値に分ける（コロンの後の空白は 1 つだけ落とす。コロンが無ければ値は空）。 */
const parseField = (line: string): Field => {
  const colon = line.indexOf(":");

  return colon === -1
    ? { name: line, value: "" }
    : {
        name: line.slice(0, colon),
        value: line.slice(colon + 1).replace(/^ /u, ""),
      };
};

/** 1 つの event のブロック（空行で区切られた行の並び）を解釈する。data が無ければ null。 */
export const parseEventBlock = (block: string): SseEvent | null => {
  let event = "message";
  const data: string[] = [];

  for (const { name: field, value } of block.split("\n").map(parseField)) {
    if (field === "event") {
      event = value;
    } else if (field === "data") {
      data.push(value);
    }
  }

  return data.length === 0 ? null : { data: data.join("\n"), event };
};

const read = async (
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<ReadableStreamReadResult<Uint8Array>> => {
  try {
    return await reader.read();
  } catch (error) {
    // 呼び出し側の中断（signal）は、応答の前でも途中でも同じ AbortError で知らせる。
    throw isAbort(error) ? error : networkError(error);
  }
};

interface TakenEvents {
  readonly events: readonly SseEvent[];
  /** まだ区切りの来ていない部分（次のチャンクとつなげる）。 */
  readonly rest: string;
}

/** 区切りの済んだ event を buffer から取り出す。 */
const takeEvents = (buffer: string): TakenEvents => {
  const blocks = buffer.replaceAll("\r\n", "\n").split("\n\n");
  const rest = blocks.pop() ?? "";

  const events = blocks
    .map(parseEventBlock)
    .filter((event): event is SseEvent => event !== null);

  return { events, rest };
};

export const readEvents = async function* readEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>
): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- ストリームは順に読むしかない
    const { done, value } = await read(reader);

    if (done) {
      return;
    }

    const { events, rest } = takeEvents(
      buffer + decoder.decode(value, { stream: true })
    );

    buffer = rest;
    yield* events;
  }
};
