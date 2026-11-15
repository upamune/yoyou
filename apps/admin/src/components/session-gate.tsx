/**
 * 管理セッションを得るまでの画面。Access を通って開いたページなので、トークンを貼る手順は無い。
 * 失敗したら原因ごとに次の手を出す（未設定・AUD の不一致・Access のログイン切れ・ネットワーク）。
 */
import { useQuery } from "@tanstack/react-query";
import type { ReactElement } from "react";

import { errorMessage, runApi } from "../lib/api/client.ts";
import { sessionHint } from "../lib/api/session-hint.ts";
import { session } from "../lib/runtime.ts";
import { ShieldIcon } from "./icons.tsx";
import { Button } from "./ui/button.tsx";

const Centered = ({ children }: { readonly children: ReactElement }) => (
  <div className="flex h-full items-center justify-center p-6">{children}</div>
);

export const SessionGate = ({
  children,
}: {
  readonly children: ReactElement;
}) => {
  const state = useQuery({
    gcTime: Number.POSITIVE_INFINITY,
    queryFn: async () => await runApi(session.ensure),
    queryKey: ["session"],
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

  if (state.isSuccess) {
    return children;
  }

  if (state.isError) {
    return (
      <Centered>
        <div
          className="border-line bg-surface w-full max-w-md space-y-4 rounded-xl border p-6"
          role="alert"
        >
          <div className="flex items-center gap-2">
            <ShieldIcon className="text-danger size-5" />
            <h1 className="text-base font-semibold">
              管理セッションを始められませんでした
            </h1>
          </div>
          <p className="text-fg text-sm">{errorMessage(state.error)}</p>
          <p className="text-fg-muted text-sm">{sessionHint(state.error)}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => window.location.reload()} variant="primary">
              読み込み直す
            </Button>
          </div>
        </div>
      </Centered>
    );
  }

  return (
    <Centered>
      <output className="text-fg-muted flex items-center gap-2 text-sm">
        <span className="border-line-strong border-t-fg size-3 animate-spin rounded-full border-2 motion-reduce:animate-none" />
        Access のログインを確かめています…
      </output>
    </Centered>
  );
};
