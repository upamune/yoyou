import { parseSiteSubdomain, toObjectKey } from "./lib";

interface Env {
  BASE_DOMAIN: string;
  SITES: R2Bucket;
}

interface RevisionPointer {
  revision: number;
}

const isRevisionPointer = (value: unknown): value is RevisionPointer =>
  typeof value === "object" &&
  value !== null &&
  "revision" in value &&
  typeof value.revision === "number";

const notFound = () => new Response("Not Found", { status: 404 });

/** R2 上のポインタ（sites/<site>/current.json）から現行リビジョンを解決する。 */
const resolveRevision = async (
  env: Env,
  site: string
): Promise<number | null> => {
  const pointerObject = await env.SITES.get(`sites/${site}/current.json`);

  if (pointerObject === null) {
    return null;
  }

  const pointer: unknown = await pointerObject.json();

  return isRevisionPointer(pointer) ? pointer.revision : null;
};

const serveObject = async (
  env: Env,
  site: string,
  revision: number,
  pathname: string
): Promise<Response> => {
  const object = await env.SITES.get(toObjectKey(site, revision, pathname));

  if (object === null) {
    return notFound();
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("x-yoyou-site", site);
  headers.set("x-yoyou-revision", String(revision));

  return new Response(object.body, { headers });
};

/**
 * 配信 Worker 本体。
 * サブドメイン → サイトを解決し、現行リビジョンのオブジェクトを返す。
 * ACL（public / invited / private）の判定は SPEC 3.4 に従ってここへ足す。
 */
const handler: ExportedHandler<Env> = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const site = parseSiteSubdomain(url.hostname, env.BASE_DOMAIN);

    if (site === null) {
      return notFound();
    }

    const revision = await resolveRevision(env, site);

    if (revision === null) {
      return notFound();
    }

    return await serveObject(env, site, revision, url.pathname);
  },
};

export default handler;
