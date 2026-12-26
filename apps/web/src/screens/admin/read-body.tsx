import type { ReactNode } from "react";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import type { ScreenReadView } from "../shared/read.ts";

/** 読み出しの状態（読み込み中・読めない・見つからない・空・つながらない）と、読めた値 */
export function ReadBody<T>({ read, children }: { read: ScreenReadView<T>; children: (value: T) => ReactNode }) {
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code="unavailable" onRetry={read.reload} />;
  if (read.kind === "notFound" || read.kind === "held") return <EmptyState kind="notFound" nextTo="/" />;
  if (read.kind === "empty") return <EmptyState kind="empty" nextTo="/" />;
  if (read.kind !== "rows") return <EmptyState kind="offlineNotCached" nextTo="/" />;
  return <div data-state="rows">{children(read.value)}</div>;
}
