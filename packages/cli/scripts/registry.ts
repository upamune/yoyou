/**
 * 公開前の tarball を「公開済み」に見せる、手元だけの npm レジストリ（release-check.ts が使う）。
 *
 * 対象のパッケージ（@upamune/yoyou）のメタデータと tarball はここから返し、それ以外（effect など）は
 * 本物のレジストリへ中継する。`BUN_CONFIG_REGISTRY` にこの URL を渡すと、`bun add` や
 * `bunx @upamune/yoyou@<版>` が公開後と同じ経路（メタデータ → tarball → 依存の解決）で入れる。
 */
import { createHash } from "node:crypto";

const TARBALL_PATH = "/-/package.tgz";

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

const relay = async (upstream: string, url: URL, request: Request) => {
  const response = await fetch(`${upstream}${url.pathname}${url.search}`, {
    headers: { accept: request.headers.get("accept") ?? "application/json" },
  });

  // fetch は圧縮を解いて返すので content-encoding は付け直さない。
  return new Response(response.body, {
    headers: {
      "content-type":
        response.headers.get("content-type") ?? "application/json",
    },
    status: response.status,
  });
};

export const startRegistry = (options: {
  readonly name: string;
  readonly version: string;
  /** 対象のパッケージの package.json（tarball に入っているもの）をそのまま。 */
  readonly manifest: object;
  readonly tarball: Uint8Array;
  /** 対象以外を中継する先（例: https://registry.npmjs.org）。 */
  readonly upstream: string;
}): Registry => {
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

  const server = Bun.serve({
    fetch: async (request) => {
      const url = new URL(request.url);

      if (url.pathname === TARBALL_PATH) {
        hits += 1;

        return new Response(tarball);
      }

      if (decodeURIComponent(url.pathname) === `/${name}`) {
        hits += 1;

        return Response.json(packument(url.origin));
      }

      return await relay(upstream, url, request);
    },
    hostname: "127.0.0.1",
    port: 0,
  });

  return {
    hits: () => hits,
    stop: async () => {
      await server.stop(true);
    },
    url: `http://127.0.0.1:${server.port}/`,
  };
};
