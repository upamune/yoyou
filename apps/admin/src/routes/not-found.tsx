import { Link } from "@tanstack/react-router";

import { EmptyState } from "../components/empty-state.tsx";
import { SearchIcon } from "../components/icons.tsx";
import { buttonClass } from "../components/ui/button.tsx";

export const NotFound = () => (
  <EmptyState
    action={
      <Link className={buttonClass("outline")} search={{}} to="/sites">
        サイト一覧へ
      </Link>
    }
    className="flex-1"
    icon={<SearchIcon />}
    title="ページが見つかりません"
  >
    URL が古いか、このページを見る権限がありません。
  </EmptyState>
);
