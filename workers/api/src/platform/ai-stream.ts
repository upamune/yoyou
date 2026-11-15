/**
 * AI のストリームを、ページへ送る SSE（data: {"delta"} / data: {"usage"} / 最後の data: [DONE]）に揃える共通部分。
 *
 * 上流の形は中継先ごとに違う（Workers AI はモデルごとの形の SSE、Ollama Cloud は NDJSON）ので、
 * 1 行を送り直す event の列にする関数（StreamFormat.translateLine）だけを中継先ごとに用意する。
 * 行がチャンクの境目で切れていてもよい。上流が途中で失敗したら（読み出しの失敗、または
 * translateLine が failed を返した）、[DONE] の代わりに event: error を送って閉じる。
 */
import { Option, Schema } from "effect";

export interface UsageView {
  readonly completionTokens: number;
  readonly promptTokens: number;
}

type StreamEvent = { readonly delta: string } | { readonly usage: UsageView };

const sse = (event: StreamEvent): string =>
  `data: ${JSON.stringify(event)}\n\n`;

/** 差分（空なら何も送らない）とトークン数（null なら何も送らない）を event の列にする。 */
export const deltaAndUsage = (
  delta: string | null,
  usage: UsageView | null
): string =>
  (delta === null || delta === "" ? "" : sse({ delta })) +
  (usage === null ? "" : sse({ usage }));

/** 上流が失敗したときにページへ送る event（詳細は載せない）。 */
const ERROR_EVENT = `event: error\ndata: ${JSON.stringify({
  error: "UpstreamError",
  message: "upstream service failed",
})}\n\n`;

const DONE_EVENT = "data: [DONE]\n\n";

/** ストリームの終わり方。done は [DONE] を送り、failed は event: error を送る。 */
type StreamEnd = "done" | "failed";

export interface LineResult {
  /** 送り直す event の列。 */
  readonly out: string;
  /** 上流が終わりを告げた・エラーを返した（以降の行は読まない）。 */
  readonly end?: StreamEnd;
}

export const SKIP: LineResult = { out: "" };

const decodeErrorLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Unknown }))
);

/** 上流がエラーを返したときの形（{ "error": ... } の JSON の文字列）か。 */
export const isErrorJson = (text: string): boolean =>
  Option.isSome(decodeErrorLine(text));

export interface StreamFormat {
  /** 上流の 1 行を、送り直す event の列にする。 */
  readonly translateLine: (line: string) => LineResult;
  /** 上流が終わりを告げずに閉じたときの扱い。 */
  readonly endOfInput: StreamEnd;
}

/** 上流を 1 回読む。読めなければログに残して null（呼び出し側がエラーの event にする）。 */
const readChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  try {
    return await reader.read();
  } catch (error) {
    console.error("ai.stream: upstream read failed", error);

    return null;
  }
};

/** 上流を止める。止められなくても（もう終わっている等）構わない。 */
const cancelQuietly = async (
  reader: ReadableStreamDefaultReader<Uint8Array>
) => {
  try {
    await reader.cancel();
  } catch {
    // 既に終わっている・壊れている上流は止めなくてよい。
  }
};

const closingEvent = (end: StreamEnd) =>
  end === "done" ? DONE_EVENT : ERROR_EVENT;

/**
 * 上流のストリームを 1 行ずつ format.translateLine で送り直し、最後に [DONE]（失敗なら event: error）を送る。
 */
export const normalizeLines = (
  source: ReadableStream<Uint8Array>,
  format: StreamFormat
): ReadableStream<Uint8Array> => {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  /** 溜めた行を送り直す。終わりの行に当たったらそこで止める（それまでの out は有効）。 */
  const drain = (final: boolean): LineResult => {
    const lines = buffer.split(/\r?\n/u);
    buffer = final ? "" : (lines.pop() ?? "");

    let out = "";

    for (const line of lines) {
      const result = format.translateLine(line);

      out += result.out;

      if (result.end !== undefined) {
        return { end: result.end, out };
      }
    }

    return { out };
  };

  /** 最後の event を送って閉じる。 */
  const finish = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    text: string,
    cancelUpstream: boolean
  ) => {
    controller.enqueue(encoder.encode(text));
    controller.close();

    if (cancelUpstream) {
      await cancelQuietly(reader);
    }
  };

  /** 上流を 1 回読んで進める。何も送れなかった（行が途中など）なら false。 */
  const step = async (
    controller: ReadableStreamDefaultController<Uint8Array>
  ): Promise<boolean> => {
    const chunk = await readChunk(reader);

    if (chunk === null) {
      await finish(controller, ERROR_EVENT, false);

      return true;
    }

    buffer += chunk.done
      ? decoder.decode()
      : decoder.decode(chunk.value, { stream: true });

    const { end, out } = drain(chunk.done);
    const last = end ?? (chunk.done ? format.endOfInput : undefined);

    if (last !== undefined) {
      await finish(controller, out + closingEvent(last), !chunk.done);

      return true;
    }

    if (out === "") {
      return false;
    }

    controller.enqueue(encoder.encode(out));

    return true;
  };

  // enqueue しないまま pull を終えると次の pull が呼ばれないので、送れるまで読み続ける。
  const pull = async (
    controller: ReadableStreamDefaultController<Uint8Array>
  ): Promise<void> => {
    if (!(await step(controller))) {
      await pull(controller);
    }
  };

  return new ReadableStream<Uint8Array>({
    cancel: async () => {
      await cancelQuietly(reader);
    },
    pull,
  });
};
