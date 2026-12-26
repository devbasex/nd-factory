import { idOf } from "@nd-factory/contracts/ids";
import { destinationKind } from "@nd-factory/contracts/rows/notices";
import { useEffect, useRef } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { usePlace } from "./place.tsx";
import { useWriter } from "./use-writer.ts";

const NOTICE_ID = idOf("ntc");

// 通知から開いたページ（URL の ?notice=<通知の ID>）を、開いたときに 1 回だけ既読にする
export function useNoticeRead(client: RouteClient<"R6"> | RouteClient<"R16"> | RouteClient<"R17">, io: ScreenIo): void {
  const { pathname, search } = usePlace();
  const writer = useWriter(client as RouteClient<"R6">, io, { returnTo: `${pathname}${search}` });
  const query = new URLSearchParams(search);
  const noticeId = query.get("notice");
  // 外へ送った通知（Web Push・Slack）から開いたときだけ、URL が種類を持つ
  const via = destinationKind.safeParse(query.get("via")).data;
  const marked = useRef<string | null>(null);
  useEffect(() => {
    if (noticeId === null || marked.current === noticeId || !NOTICE_ID.safeParse(noticeId).success) return;
    marked.current = noticeId;
    void writer.submit("notices.mark_read", via === undefined ? undefined : { via }, { ids: { notice_id: noticeId } });
  }, [writer, noticeId, via]);
}
