import type { ReactNode } from "react";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import type { ScreenReadView } from "./read.ts";

// 読み出しの状態の出し分け。読み込み中・エラー・見つからない（0 件と保留を含む）はその表示を返し、
// それ以外は出す中身（value）があれば render で描き、無ければ「写し無し」を出す
export function readStateBody<T>(read: ScreenReadView<unknown>, value: T | null, render: (value: T) => ReactNode): ReactNode {
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code="unavailable" onRetry={read.reload} />;
  if (read.kind === "notFound" || read.kind === "empty" || read.kind === "held") return <EmptyState kind="notFound" nextTo="/" />;
  if (value === null) return <EmptyState kind="offlineNotCached" nextTo="/" />;
  return render(value);
}
