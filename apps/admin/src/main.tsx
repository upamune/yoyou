import "./styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";

import { SessionGate } from "./components/session-gate.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { AccessExpired } from "./lib/api/access-expired.ts";
import { ApiError } from "./lib/api/api-error.ts";
import { flushPending } from "./lib/deferred.ts";
import { reapplyPendingPatches } from "./lib/mutations.ts";
import { ui } from "./lib/ui-store.ts";
import { router } from "./router.tsx";

const shouldRetry = (count: number, error: Error) =>
  count < 2 &&
  !(error instanceof AccessExpired) &&
  !(error instanceof ApiError && error.status < 500);

const queryClient = new QueryClient({
  defaultOptions: {
    mutations: { retry: false },
    queries: {
      // 管理画面は自分が変更した直後の状態が正で、タブに戻るたびの再取得は操作の邪魔になる
      // （モバイルではフォーカスのたびに全クエリが走り、ボタンが固まったように見えた）。
      // 再取得は画面遷移とミューテーションの無効化に任せ、フォーカスでは走らせない。
      refetchOnWindowFocus: false,
      retry: shouldRetry,
      staleTime: 60 * 1000,
    },
  },
});

ui.initDensity();

// 遅らせて送る操作（失効など）は、ページを離れるときに待たずに送る。
window.addEventListener("pagehide", flushPending);

// サーバーから読み直したら、まだ送っていない（元に戻せる間の）変更をかけ直す。
// setQueryData による更新（manual）は対象外にして、かけ直しが自分自身を呼び続けないようにする。
queryClient.getQueryCache().subscribe((event) => {
  if (
    event.type === "updated" &&
    event.action.type === "success" &&
    event.action.manual !== true
  ) {
    reapplyPendingPatches(event.query.queryHash);
  }
});

const root = document.querySelector("#root");

if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <SessionGate>
            <RouterProvider router={router} />
          </SessionGate>
        </TooltipProvider>
        <Toaster
          closeButton
          position="bottom-right"
          theme="dark"
          toastOptions={{
            classNames: {
              actionButton: "!bg-accent !text-accent-fg !font-medium",
              toast:
                "!bg-overlay !border-line !text-fg !shadow-popover !rounded-lg !text-sm",
            },
          }}
        />
      </QueryClientProvider>
    </StrictMode>
  );
}
