/**
 * 公開前の tarball を「公開済み」に見せる、手元だけの npm レジストリ（release-check.ts が使う）。
 *
 * 対象のパッケージ（@upamune/yoyou）のメタデータと tarball はここから返し、それ以外（effect など）は
 * 本物のレジストリへ中継する。`npm_config_registry` にこの URL を渡すと、`npm install` や
 * `npx @upamune/yoyou@<版>` が公開後と同じ経路（メタデータ → tarball → 依存の解決）で入れる。
 */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { Schema } from "effect";

const TARBALL_PATH = "/-/package.tgz";

/** listen 後の server.address()（TCP なので port を持つ）。 */
const ListeningAddress = Schema.Struct({ port: Schema.Number });

export interface Registry {
  readonly url: string;
  /** 対象のパッケージのメタデータか tarball を取りに来た回数。 */
  readonly hits: () => number;
  readonly stop: () => Promise<void>;
}

const digest = (
  algorithm: string,
  data: Uint8Array,
  encoding: "base64" | "hex"
) => createHash(algorithm).update(data).digest(encoding);

/** 返す応答（node:http の ServerResponse に書く前の形）。 */
interface Reply {
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array | string;
}

/**
 * 対象以外（effect などのメタデータと tarball）を本物のレジストリへ中継する。
 * 中継先に届かなければ 502 を返す（npm のエラーとして見える）。
 */
const relay = async (
  upstream: string,
  url: URL,
  request: IncomingMessage
): Promise<Reply> => {
  try {
    const response = await fetch(`${upstream}${url.pathname}${url.search}`, {
      headers: { accept: request.headers.accept ?? "application/json" },
      method: request.method,
    });

    return {
      // fetch は圧縮を解いて返すので content-encoding は付け直さない。
      body: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? "application/json",
      status: response.status,
    };
  } catch (error) {
    return { body: String(error), contentType: "text/plain", status: 502 };
  }
};

const send = (response: ServerResponse, reply: Reply) => {
  response.writeHead(reply.status, { "content-type": reply.contentType });
  response.end(reply.body);
};

export const startRegistry = async (options: {
  readonly name: string;
  readonly version: string;
  /** 対象のパッケージの package.json（tarball に入っているもの）をそのまま。 */
  readonly manifest: object;
  readonly tarball: Uint8Array;
  /** 対象以外を中継する先（例: https://registry.npmjs.org）。 */
  readonly upstream: string;
}): Promise<Registry> => {
  const { manifest, name, tarball, version } = options;
  const upstream = options.upstream.replace(/\/+$/u, "");
  let hits = 0;

  const dist = {
    integrity: `sha512-${digest("sha512", tarball, "base64")}`,
    shasum: digest("sha1", tarball, "hex"),
  };

  const packument = (origin: string) => ({
    "dist-tags": { latest: version },
    name,
    versions: {
      [version]: {
        ...manifest,
        dist: { ...dist, tarball: `${origin}${TARBALL_PATH}` },
      },
    },
  });

  /** 対象のパッケージ（tarball とメタデータ）はここから返し、それ以外は中継する。 */
  const reply = async (request: IncomingMessage): Promise<Reply> => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);

    if (url.pathname === TARBALL_PATH) {
      hits += 1;

      return {
        body: tarball,
        contentType: "application/octet-stream",
        status: 200,
      };
    }

    if (decodeURIComponent(url.pathname) === `/${name}`) {
      hits += 1;

      return {
        body: JSON.stringify(packument(url.origin)),
        contentType: "application/json",
        status: 200,
      };
    }

    return await relay(upstream, url, request);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      send(response, await reply(request));
    } catch (error) {
      // 不正な URL（decodeURIComponent が投げる）などでサーバーごと落とさない。
      send(response, {
        body: String(error),
        contentType: "text/plain",
        status: 500,
      });
    }
  };

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const { port } = Schema.decodeUnknownSync(ListeningAddress)(server.address());

  return {
    hits: () => hits,
    stop: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
    url: `http://127.0.0.1:${port}/`,
  };
};
