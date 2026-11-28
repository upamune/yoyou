/**
 * 管理 Web UI の配信 Worker（admin.<BASE_DOMAIN>）。
 * 静的アセット（SPA）は Workers の静的アセットが返し、run_worker_first の /api/* と /auth/* だけがここに来る。
 */
import { Effect } from "effect";

import { handleSiteAuth } from "./auth.ts";
import { proxyApi } from "./proxy.ts";
import type { ApiBinding } from "./proxy.ts";

interface Env {
  readonly API: ApiBinding;
  readonly ASSETS: ApiBinding;
}

export default {
  fetch: async (request: Request, env: Env): Promise<Response> => {
    const { pathname } = new URL(request.url);

    if (pathname.startsWith("/api/")) {
      return await Effect.runPromise(proxyApi(request, env.API));
    }

    if (pathname.startsWith("/auth/")) {
      return await Effect.runPromise(handleSiteAuth(request, env.API));
    }

    return await env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
