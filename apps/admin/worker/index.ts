/**
 * 管理 Web UI の配信 Worker（admin.<BASE_DOMAIN>）。
 * 静的アセット（SPA）は Workers の静的アセットが返し、run_worker_first の /api/* だけがここに来る。
 */
import { Effect } from "effect";

import { proxyApi } from "./proxy.ts";
import type { ApiBinding } from "./proxy.ts";

interface Env {
  readonly API: ApiBinding;
  readonly ASSETS: ApiBinding;
}

export default {
  fetch: async (request: Request, env: Env): Promise<Response> => {
    if (new URL(request.url).pathname.startsWith("/api/")) {
      return await Effect.runPromise(proxyApi(request, env.API));
    }

    return await env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
